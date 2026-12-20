// The co-processor's firmware (the ESP32-C6's, or the ESP32-C5's on newer ESP32-P4-NANO boards): see c6.h.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "sdkconfig.h"
#include "c6.h"
#include "esp_heap_caps.h"
#include "esp_hosted.h"
#include "esp_hosted_ota.h"
#include "esp_log.h"
#include "esp_ota_ops.h"
#include "esp_system.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "miniz.h"
#include "nvs.h"

static const char *TAG = "c6";

// c6/network_adapter.rhc6 and, on a board that may have a C5, c6/network_adapter_c5.rhc6 (c6/build.py), embedded by
// main/CMakeLists.txt: "RHC6", the firmware's size and version, then the firmware, compressed (zlib).
extern const uint8_t c6_start[] asm("_binary_network_adapter_rhc6_start");
extern const uint8_t c6_end[] asm("_binary_network_adapter_rhc6_end");
#if CONFIG_RH_BOARD_ESP32_P4_NANO
extern const uint8_t c5_start[] asm("_binary_network_adapter_c5_rhc6_start");
extern const uint8_t c5_end[] asm("_binary_network_adapter_c5_rhc6_end");
#endif

// The co-processor that answered, as ESP-Hosted's ESP_PRIV_FIRMWARE_CHIP_* (ESP-IDF's chip ids, as in an app image's
// header): added to ESP-Hosted by firmware/hub/CMakeLists.txt.
uint8_t rh_hosted_chip(void);
#define CHIP_C6 0x0D
#define CHIP_C5 0x17

typedef struct __attribute__((packed)) {
    char magic[4];
    uint32_t size;
    char version[32];
} c6_head_t;

#define CHUNK 1480
#define MAX_TRIES 3

static char s_version[33];
static bool s_waiting;

bool c6_update_waiting(void) { return s_waiting; }

const char *c6_chip_name(void)
{
    switch (rh_hosted_chip()) {
    case CHIP_C6: return "ESP32-C6";
    case CHIP_C5: return "ESP32-C5";
    default: return "co-processor";
    }
}

/** The firmware this image carries for the co-processor that answered (and how much there is), or NULL. */
static const c6_head_t *head(size_t *len)
{
    const uint8_t *start = NULL, *end = NULL;
    uint8_t chip = rh_hosted_chip();
    if (chip == CHIP_C6) {
        start = c6_start;
        end = c6_end;
    }
#if CONFIG_RH_BOARD_ESP32_P4_NANO
    else if (chip == CHIP_C5) {
        start = c5_start;
        end = c5_end;
    }
#endif
    if (!start || (size_t)(end - start) <= sizeof(c6_head_t) || memcmp(start, "RHC6", 4)) return NULL;
    *len = end - start;
    return (const c6_head_t *)start;
}

const char *c6_bundled_version(void)
{
    size_t len;
    const c6_head_t *h = head(&len);
    snprintf(s_version, sizeof(s_version), "%.32s", h ? h->version : "?");
    return s_version;
}

static uint32_t version_value(uint32_t major, uint32_t minor, uint32_t patch) { return major << 16 | minor << 8 | patch; }

/** Tries so far at putting this version on the co-processor (in NVS, so a failing update isn't retried forever). */
static int tries(const char *version, bool add)
{
    nvs_handle_t h;
    if (nvs_open("c6", NVS_READWRITE, &h) != ESP_OK) return 0;
    char saved[32] = {0};
    size_t len = sizeof(saved);
    uint8_t n = 0;
    if (nvs_get_str(h, "version", saved, &len) == ESP_OK && !strcmp(saved, version)) nvs_get_u8(h, "tries", &n);
    if (add) {
        n++;
        nvs_set_str(h, "version", version);
        nvs_set_u8(h, "tries", n);
        nvs_commit(h);
    }
    nvs_close(h);
    return n;
}

void c6_update_if_older(void)
{
    const char *chip = c6_chip_name();
    size_t packed;
    const c6_head_t *h = head(&packed);
    if (!h) {
        ESP_LOGW(TAG, "this firmware carries none for the %s (chip %u): it keeps its own", chip, (unsigned)rh_hosted_chip());
        return;
    }
    const char *version = c6_bundled_version();
    unsigned major, minor, patch;
    if (sscanf(version, "%u.%u.%u", &major, &minor, &patch) != 3) {
        ESP_LOGE(TAG, "the %s firmware in this image can't be read", chip);
        return;
    }
    esp_hosted_coprocessor_fwver_t now = {0};
    if (esp_hosted_get_coprocessor_fwversion(&now) != ESP_OK) {
        ESP_LOGW(TAG, "the %s didn't say which firmware it runs: leaving it", chip);
        return;
    }
    if (version_value(now.major1, now.minor1, now.patch1) >= version_value(major, minor, patch)) return;
    if (tries(version, false) >= MAX_TRIES) {
        ESP_LOGW(TAG, "putting firmware %s on the %s failed %d times: leaving it on %lu.%lu.%lu", version, chip, MAX_TRIES,
                 (unsigned long)now.major1, (unsigned long)now.minor1, (unsigned long)now.patch1);
        return;
    }
    // Restarting now would send a firmware still on trial back to the one before: it's done once this one's kept.
    const esp_partition_t *running = esp_ota_get_running_partition();
    esp_ota_img_states_t st;
    if (running && esp_ota_get_state_partition(running, &st) == ESP_OK && st == ESP_OTA_IMG_PENDING_VERIFY) {
        ESP_LOGW(TAG, "the %s gets firmware %s once this firmware is kept", chip, version);
        s_waiting = true;
        return;
    }

    // Counted before anything that could go wrong: an update that keeps failing (even by crashing) stops being tried.
    tries(version, true);
    size_t len = h->size, got = 0, in_len = packed - sizeof(*h);
    uint8_t *image = heap_caps_malloc(len, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    // The decompressor (11 KB) on the heap: this runs on the main task, whose stack is 8 KB.
    tinfl_decompressor *inflate = heap_caps_malloc(sizeof(tinfl_decompressor), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (image && inflate) {
        tinfl_init(inflate);
        got = len;
        if (tinfl_decompress(inflate, (const mz_uint8 *)h + sizeof(*h), &in_len, image, image, &got,
                             TINFL_FLAG_PARSE_ZLIB_HEADER | TINFL_FLAG_USING_NON_WRAPPING_OUTPUT_BUF) != TINFL_STATUS_DONE)
            got = 0;
    }
    heap_caps_free(inflate);
    // The image header's chip id (at 12) has to be this co-processor's: a C6's firmware never goes on a C5.
    if (got != len || len < 16 || image[0] != 0xE9 || (image[12] | image[13] << 8) != rh_hosted_chip()) {
        ESP_LOGE(TAG, "the %s firmware in this image didn't unpack, or is for another chip", chip);
        heap_caps_free(image);
        return;
    }
    ESP_LOGW(TAG, "updating the %s from ESP-Hosted %lu.%lu.%lu to %s (%u KB)", chip, (unsigned long)now.major1,
             (unsigned long)now.minor1, (unsigned long)now.patch1, version, (unsigned)(len / 1024));
    esp_err_t err = esp_hosted_slave_ota_begin();
    uint8_t *chunk = malloc(CHUNK);
    if (!chunk) err = ESP_ERR_NO_MEM;
    int64_t last = -1;
    for (size_t at = 0; err == ESP_OK && at < len; at += CHUNK) {
        size_t n = len - at < CHUNK ? len - at : CHUNK;
        memcpy(chunk, image + at, n);
        err = esp_hosted_slave_ota_write(chunk, n);
        int64_t percent = (int64_t)at * 100 / len;
        if (percent / 10 != last / 10) {
            ESP_LOGI(TAG, "%lld%%", percent);
            last = percent;
        }
    }
    free(chunk);
    heap_caps_free(image);
    if (err == ESP_OK) err = esp_hosted_slave_ota_end();
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "updating the %s failed (%s): it keeps its firmware", chip, esp_err_to_name(err));
        return;
    }
    // Firmware from 2.6 on waits to be told to switch; older firmware switches at the end by itself.
    if (version_value(now.major1, now.minor1, now.patch1) >= version_value(2, 6, 0)) {
        err = esp_hosted_slave_ota_activate();
        if (err != ESP_OK) ESP_LOGE(TAG, "the %s didn't switch to its new firmware: %s", chip, esp_err_to_name(err));
    }
    ESP_LOGW(TAG, "the %s has firmware %s: restarting", chip, version);
    vTaskDelay(pdMS_TO_TICKS(2000));
    esp_restart();
}

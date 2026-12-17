// The ESP32-C6's firmware: see c6.h.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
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

// c6/network_adapter.rhc6 (c6/build.py), embedded by main/CMakeLists.txt: "RHC6", the firmware's size and version,
// then the firmware, compressed (zlib).
extern const uint8_t c6_start[] asm("_binary_network_adapter_rhc6_start");
extern const uint8_t c6_end[] asm("_binary_network_adapter_rhc6_end");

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

static const c6_head_t *head(void)
{
    const c6_head_t *h = (const c6_head_t *)c6_start;
    return (size_t)(c6_end - c6_start) > sizeof(*h) && !memcmp(h->magic, "RHC6", 4) ? h : NULL;
}

const char *c6_bundled_version(void)
{
    const c6_head_t *h = head();
    if (!s_version[0]) snprintf(s_version, sizeof(s_version), "%.32s", h ? h->version : "?");
    return s_version;
}

static uint32_t version_value(uint32_t major, uint32_t minor, uint32_t patch) { return major << 16 | minor << 8 | patch; }

/** Tries so far at putting this version on the C6 (kept in NVS, so a failing update isn't retried forever). */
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
    const c6_head_t *h = head();
    const char *version = c6_bundled_version();
    unsigned major, minor, patch;
    if (!h || sscanf(version, "%u.%u.%u", &major, &minor, &patch) != 3) {
        ESP_LOGE(TAG, "the C6 firmware in this image can't be read");
        return;
    }
    esp_hosted_coprocessor_fwver_t now = {0};
    if (esp_hosted_get_coprocessor_fwversion(&now) != ESP_OK) {
        ESP_LOGW(TAG, "the C6 didn't say which firmware it runs: leaving it");
        return;
    }
    if (version_value(now.major1, now.minor1, now.patch1) >= version_value(major, minor, patch)) return;
    if (tries(version, false) >= MAX_TRIES) {
        ESP_LOGW(TAG, "putting firmware %s on the C6 failed %d times: leaving it on %lu.%lu.%lu", version, MAX_TRIES,
                 (unsigned long)now.major1, (unsigned long)now.minor1, (unsigned long)now.patch1);
        return;
    }
    // Restarting now would send a firmware still on trial back to the one before: it's done once this one's kept.
    const esp_partition_t *running = esp_ota_get_running_partition();
    esp_ota_img_states_t st;
    if (running && esp_ota_get_state_partition(running, &st) == ESP_OK && st == ESP_OTA_IMG_PENDING_VERIFY) {
        ESP_LOGW(TAG, "the C6 gets firmware %s once this firmware is kept", version);
        s_waiting = true;
        return;
    }
    tries(version, true);

    size_t len = h->size;
    uint8_t *image = heap_caps_malloc(len, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    size_t got = image ? tinfl_decompress_mem_to_mem(image, len, c6_start + sizeof(*h), c6_end - c6_start - sizeof(*h),
                                                    TINFL_FLAG_PARSE_ZLIB_HEADER)
                       : 0;
    if (got != len) {
        ESP_LOGE(TAG, "the C6 firmware in this image didn't unpack");
        heap_caps_free(image);
        return;
    }
    ESP_LOGW(TAG, "updating the ESP32-C6 from ESP-Hosted %lu.%lu.%lu to %s (%u KB)", (unsigned long)now.major1,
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
        ESP_LOGE(TAG, "updating the C6 failed (%s): it keeps its firmware", esp_err_to_name(err));
        return;
    }
    // Firmware from 2.6 on waits to be told to switch; older firmware switches at the end by itself.
    if (version_value(now.major1, now.minor1, now.patch1) >= version_value(2, 6, 0)) {
        err = esp_hosted_slave_ota_activate();
        if (err != ESP_OK) ESP_LOGE(TAG, "the C6 didn't switch to its new firmware: %s", esp_err_to_name(err));
    }
    ESP_LOGW(TAG, "the C6 has firmware %s: restarting", version);
    vTaskDelay(pdMS_TO_TICKS(2000));
    esp_restart();
}

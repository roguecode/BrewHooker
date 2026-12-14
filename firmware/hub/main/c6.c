// The ESP32-C6's firmware: see c6.h.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "c6.h"
#include "esp_app_desc.h"
#include "esp_app_format.h"
#include "esp_hosted.h"
#include "esp_hosted_ota.h"
#include "esp_log.h"
#include "esp_system.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "nvs.h"

static const char *TAG = "c6";

// c6/network_adapter.bin, embedded by main/CMakeLists.txt.
extern const uint8_t c6_bin_start[] asm("_binary_network_adapter_bin_start");
extern const uint8_t c6_bin_end[] asm("_binary_network_adapter_bin_end");

#define CHUNK 1480
#define MAX_TRIES 3

static char s_version[32];

/** The app description in an ESP-IDF image: after its header and the first segment's header. */
static const esp_app_desc_t *bundled_desc(void)
{
    size_t len = c6_bin_end - c6_bin_start;
    size_t at = sizeof(esp_image_header_t) + sizeof(esp_image_segment_header_t);
    if (len < at + sizeof(esp_app_desc_t) || c6_bin_start[0] != ESP_IMAGE_HEADER_MAGIC) return NULL;
    const esp_app_desc_t *d = (const esp_app_desc_t *)(c6_bin_start + at);
    return d->magic_word == ESP_APP_DESC_MAGIC_WORD ? d : NULL;
}

const char *c6_bundled_version(void)
{
    if (!s_version[0]) {
        const esp_app_desc_t *d = bundled_desc();
        snprintf(s_version, sizeof(s_version), "%s", d ? d->version : "?");
    }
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
    const esp_app_desc_t *d = bundled_desc();
    if (!d) {
        ESP_LOGE(TAG, "the C6 firmware in this image can't be read");
        return;
    }
    unsigned major, minor, patch;
    if (sscanf(d->version, "%u.%u.%u", &major, &minor, &patch) != 3) return;
    esp_hosted_coprocessor_fwver_t now = {0};
    if (esp_hosted_get_coprocessor_fwversion(&now) != ESP_OK) {
        ESP_LOGW(TAG, "the C6 didn't say which firmware it runs: leaving it");
        return;
    }
    if (version_value(now.major1, now.minor1, now.patch1) >= version_value(major, minor, patch)) return;
    if (tries(d->version, false) >= MAX_TRIES) {
        ESP_LOGW(TAG, "putting firmware %s on the C6 failed %d times: leaving it on %lu.%lu.%lu", d->version, MAX_TRIES,
                 (unsigned long)now.major1, (unsigned long)now.minor1, (unsigned long)now.patch1);
        return;
    }
    tries(d->version, true);

    size_t len = c6_bin_end - c6_bin_start;
    ESP_LOGW(TAG, "updating the ESP32-C6 from ESP-Hosted %lu.%lu.%lu to %s (%u KB)", (unsigned long)now.major1,
             (unsigned long)now.minor1, (unsigned long)now.patch1, d->version, (unsigned)(len / 1024));
    esp_err_t err = esp_hosted_slave_ota_begin();
    uint8_t *chunk = malloc(CHUNK);
    if (!chunk) err = ESP_ERR_NO_MEM;
    int64_t last = -1;
    for (size_t at = 0; err == ESP_OK && at < len; at += CHUNK) {
        size_t n = len - at < CHUNK ? len - at : CHUNK;
        memcpy(chunk, c6_bin_start + at, n);
        err = esp_hosted_slave_ota_write(chunk, n);
        int64_t percent = (int64_t)at * 100 / len;
        if (percent / 10 != last / 10) {
            ESP_LOGI(TAG, "%lld%%", percent);
            last = percent;
        }
    }
    free(chunk);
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
    ESP_LOGW(TAG, "the C6 has firmware %s: restarting", d->version);
    vTaskDelay(pdMS_TO_TICKS(2000));
    esp_restart();
}

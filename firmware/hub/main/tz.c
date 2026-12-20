/*
 * The hub's time zone (Settings > Hardware on an ESP32 hub): its name for the hub's JavaScript (js/esp/platform.ts)
 * and its POSIX rule for the C library's local time, kept in NVS and put in place at every start. Without one the hub
 * runs on UTC.
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include "esp_log.h"
#include "flash_job.h"
#include "nvs.h"
#include "tz.h"

static const char *TAG = "tz";

#define NVS_NS "hub"
#define LEN 65

static char s_name[LEN];
static char s_rule[LEN];

static void apply(void)
{
    setenv("TZ", s_rule[0] ? s_rule : "UTC0", 1);
    tzset();
}

void tz_start(void)
{
    nvs_handle_t h;
    if (nvs_open(NVS_NS, NVS_READONLY, &h) == ESP_OK) {
        size_t n = sizeof(s_name);
        if (nvs_get_str(h, "tz", s_name, &n) != ESP_OK) s_name[0] = 0;
        n = sizeof(s_rule);
        if (nvs_get_str(h, "tz_rule", s_rule, &n) != ESP_OK) s_rule[0] = 0;
        nvs_close(h);
    }
    if (!s_name[0] || !s_rule[0]) s_name[0] = s_rule[0] = 0;
    apply();
    if (s_name[0]) ESP_LOGI(TAG, "local time is %s (%s)", s_name, s_rule);
}

const char *tz_name(void) { return s_name; }

typedef struct {
    char name[LEN];
    char rule[LEN];
} zone_t;

static esp_err_t save(void *arg)
{
    const zone_t *z = arg;
    nvs_handle_t h;
    esp_err_t e = nvs_open(NVS_NS, NVS_READWRITE, &h);
    if (e != ESP_OK) return e;
    e = nvs_set_str(h, "tz", z->name);
    if (e == ESP_OK) e = nvs_set_str(h, "tz_rule", z->rule);
    if (e == ESP_OK) e = nvs_commit(h);
    nvs_close(h);
    return e;
}

esp_err_t tz_set(const char *name, const char *rule)
{
    if (!name || !rule || !name[0] || !rule[0] || strlen(name) >= LEN || strlen(rule) >= LEN) return ESP_ERR_INVALID_ARG;
    // In internal RAM: the flash is written from it.
    static zone_t z;
    snprintf(z.name, sizeof(z.name), "%s", name);
    snprintf(z.rule, sizeof(z.rule), "%s", rule);
    esp_err_t e = flash_job(save, &z);
    if (e != ESP_OK) return e;
    memcpy(s_name, z.name, sizeof(s_name));
    memcpy(s_rule, z.rule, sizeof(s_rule));
    apply();
    ESP_LOGI(TAG, "local time is now %s (%s)", s_name, s_rule);
    return ESP_OK;
}

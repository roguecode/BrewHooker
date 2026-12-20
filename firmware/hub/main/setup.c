/*
 * Setting a new hub up: on its screen (ui_setup.c) or from a phone on its hotspot (hotspot.c). The time zone and the
 * name on the network are the board's own (tz.c, net.c) and used at once; the hub's name and units are in its
 * settings, which JavaScript keeps, so they wait here (in flash, through a restart) until it takes them.
 */
#include <ctype.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include "esp_log.h"
#include "flash_job.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "net.h"
#include "nvs.h"
#include "setup.h"
#include "tz.h"

static const char *TAG = "setup";

#define NVS_NS "setup"

#define CHOSE_NAME 1
#define CHOSE_UNITS 2

static struct {
    bool loaded, active, plato, fahrenheit, online;
    // What JavaScript hasn't taken yet: CHOSE_*.
    uint8_t pending;
    char name[41];
} S;

static SemaphoreHandle_t s_lock;

static void lock(void)
{
    if (!s_lock) s_lock = xSemaphoreCreateMutex();
    xSemaphoreTake(s_lock, portMAX_DELAY);
}

static void unlock(void) { xSemaphoreGive(s_lock); }

static esp_err_t load(void *arg)
{
    nvs_handle_t h;
    if (nvs_open(NVS_NS, NVS_READONLY, &h) != ESP_OK) return ESP_OK;
    uint8_t v = 0;
    if (nvs_get_u8(h, "active", &v) == ESP_OK) S.active = v;
    if (nvs_get_u8(h, "pending", &v) == ESP_OK) S.pending = v;
    if (nvs_get_u8(h, "plato", &v) == ESP_OK) S.plato = v;
    if (nvs_get_u8(h, "fahr", &v) == ESP_OK) S.fahrenheit = v;
    if (nvs_get_u8(h, "online", &v) == ESP_OK) S.online = v;
    size_t n = sizeof(S.name);
    if (nvs_get_str(h, "name", S.name, &n) != ESP_OK) S.name[0] = 0;
    nvs_close(h);
    return ESP_OK;
}

/** Read once, from a task that can read the flash: later calls come from the JavaScript engine's too. */
static void ensure_loaded(void)
{
    if (S.loaded) return;
    flash_job(load, NULL);
    S.loaded = true;
}

static esp_err_t save(void *arg)
{
    nvs_handle_t h;
    esp_err_t e = nvs_open(NVS_NS, NVS_READWRITE, &h);
    if (e != ESP_OK) return e;
    e = nvs_set_u8(h, "active", S.active);
    if (e == ESP_OK) e = nvs_set_u8(h, "pending", S.pending);
    if (e == ESP_OK) e = nvs_set_u8(h, "plato", S.plato);
    if (e == ESP_OK) e = nvs_set_u8(h, "fahr", S.fahrenheit);
    if (e == ESP_OK) e = nvs_set_u8(h, "online", S.online);
    if (e == ESP_OK) e = nvs_set_str(h, "name", S.name);
    if (e == ESP_OK) e = nvs_commit(h);
    nvs_close(h);
    return e;
}

static esp_err_t store(void)
{
    esp_err_t e = flash_job(save, NULL);
    if (e != ESP_OK) ESP_LOGW(TAG, "couldn't save the set-up: %s", esp_err_to_name(e));
    return e;
}

bool setup_needed(void)
{
    lock();
    ensure_loaded();
    bool active = S.active;
    unlock();
    return active || !net_is_configured();
}

static void set_active(bool on)
{
    lock();
    ensure_loaded();
    if (S.active != on) {
        S.active = on;
        store();
        ESP_LOGI(TAG, "%s", on ? "set-up started" : "set-up finished");
    }
    unlock();
}

void setup_begin(void) { set_active(true); }
void setup_finish(void) { set_active(false); }

bool setup_was_online(void)
{
    lock();
    ensure_loaded();
    bool online = S.online;
    unlock();
    return online;
}

void setup_online(void)
{
    lock();
    ensure_loaded();
    if (!S.online) {
        S.online = true;
        store();
    }
    unlock();
}

void setup_network_name(const char *name, char *out, size_t len)
{
    size_t n = 0, max = len - 1 < 40 ? len - 1 : 40;
    bool dash = false;
    for (const char *p = name; *p; p++) {
        unsigned char c = (unsigned char)tolower((unsigned char)*p);
        if ((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')) {
            // Never ending in a hyphen, where the name's cut short.
            if (dash && n) {
                if (n + 2 > max) break;
                out[n++] = '-';
            }
            if (n + 1 > max) break;
            out[n++] = (char)c;
            dash = false;
        } else {
            dash = true;
        }
    }
    out[n] = 0;
    if (!n) snprintf(out, len, "brewhooker");
}

esp_err_t setup_set_name(const char *name)
{
    while (*name == ' ') name++;
    if (!name[0] || strlen(name) > 40) return ESP_ERR_INVALID_ARG;
    char host[48];
    setup_network_name(name, host, sizeof(host));
    esp_err_t e = net_set_name(host);
    if (e != ESP_OK) return e;
    lock();
    ensure_loaded();
    snprintf(S.name, sizeof(S.name), "%s", name);
    // Trailing spaces, typed and not meant.
    for (size_t n = strlen(S.name); n && S.name[n - 1] == ' '; n--) S.name[n - 1] = 0;
    S.pending |= CHOSE_NAME;
    e = store();
    unlock();
    ESP_LOGI(TAG, "named %s (%s.local)", name, host);
    return e;
}

void setup_name(char *out, size_t len)
{
    lock();
    ensure_loaded();
    snprintf(out, len, "%s", S.name);
    unlock();
}

esp_err_t setup_set_zone(const char *zone)
{
    for (int i = 0; i < SETUP_ZONE_COUNT; i++)
        if (!strcmp(SETUP_ZONES[i].name, zone)) return tz_set(SETUP_ZONES[i].name, SETUP_ZONES[i].rule);
    return ESP_ERR_NOT_FOUND;
}

esp_err_t setup_set_units(bool plato, bool fahrenheit)
{
    lock();
    ensure_loaded();
    S.plato = plato;
    S.fahrenheit = fahrenheit;
    S.pending |= CHOSE_UNITS;
    esp_err_t e = store();
    unlock();
    return e;
}

void setup_units(bool *plato, bool *fahrenheit)
{
    lock();
    ensure_loaded();
    *plato = S.plato;
    *fahrenheit = S.fahrenheit;
    unlock();
}

bool setup_take(char *name, size_t len, bool *units, bool *plato, bool *fahrenheit)
{
    lock();
    ensure_loaded();
    bool had = S.pending != 0;
    if (had) {
        snprintf(name, len, "%s", S.pending & CHOSE_NAME ? S.name : "");
        *units = S.pending & CHOSE_UNITS;
        *plato = S.plato;
        *fahrenheit = S.fahrenheit;
        S.pending = 0;
        store();
    }
    unlock();
    return had;
}

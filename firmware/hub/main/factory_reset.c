/*
 * Putting the board back as it came, before it goes to someone else: everything on the microSD card (readings, brews,
 * settings, backups, logs) and every setting in flash (Wi-Fi, name, time zone, Bluetooth, the screen's) goes, and it
 * starts as new, with the set-up on its screen. The firmware stays. Asked for from the web app or the screen; done at
 * the next start, before anything opens a file, and done again if the power goes in the middle (the request is in
 * flash, erased last).
 */
#include "factory_reset.h"
#include "esp_log.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "flash_job.h"
#include "log_file.h"
#include "nvs.h"
#include "nvs_flash.h"
#include "storage.h"

static const char *TAG = "reset";

#define NVS_NS "hub"
#define NVS_KEY "wipe"

static esp_err_t ask(void *arg)
{
    nvs_handle_t h;
    esp_err_t e = nvs_open(NVS_NS, NVS_READWRITE, &h);
    if (e != ESP_OK) return e;
    e = nvs_set_u8(h, NVS_KEY, 1);
    if (e == ESP_OK) e = nvs_commit(h);
    nvs_close(h);
    return e;
}

static void restart(void *arg)
{
    log_file_flush(500);
    esp_restart();
}

esp_err_t factory_reset_request(void)
{
    // NVS writes the flash: not from a stack in PSRAM (the JavaScript engine's).
    esp_err_t e = flash_job(ask, NULL);
    if (e != ESP_OK) {
        ESP_LOGE(TAG, "couldn't save the factory reset: %s", esp_err_to_name(e));
        return e;
    }
    ESP_LOGW(TAG, "factory reset asked for: everything on the card and every setting goes at the restart");
    static esp_timer_handle_t t;
    const esp_timer_create_args_t a = {.callback = restart, .name = "reset"};
    // A second from now, so the answer to whoever asked gets out first.
    if (!t && esp_timer_create(&a, &t) != ESP_OK) restart(NULL);
    esp_timer_start_once(t, 1000 * 1000);
    return ESP_OK;
}

static bool asked(void)
{
    nvs_handle_t h;
    uint8_t v = 0;
    if (nvs_open(NVS_NS, NVS_READONLY, &h) != ESP_OK) return false;
    nvs_get_u8(h, NVS_KEY, &v);
    nvs_close(h);
    return v == 1;
}

void factory_reset_check(void)
{
    if (!asked()) return;
    ESP_LOGW(TAG, "factory reset: emptying the microSD card and the settings");
    log_file_pause();
    // Whatever is on it, readable or not: a card in the board now holds the hub's data.
    esp_err_t e = storage_format();
    if (e == ESP_OK) ESP_LOGW(TAG, "the microSD card is empty");
    else ESP_LOGE(TAG, "couldn't format the microSD card (%s): it's left as it is", esp_err_to_name(e));
    // Last, as it's the request too.
    e = nvs_flash_erase();
    if (e == ESP_OK) e = nvs_flash_init();
    if (e == ESP_OK) ESP_LOGW(TAG, "every setting is back as it came: starting as new");
    else ESP_LOGE(TAG, "couldn't empty the settings: %s", esp_err_to_name(e));
    log_file_resume();
    log_file_flush(2000);
    esp_restart();
}

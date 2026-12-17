#include <stdio.h>
#include "sdkconfig.h"
#include "cJSON.h"
#include "console.h"
#include "display.h"
#include "esp_app_desc.h"
#include "esp_chip_info.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_ota_ops.h"
#include "esp_psram.h"
#include "factory_reset.h"
#include "hotspot.h"
#include "js_host.h"
#include "js_ota.h"
#include "log_file.h"
#include "net.h"
#include "nvs_flash.h"
#include "sqlite_esp.h"
#include "storage.h"
#include "tz.h"
#include "usb_drive.h"
#include "usb_serial.h"

static const char *TAG = "hub";

// The bundled hub (js/build.mjs), embedded by main/CMakeLists.txt.
extern const char app_js_start[] asm("_binary_app_js_start");
extern const char app_js_end[] asm("_binary_app_js_end");

// cJSON's many small pieces (the screen's updates) in PSRAM: malloc would put them in internal RAM, which the Wi-Fi
// and the card's DMA need.
static void *json_malloc(size_t n) { return heap_caps_malloc_prefer(n, 2, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT, MALLOC_CAP_8BIT); }

void app_main(void)
{
    cJSON_Hooks hooks = {.malloc_fn = json_malloc, .free_fn = heap_caps_free};
    cJSON_InitHooks(&hooks);
    // Everything logged from here is kept for the card (/sd/logs), for when someone sends their log in.
    log_file_start();
    esp_err_t e = nvs_flash_init();
    if (e == ESP_ERR_NVS_NO_FREE_PAGES || e == ESP_ERR_NVS_NEW_VERSION_FOUND) {
        // Only the Wi-Fi is kept in NVS (the data is on the card), so starting it afresh loses nothing else.
        ESP_LOGW(TAG, "the settings in flash can't be read (%s): starting them afresh", esp_err_to_name(e));
        nvs_flash_erase();
        e = nvs_flash_init();
    }
    ESP_ERROR_CHECK(e);
    // Local time, before anything uses it.
    tz_start();

    esp_chip_info_t chip;
    esp_chip_info(&chip);
    const esp_app_desc_t *app = esp_app_get_description();
    ESP_LOGI(TAG, "RaptHooker hub %s on an ESP32-P4 rev v%d.%d with %u MB of PSRAM", app->version, chip.revision / 100,
             chip.revision % 100, (unsigned)(esp_psram_get_size() / (1024 * 1024)));

    storage_mount();
    // Asked for from the web app or the screen: the card and the settings emptied, then a fresh start.
    factory_reset_check();
    log_file_started();
    // SQLite's temporary files (big sorts, VACUUM) on the card, outside the hub's data folder.
    sqlite_esp_init(STORAGE_ROOT "/tmp");
    // A firmware just installed is kept only once the hub runs on it (js/esp/updater.ts confirms it).
    ota_start_trial();
    net_start();
    console_start();
    // Backups to a RAPTHOOKER USB stick on the OTG port. The hub runs without it.
#if CONFIG_RH_HAS_USB_DRIVE
    if (usb_drive_start() != ESP_OK) ESP_LOGW(TAG, "USB drives won't be seen");
    // Screens set up over the same port, as esptool does on a Pi.
    else if (usb_serial_start() != ESP_OK) ESP_LOGW(TAG, "screens can't be set up over USB");
#endif
    // The board's own screen: the Wi-Fi set-up on the first start, then the pills. The hub runs without it.
#if CONFIG_RH_HAS_SCREEN
    if (display_start() != ESP_OK) ESP_LOGW(TAG, "the screen didn't start");
#else
    // Without one, a phone sets it up (or gives it a Wi-Fi network) on its hotspot, which comes on by itself.
    hotspot_auto();
#endif
    if (js_host_start(app_js_start, app_js_end - app_js_start - 1) != ESP_OK) ESP_LOGE(TAG, "the JavaScript engine didn't start");
}

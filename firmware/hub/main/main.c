#include <stdio.h>
#include "sdkconfig.h"
#include "console.h"
#include "display.h"
#include "esp_app_desc.h"
#include "esp_chip_info.h"
#include "esp_log.h"
#include "esp_ota_ops.h"
#include "esp_psram.h"
#include "js_host.h"
#include "js_ota.h"
#include "net.h"
#include "nvs_flash.h"
#include "sqlite_esp.h"
#include "storage.h"
#include "tz.h"
#include "usb_drive.h"

static const char *TAG = "hub";

// The bundled hub (js/build.mjs), embedded by main/CMakeLists.txt: its source, or on a board that can't compile it,
// its bytecode (tools/qjs-compile.c).
#if CONFIG_RH_JS_PRECOMPILED
extern const char app_start[] asm("_binary_app_qbc_start");
extern const char app_end[] asm("_binary_app_qbc_end");
#define APP_LEN ((size_t)(app_end - app_start))
#else
extern const char app_start[] asm("_binary_app_js_start");
extern const char app_end[] asm("_binary_app_js_end");
// Embedded as text, with a NUL after it.
#define APP_LEN ((size_t)(app_end - app_start - 1))
#endif

void app_main(void)
{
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
    ESP_LOGI(TAG, "RaptHooker hub %s on an %s rev v%d.%d with %u MB of PSRAM", app->version, CONFIG_IDF_TARGET, chip.revision / 100,
             chip.revision % 100, (unsigned)(esp_psram_get_size() / (1024 * 1024)));

    storage_mount();
    // SQLite's temporary files (big sorts, VACUUM) on the card, outside the hub's data folder.
    sqlite_esp_init(STORAGE_ROOT "/tmp");
    // A firmware just installed is kept only once the hub runs on it (js/esp/updater.ts confirms it).
    ota_start_trial();
    net_start();
    console_start();
    // Backups to a RAPTHOOKER USB stick on the OTG port. The hub runs without it.
#if CONFIG_RH_HAS_USB_DRIVE
    if (usb_drive_start() != ESP_OK) ESP_LOGW(TAG, "USB drives won't be seen");
#endif
    // The board's own screen: the Wi-Fi set-up on the first start, then the pills. The hub runs without it.
#if CONFIG_RH_HAS_SCREEN
    if (display_start() != ESP_OK) ESP_LOGW(TAG, "the screen didn't start");
#endif
    if (js_host_start(app_start, APP_LEN) != ESP_OK) ESP_LOGE(TAG, "the JavaScript engine didn't start");
}

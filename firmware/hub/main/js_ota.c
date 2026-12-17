/*
 * Updating the hub's firmware from a release (`__ota`), for js/esp/updater.ts: the image is downloaded straight into
 * the other app slot and checked (the chip it's for, its revision, its hash) before the board is told to start it.
 * The new firmware starts on trial: it confirms itself once the hub runs, and if it doesn't within a while (or the
 * board restarts before it does) the bootloader goes back to the firmware that was running.
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "board.h"
#include "c6.h"
#include "esp_app_desc.h"
#include "esp_crt_bundle.h"
#include "esp_https_ota.h"
#include "esp_log.h"
#include "esp_ota_ops.h"
#include "esp_timer.h"
#include "flash_job.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "js_ble.h"
#include "js_host.h"
#include "js_ota.h"
#include "log_file.h"
#include "sdkconfig.h"

static const char *TAG = "ota";

// A new firmware that hasn't confirmed itself by then is given up on.
#define TRIAL_US (10LL * 60 * 1000 * 1000)

#if CONFIG_ESP32P4_SELECTS_REV_LESS_V3
#define CHIP_BUILD "p4rev1"
#else
#define CHIP_BUILD "p4rev3"
#endif

typedef struct {
    char url[600];
    JSValue funcs[2];
    bool ok;
    char error[160];
    char version[32];
} job_t;

static volatile bool s_busy;
static volatile bool s_on_trial;
static char s_slot[17] = "";
static esp_timer_handle_t s_trial;

// This board's mark (board.h): in its image, so firmware put on a board can be checked against it.
static const char s_mark[] = BOARD_MARK;
#define MARK_HEAD 9  // "\x01RHBOARD=": the same in every board's

bool ota_image_for_board(const esp_partition_t *part, size_t len)
{
    const size_t chunk = 4096, keep = sizeof(s_mark) + 48;
    uint8_t *buf = malloc(chunk + keep);
    if (!part || !buf) {
        free(buf);
        return false;
    }
    size_t have = 0;
    int found = -1;  // 1: this board's mark, 0: another's
    for (size_t at = 0; at < len && found < 0;) {
        size_t n = len - at < chunk ? len - at : chunk;
        if (esp_partition_read(part, at, buf + have, n) != ESP_OK) break;
        at += n;
        have += n;
        for (size_t i = 0; i + MARK_HEAD <= have && found < 0; i++) {
            if (buf[i] != 0x01 || memcmp(buf + i, s_mark, MARK_HEAD)) continue;
            // Read on for the rest of it first, unless the image ends here.
            if (have - i < sizeof(s_mark) - 1 && at < len) break;
            found = have - i >= sizeof(s_mark) - 1 && !memcmp(buf + i, s_mark, sizeof(s_mark) - 1);
        }
        // What might be the start of a mark is kept for the next chunk.
        if (have > keep) {
            memmove(buf, buf + have - keep, keep);
            have = keep;
        }
    }
    free(buf);
    // Firmware from before marks was only ever for the first board.
    if (found < 0) return !strcmp(BOARD_ID, "jc4880p443c");
    return found == 1;
}

static void done(JSContext *ctx, void *arg)
{
    job_t *j = arg;
    JSValue r = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, r, "ok", JS_NewBool(ctx, j->ok));
    if (!j->ok) JS_SetPropertyStr(ctx, r, "error", JS_NewString(ctx, j->error));
    JS_SetPropertyStr(ctx, r, "version", JS_NewString(ctx, j->version));
    JSValue v = JS_Call(ctx, j->funcs[0], JS_UNDEFINED, 1, &r);
    JS_FreeValue(ctx, v);
    JS_FreeValue(ctx, r);
    JS_FreeValue(ctx, j->funcs[0]);
    JS_FreeValue(ctx, j->funcs[1]);
    free(j);
}

static void install_task(void *arg)
{
    job_t *j = arg;
    esp_http_client_config_t http = {
        .url = j->url,
        .crt_bundle_attach = esp_crt_bundle_attach,
        .timeout_ms = 30000,
        .buffer_size = 8192,
        .buffer_size_tx = 2048,
        .keep_alive_enable = true,
        .max_redirection_count = 5,
    };
    esp_https_ota_config_t cfg = {.http_config = &http};
    esp_https_ota_handle_t h = NULL;
    // Listening for Bluetooth slows the Wi-Fi to a tenth.
    js_ble_hold(true);
    int64_t t0 = esp_timer_get_time();
    esp_err_t e = esp_https_ota_begin(&cfg, &h);
    if (e != ESP_OK) {
        snprintf(j->error, sizeof(j->error), "couldn't download it (%s)", esp_err_to_name(e));
    } else {
        esp_app_desc_t desc;
        e = esp_https_ota_get_img_desc(h, &desc);
        if (e == ESP_OK && strcmp(desc.project_name, esp_app_get_description()->project_name)) {
            snprintf(j->error, sizeof(j->error), "that file isn't BrewHooker's firmware for this board");
            e = ESP_ERR_INVALID_VERSION;
        }
        if (e == ESP_OK) snprintf(j->version, sizeof(j->version), "%s", desc.version);
        if (e == ESP_OK) {
            do {
                e = esp_https_ota_perform(h);
            } while (e == ESP_ERR_HTTPS_OTA_IN_PROGRESS);
        }
        if (e == ESP_OK && !esp_https_ota_is_complete_data_received(h)) {
            snprintf(j->error, sizeof(j->error), "the download stopped part way");
            e = ESP_FAIL;
        }
        if (e == ESP_OK && !ota_image_for_board(esp_ota_get_next_update_partition(NULL), esp_https_ota_get_image_len_read(h))) {
            snprintf(j->error, sizeof(j->error), "that file is BrewHooker's firmware for another board");
            e = ESP_ERR_INVALID_VERSION;
        }
        if (e == ESP_OK) {
            // Checks the image (chip, revision, hash) and makes it the one to start next.
            e = esp_https_ota_finish(h);
            if (e != ESP_OK)
                snprintf(j->error, sizeof(j->error), e == ESP_ERR_OTA_VALIDATE_FAILED ? "the firmware didn't check out (is it for this board?)" : "couldn't install it (%s)", esp_err_to_name(e));
        } else {
            if (!j->error[0]) snprintf(j->error, sizeof(j->error), "the download failed (%s)", esp_err_to_name(e));
            esp_https_ota_abort(h);
        }
    }
    js_ble_hold(false);
    j->ok = e == ESP_OK;
    ESP_LOGI(TAG, "%s %s in %lld s", j->ok ? "installed" : "didn't install", j->version, (esp_timer_get_time() - t0) / 1000000);
    if (!j->ok) ESP_LOGW(TAG, "%s", j->error);
    s_busy = false;
    while (!js_host_post(done, j)) vTaskDelay(pdMS_TO_TICKS(100));
    vTaskDelete(NULL);
}

/** install(url): a promise for { ok, error?, version }. The board isn't restarted. */
static JSValue js_install(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    if (s_busy) return JS_ThrowInternalError(ctx, "an update is already being installed");
    const char *url = JS_ToCString(ctx, argv[0]);
    if (!url) return JS_EXCEPTION;
    job_t *j = calloc(1, sizeof(*j));
    if (!j) {
        JS_FreeCString(ctx, url);
        return JS_ThrowOutOfMemory(ctx);
    }
    snprintf(j->url, sizeof(j->url), "%s", url);
    JS_FreeCString(ctx, url);
    JSValue p = JS_NewPromiseCapability(ctx, j->funcs);
    if (JS_IsException(p)) {
        free(j);
        return p;
    }
    s_busy = true;
    if (xTaskCreate(install_task, "ota", 8192, j, 3, NULL) != pdPASS) {
        s_busy = false;
        JS_FreeValue(ctx, j->funcs[0]);
        JS_FreeValue(ctx, j->funcs[1]);
        JS_FreeValue(ctx, p);
        free(j);
        return JS_ThrowInternalError(ctx, "no memory to install the update");
    }
    return p;
}

/** "trial" when this firmware hasn't confirmed itself since it was installed, otherwise "confirmed". */
static JSValue js_state(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    return JS_NewString(ctx, s_on_trial ? "trial" : "confirmed");
}

static void restart_for_c6(void *arg)
{
    log_file_flush(500);
    esp_restart();
}

static esp_err_t confirm_job(void *arg)
{
    esp_err_t e = esp_ota_mark_app_valid_cancel_rollback();
    if (e == ESP_OK) {
        if (s_trial) esp_timer_stop(s_trial);
        s_on_trial = false;
        ESP_LOGI(TAG, "this firmware is confirmed");
        if (c6_update_waiting()) {
            ESP_LOGW(TAG, "restarting to update the ESP32-C6");
            static esp_timer_handle_t t;
            const esp_timer_create_args_t a = {.callback = restart_for_c6, .name = "c6-restart"};
            if (t || esp_timer_create(&a, &t) == ESP_OK) esp_timer_start_once(t, 3000 * 1000);
        }
    }
    return e;
}

static JSValue js_confirm(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    // It writes the flash: not from this task's stack (PSRAM).
    return JS_NewBool(ctx, flash_job(confirm_job, NULL) == ESP_OK);
}

/** The release asset this board and chip take: rapthooker-<version>-<this>.bin */
const char *ota_asset(void) { return BOARD_ID "-" CHIP_BUILD; }

static JSValue js_asset(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    return JS_NewString(ctx, ota_asset());
}

/** The app slot running ("ota_0" or "ota_1"): after an update, the other one unless the board went back. */
static JSValue js_slot(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    return JS_NewString(ctx, s_slot);
}

static const JSCFunctionListEntry FUNCS[] = {
    JS_CFUNC_DEF("install", 1, js_install),
    JS_CFUNC_DEF("state", 0, js_state),
    JS_CFUNC_DEF("confirm", 0, js_confirm),
    JS_CFUNC_DEF("asset", 0, js_asset),
    JS_CFUNC_DEF("slot", 0, js_slot),
};

void js_ota_install(JSContext *ctx)
{
    JSValue global = JS_GetGlobalObject(ctx);
    JSValue o = JS_NewObject(ctx);
    JS_SetPropertyFunctionList(ctx, o, FUNCS, sizeof(FUNCS) / sizeof(FUNCS[0]));
    JS_SetPropertyStr(ctx, global, "__ota", o);
    JS_FreeValue(ctx, global);
}

static void give_up(void *arg)
{
    ESP_LOGE(TAG, "this firmware didn't get the hub going: back to the one before");
    esp_ota_mark_app_invalid_rollback_and_reboot();
}

void ota_start_trial(void)
{
    const esp_partition_t *running = esp_ota_get_running_partition();
    if (running) snprintf(s_slot, sizeof(s_slot), "%s", running->label);
    esp_ota_img_states_t st;
    if (!running || esp_ota_get_state_partition(running, &st) != ESP_OK || st != ESP_OTA_IMG_PENDING_VERIFY) return;
    s_on_trial = true;
    ESP_LOGW(TAG, "new firmware on trial: it's kept once the hub runs");
    const esp_timer_create_args_t a = {.callback = give_up, .name = "ota-trial"};
    if (esp_timer_create(&a, &s_trial) == ESP_OK) esp_timer_start_once(s_trial, TRIAL_US);
}

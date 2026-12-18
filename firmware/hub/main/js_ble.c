// The hub's own Bluetooth: see js_ble.h.
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "esp_heap_caps.h"
#include "esp_hosted.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "host/ble_gap.h"
#include "host/ble_hs.h"
#include "js_ble.h"
#include "js_host.h"
#include "nimble/nimble_port.h"
#include "nimble/nimble_port_freertos.h"

static const char *TAG = "ble";

#define PSRAM (MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT)
#define MAX_PATTERNS 8
#define MAX_PATTERN_LEN 16
#define MAX_MFR 4
// Scanning shares the ESP32-C6's radio with Wi-Fi: listen 30 ms in every 60 (as BlueZ does by default).
#define SCAN_INTERVAL 0x60  // 0.625 ms units
#define SCAN_WINDOW 0x30

typedef struct {
    uint8_t len;
    uint8_t bytes[MAX_PATTERN_LEN];
} pattern_t;

// Set on the engine's task, read on NimBLE's: changed only while not scanning.
static pattern_t s_patterns[MAX_PATTERNS];
static int s_n_patterns;
static bool s_active;
static uint16_t s_interval = SCAN_INTERVAL, s_window = SCAN_WINDOW;

static volatile bool s_want_scan;
static volatile bool s_synced;
static bool s_started;  // NimBLE is up (or starting)
static JSValue s_on_advert = JS_UNDEFINED;
static JSValue s_on_state = JS_UNDEFINED;

// Big transfers in progress (js_ble_hold): scanning at all cuts the C6's Wi-Fi to a tenth, so it pauses meanwhile.
static portMUX_TYPE s_hold_lock = portMUX_INITIALIZER_UNLOCKED;
static int s_holds;
static volatile bool s_held;
static esp_timer_handle_t s_resume_timer;
#define RESUME_AFTER_US (1500 * 1000)
// Adverts posted to JavaScript and not yet taken.
#define MAX_WAITING 32
static int s_waiting;

// ---------------------------------------------------------------- to JavaScript

typedef struct {
    char address[18];
    int8_t rssi;
    uint8_t n_mfr;
    struct {
        uint16_t company;
        uint8_t len;
        uint8_t data[29];
    } mfr[MAX_MFR];
} advert_t;

typedef struct {
    char state[16];
    char message[96];
} state_t;

static void deliver_advert(JSContext *ctx, void *arg)
{
    advert_t *a = arg;
    taskENTER_CRITICAL(&s_hold_lock);
    s_waiting--;
    taskEXIT_CRITICAL(&s_hold_lock);
    if (JS_IsFunction(ctx, s_on_advert)) {
        JSValue list = JS_NewArray(ctx);
        for (int i = 0; i < a->n_mfr; i++) {
            JSValue pair = JS_NewArray(ctx);
            JS_SetPropertyUint32(ctx, pair, 0, JS_NewInt32(ctx, a->mfr[i].company));
            JS_SetPropertyUint32(ctx, pair, 1, JS_NewUint8ArrayCopy(ctx, a->mfr[i].data, a->mfr[i].len));
            JS_SetPropertyUint32(ctx, list, i, pair);
        }
        JSValue args[3] = {JS_NewString(ctx, a->address), JS_NewInt32(ctx, a->rssi), list};
        JSValue r = JS_Call(ctx, s_on_advert, JS_UNDEFINED, 3, args);
        if (JS_IsException(r)) JS_FreeValue(ctx, JS_GetException(ctx));
        JS_FreeValue(ctx, r);
        for (int i = 0; i < 3; i++) JS_FreeValue(ctx, args[i]);
    }
    heap_caps_free(a);
}

static void deliver_state(JSContext *ctx, void *arg)
{
    state_t *s = arg;
    if (JS_IsFunction(ctx, s_on_state)) {
        JSValue args[2] = {JS_NewString(ctx, s->state), s->message[0] ? JS_NewString(ctx, s->message) : JS_NULL};
        JSValue r = JS_Call(ctx, s_on_state, JS_UNDEFINED, 2, args);
        if (JS_IsException(r)) JS_FreeValue(ctx, JS_GetException(ctx));
        JS_FreeValue(ctx, r);
        JS_FreeValue(ctx, args[0]);
        JS_FreeValue(ctx, args[1]);
    }
    heap_caps_free(s);
}

static void post_state(const char *state, const char *fmt, ...)
{
    state_t *s = heap_caps_calloc(1, sizeof(*s), PSRAM);
    if (!s) return;
    snprintf(s->state, sizeof(s->state), "%s", state);
    if (fmt) {
        va_list ap;
        va_start(ap, fmt);
        vsnprintf(s->message, sizeof(s->message), fmt, ap);
        va_end(ap);
    }
    if (!js_host_post(deliver_state, s)) heap_caps_free(s);
}

// ---------------------------------------------------------------- scanning

static bool wanted(const uint8_t *mfr, uint8_t len)
{
    for (int i = 0; i < s_n_patterns; i++) {
        if (len >= s_patterns[i].len && !memcmp(mfr, s_patterns[i].bytes, s_patterns[i].len)) return true;
    }
    return false;
}

static void on_report(const uint8_t *addr, int8_t rssi, const uint8_t *data, uint8_t len)
{
    advert_t a = {0};
    bool match = false;
    // AD structures: length, type, data. Manufacturer data (0xFF) starts with the company id, little-endian.
    for (int i = 0; i + 1 < len;) {
        uint8_t n = data[i];
        if (n == 0 || i + 1 + n > len) break;
        const uint8_t *p = &data[i + 2];
        uint8_t plen = n - 1;
        if (data[i + 1] == 0xFF && plen >= 2 && a.n_mfr < MAX_MFR) {
            if (wanted(p, plen)) match = true;
            a.mfr[a.n_mfr].company = p[0] | (p[1] << 8);
            a.mfr[a.n_mfr].len = plen - 2 > sizeof(a.mfr[0].data) ? sizeof(a.mfr[0].data) : plen - 2;
            memcpy(a.mfr[a.n_mfr].data, p + 2, a.mfr[a.n_mfr].len);
            a.n_mfr++;
        }
        i += 1 + n;
    }
    if (!match) return;
    snprintf(a.address, sizeof(a.address), "%02X:%02X:%02X:%02X:%02X:%02X", addr[5], addr[4], addr[3], addr[2], addr[1],
             addr[0]);
    a.rssi = rssi;
    // Only so many wait for JavaScript: a flood of them (anyone nearby can send a RAPT company id) mustn't fill its
    // queue, which requests and everything else go through. Dropped ones are repeated soon enough.
    taskENTER_CRITICAL(&s_hold_lock);
    bool room = s_waiting < MAX_WAITING;
    if (room) s_waiting++;
    taskEXIT_CRITICAL(&s_hold_lock);
    if (!room) return;
    advert_t *copy = heap_caps_malloc(sizeof(a), PSRAM);
    if (copy) *copy = a;
    if (!copy || !js_host_post(deliver_advert, copy)) {
        heap_caps_free(copy);
        taskENTER_CRITICAL(&s_hold_lock);
        s_waiting--;
        taskEXIT_CRITICAL(&s_hold_lock);
    }
}

static int on_gap(struct ble_gap_event *event, void *arg);

static void start_scan(void)
{
    if (!s_synced || !s_want_scan || s_held || ble_gap_disc_active()) return;
    uint8_t own;
    if (ble_hs_id_infer_auto(0, &own) != 0) own = BLE_OWN_ADDR_PUBLIC;
    struct ble_gap_disc_params p = {
        .itvl = s_interval,
        .window = s_window,
        .filter_policy = 0,
        .limited = 0,
        .passive = !s_active,
        // Every advert, not only new devices: pills repeat theirs with new readings.
        .filter_duplicates = 0,
    };
    int rc = ble_gap_disc(own, BLE_HS_FOREVER, &p, on_gap, NULL);
    if (rc != 0) {
        ESP_LOGW(TAG, "couldn't start scanning (%d)", rc);
        post_state("error", "Couldn't start listening (NimBLE error %d)", rc);
    } else if (s_held) {
        // Held just as it started (js_ble_hold saw no scan to stop): stopped again.
        ble_gap_disc_cancel();
    } else {
        post_state("scanning", NULL);
    }
}

static int on_gap(struct ble_gap_event *event, void *arg)
{
    switch (event->type) {
    case BLE_GAP_EVENT_DISC:
        on_report(event->disc.addr.val, event->disc.rssi, event->disc.data, event->disc.length_data);
        break;
    case BLE_GAP_EVENT_DISC_COMPLETE:
        // Scanning ended (it shouldn't, with no time limit): start again if it's still wanted.
        start_scan();
        break;
    default:
        break;
    }
    return 0;
}

static void resume(void *arg)
{
    taskENTER_CRITICAL(&s_hold_lock);
    bool free = s_holds == 0;
    if (free) s_held = false;
    taskEXIT_CRITICAL(&s_hold_lock);
    if (free) start_scan();
}

void js_ble_hold(bool on)
{
    taskENTER_CRITICAL(&s_hold_lock);
    int before = s_holds;
    s_holds += on ? 1 : (s_holds > 0 ? -1 : 0);
    int after = s_holds;
    if (on) s_held = true;
    taskEXIT_CRITICAL(&s_hold_lock);
    if (on && before == 0) {
        if (s_resume_timer) esp_timer_stop(s_resume_timer);
        bool active = s_synced && ble_gap_disc_active();
        int rc = active ? ble_gap_disc_cancel() : 0;
        ESP_LOGD(TAG, "paused for a transfer (was %s, cancel %d)", active ? "listening" : "not listening", rc);
    } else if (!on && before > 0 && after == 0) {
        if (!s_resume_timer) {
            const esp_timer_create_args_t args = {.callback = resume, .name = "ble-resume"};
            if (esp_timer_create(&args, &s_resume_timer) != ESP_OK) {
                resume(NULL);
                return;
            }
        }
        esp_timer_stop(s_resume_timer);
        esp_timer_start_once(s_resume_timer, RESUME_AFTER_US);
    }
}

static void on_sync(void)
{
    s_synced = true;
    ESP_LOGI(TAG, "Bluetooth ready");
    start_scan();
}

static void on_reset(int reason)
{
    s_synced = false;
    ESP_LOGW(TAG, "Bluetooth reset (%d)", reason);
    post_state("starting", "The Bluetooth controller restarted");
}

static void host_task(void *param)
{
    nimble_port_run();
    nimble_port_freertos_deinit();
}

/** Brings Bluetooth up, away from the engine's task (the ESP32-C6 takes a moment to answer). */
static void init_task(void *arg)
{
    esp_err_t err = esp_hosted_bt_controller_init();
    if (err == ESP_OK) err = esp_hosted_bt_controller_enable();
    // Older ESP-Hosted firmware on the ESP32-C6 has no call for it: its controller starts by itself.
    if (err == ESP_ERR_NOT_SUPPORTED) {
        ESP_LOGI(TAG, "the ESP32-C6 starts its Bluetooth controller itself");
        err = ESP_OK;
    }
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "the ESP32-C6's Bluetooth didn't start: %s", esp_err_to_name(err));
        post_state("error", "The ESP32-C6's Bluetooth didn't start (%s)", esp_err_to_name(err));
        s_started = false;
        vTaskDelete(NULL);
        return;
    }
    err = nimble_port_init();
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "NimBLE didn't start: %s", esp_err_to_name(err));
        post_state("error", "Bluetooth didn't start (%s)", esp_err_to_name(err));
        s_started = false;
        vTaskDelete(NULL);
        return;
    }
    ble_hs_cfg.sync_cb = on_sync;
    ble_hs_cfg.reset_cb = on_reset;
    nimble_port_freertos_init(host_task);
    vTaskDelete(NULL);
}

// ---------------------------------------------------------------- JavaScript's side

/**
 * start({ active, patterns: [bytes...] }, onAdvert(address, rssi, [[company, bytes]...]), onState(state, message)):
 * listens for adverts whose manufacturer data (company id first, little-endian) starts with one of the patterns.
 */
static JSValue js_start(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    if (argc < 3 || !JS_IsObject(argv[0]) || !JS_IsFunction(ctx, argv[1]) || !JS_IsFunction(ctx, argv[2])) {
        return JS_ThrowTypeError(ctx, "start(options, onAdvert, onState)");
    }
    if (s_synced && ble_gap_disc_active()) ble_gap_disc_cancel();
    JSValue active = JS_GetPropertyStr(ctx, argv[0], "active");
    s_active = JS_ToBool(ctx, active);
    JS_FreeValue(ctx, active);
    // Optional, in ms: how often to listen, and for how long each time.
    int32_t ms;
    JSValue v = JS_GetPropertyStr(ctx, argv[0], "intervalMs");
    s_interval = JS_IsNumber(v) && !JS_ToInt32(ctx, &ms, v) && ms >= 3 && ms <= 10000 ? ms * 1000 / 625 : SCAN_INTERVAL;
    JS_FreeValue(ctx, v);
    v = JS_GetPropertyStr(ctx, argv[0], "windowMs");
    s_window = JS_IsNumber(v) && !JS_ToInt32(ctx, &ms, v) && ms >= 3 && ms <= 10000 ? ms * 1000 / 625 : SCAN_WINDOW;
    JS_FreeValue(ctx, v);
    if (s_window > s_interval) s_window = s_interval;
    JSValue list = JS_GetPropertyStr(ctx, argv[0], "patterns");
    s_n_patterns = 0;
    for (uint32_t i = 0; i < MAX_PATTERNS; i++) {
        JSValue p = JS_GetPropertyUint32(ctx, list, i);
        size_t len;
        uint8_t *bytes = JS_IsUndefined(p) ? NULL : JS_GetUint8Array(ctx, &len, p);
        if (!bytes) {
            if (!JS_IsUndefined(p)) JS_FreeValue(ctx, JS_GetException(ctx));
            JS_FreeValue(ctx, p);
            break;
        }
        s_patterns[s_n_patterns].len = len > MAX_PATTERN_LEN ? MAX_PATTERN_LEN : len;
        memcpy(s_patterns[s_n_patterns].bytes, bytes, s_patterns[s_n_patterns].len);
        s_n_patterns++;
        JS_FreeValue(ctx, p);
    }
    JS_FreeValue(ctx, list);
    JS_FreeValue(ctx, s_on_advert);
    JS_FreeValue(ctx, s_on_state);
    s_on_advert = JS_DupValue(ctx, argv[1]);
    s_on_state = JS_DupValue(ctx, argv[2]);
    s_want_scan = true;
    if (!s_started) {
        s_started = true;
        if (xTaskCreatePinnedToCore(init_task, "ble-init", 4096, NULL, 5, NULL, 0) != pdPASS) {
            s_started = false;
            return JS_ThrowInternalError(ctx, "no memory to start Bluetooth");
        }
    } else if (s_synced) {
        start_scan();
    }
    return JS_UNDEFINED;
}

/** stop(): stops listening (Bluetooth stays up, ready to start again). */
static JSValue js_stop(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    s_want_scan = false;
    if (s_synced && ble_gap_disc_active()) ble_gap_disc_cancel();
    return JS_UNDEFINED;
}

static const JSCFunctionListEntry FUNCS[] = {
    JS_CFUNC_DEF("start", 3, js_start),
    JS_CFUNC_DEF("stop", 0, js_stop),
};

void js_ble_install(JSContext *ctx)
{
    JSValue global = JS_GetGlobalObject(ctx);
    JSValue o = JS_NewObject(ctx);
    JS_SetPropertyFunctionList(ctx, o, FUNCS, sizeof(FUNCS) / sizeof(FUNCS[0]));
    JS_SetPropertyStr(ctx, global, "__ble", o);
    JS_FreeValue(ctx, global);
}

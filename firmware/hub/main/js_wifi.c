/*
 * The hub's Wi-Fi for setting screens and iSpindels up (`__wifi`, for js/esp/wifi.ts): what NetworkManager does for a
 * Pi. Scanning and joining a device's hotspot take seconds, so they run on a task of their own, one at a time, and
 * answer with a promise. The hotspot is never saved: the hub goes back to its own network after (net.c).
 */
#include <stdio.h>
#include <string.h>
#include "sdkconfig.h"
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/task.h"
#include "hotspot.h"
#include "js_host.h"
#include "js_wifi.h"
#include "net.h"

static const char *TAG = "js_wifi";

#define MAX_APS 64

typedef enum { JOB_SCAN, JOB_JOIN, JOB_LEAVE } kind_t;

typedef struct {
    kind_t kind;
    char ssid[33];
    int timeout_ms;
    JSValue funcs[2];
    esp_err_t err;
    int count;
    net_ap_t aps[MAX_APS];
    char ip[16];
} job_t;

static QueueHandle_t s_jobs;

static void done(JSContext *ctx, void *arg)
{
    job_t *j = arg;
    JSValue r;
    if (j->kind == JOB_SCAN) {
        r = JS_NewArray(ctx);
        for (int i = 0; i < j->count; i++) {
            const net_ap_t *a = &j->aps[i];
            char bssid[18];
            snprintf(bssid, sizeof(bssid), "%02X:%02X:%02X:%02X:%02X:%02X", a->bssid[0], a->bssid[1], a->bssid[2], a->bssid[3], a->bssid[4], a->bssid[5]);
            JSValue o = JS_NewObject(ctx);
            JS_SetPropertyStr(ctx, o, "ssid", JS_NewString(ctx, a->ssid));
            JS_SetPropertyStr(ctx, o, "bssid", JS_NewString(ctx, bssid));
            JS_SetPropertyStr(ctx, o, "rssi", JS_NewInt32(ctx, a->rssi));
            JS_SetPropertyStr(ctx, o, "channel", JS_NewInt32(ctx, a->channel));
            JS_SetPropertyStr(ctx, o, "secure", JS_NewBool(ctx, a->secure));
            JS_SetPropertyUint32(ctx, r, i, o);
        }
    } else {
        r = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, r, "ok", JS_NewBool(ctx, j->err == ESP_OK));
        if (j->err != ESP_OK) JS_SetPropertyStr(ctx, r, "error", JS_NewString(ctx, esp_err_to_name(j->err)));
        JS_SetPropertyStr(ctx, r, "ip", JS_NewString(ctx, j->ip));
    }
    // A failed scan rejects; joining and leaving say how it went.
    bool rejected = j->kind == JOB_SCAN && j->count < 0;
    if (rejected) {
        JS_FreeValue(ctx, r);
        r = JS_NewError(ctx);
        JS_SetPropertyStr(ctx, r, "message", JS_NewString(ctx, "Couldn't look for Wi-Fi networks"));
    }
    JSValue v = JS_Call(ctx, j->funcs[rejected ? 1 : 0], JS_UNDEFINED, 1, &r);
    JS_FreeValue(ctx, v);
    JS_FreeValue(ctx, r);
    JS_FreeValue(ctx, j->funcs[0]);
    JS_FreeValue(ctx, j->funcs[1]);
    free(j);
}

static void worker(void *arg)
{
    job_t *j;
    for (;;) {
        if (xQueueReceive(s_jobs, &j, portMAX_DELAY) != pdTRUE) continue;
        switch (j->kind) {
            case JOB_SCAN:
                j->count = net_scan_devices(j->aps, MAX_APS);
                break;
            case JOB_JOIN:
                j->err = net_join_hotspot(j->ssid, j->timeout_ms);
                break;
            case JOB_LEAVE:
                j->err = net_leave_hotspot(j->timeout_ms);
                break;
        }
        net_wifi_ip(j->ip, sizeof(j->ip));
        while (!js_host_post(done, j)) vTaskDelay(pdMS_TO_TICKS(100));
    }
}

static JSValue queue(JSContext *ctx, kind_t kind, const char *ssid, int timeout_ms)
{
    job_t *j = calloc(1, sizeof(*j));
    if (!j) return JS_ThrowOutOfMemory(ctx);
    j->kind = kind;
    j->timeout_ms = timeout_ms;
    if (ssid) snprintf(j->ssid, sizeof(j->ssid), "%s", ssid);
    JSValue p = JS_NewPromiseCapability(ctx, j->funcs);
    if (JS_IsException(p)) {
        free(j);
        return p;
    }
    if (xQueueSend(s_jobs, &j, 0) != pdTRUE) {
        JS_FreeValue(ctx, j->funcs[0]);
        JS_FreeValue(ctx, j->funcs[1]);
        JS_FreeValue(ctx, p);
        free(j);
        return JS_ThrowInternalError(ctx, "too much Wi-Fi work waiting");
    }
    return p;
}

/** scan(): every access point it sees on 2.4 GHz, strongest first. */
static JSValue js_scan(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    return queue(ctx, JOB_SCAN, NULL, 0);
}

/** join(ssid, timeoutMs): onto an open hotspot for now; { ok, error?, ip }. */
static JSValue js_join(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    const char *ssid = JS_ToCString(ctx, argv[0]);
    if (!ssid) return JS_EXCEPTION;
    int32_t ms = 30000;
    if (argc > 1) JS_ToInt32(ctx, &ms, argv[1]);
    JSValue p = queue(ctx, JOB_JOIN, ssid, ms);
    JS_FreeCString(ctx, ssid);
    return p;
}

/** leave(timeoutMs): back on the hub's own network; { ok, error?, ip }. */
static JSValue js_leave(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    int32_t ms = 60000;
    if (argc > 0) JS_ToInt32(ctx, &ms, argv[0]);
    return queue(ctx, JOB_LEAVE, NULL, ms);
}

/** status(): the Wi-Fi network it's on (or trying), whether that's a device's hotspot, and whether Ethernet's up. */
static JSValue js_status(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    char ssid[33], ip[16];
    net_ssid(ssid, sizeof(ssid));
    net_wifi_ip(ip, sizeof(ip));
    char pass[65];
    bool knows = ssid[0] && net_saved_password(ssid, pass, sizeof(pass));
    memset(pass, 0, sizeof(pass));
    JSValue o = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, o, "ssid", JS_NewString(ctx, ssid));
    JS_SetPropertyStr(ctx, o, "connected", JS_NewBool(ctx, net_wifi_connected()));
    JS_SetPropertyStr(ctx, o, "channel", JS_NewInt32(ctx, net_channel()));
    JS_SetPropertyStr(ctx, o, "rssi", JS_NewInt32(ctx, net_rssi()));
    JS_SetPropertyStr(ctx, o, "ip", JS_NewString(ctx, ip));
    JS_SetPropertyStr(ctx, o, "hotspot", JS_NewBool(ctx, net_on_hotspot()));
    JS_SetPropertyStr(ctx, o, "knowsPassword", JS_NewBool(ctx, knows));
    JS_SetPropertyStr(ctx, o, "ethernet", JS_NewBool(ctx, net_ethernet()));
    return o;
}

/** password(ssid): the saved network's password, when that's the network asked about; otherwise null. */
static JSValue js_password(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    const char *ssid = JS_ToCString(ctx, argv[0]);
    if (!ssid) return JS_EXCEPTION;
    char pass[65];
    bool ok = net_saved_password(ssid, pass, sizeof(pass));
    JS_FreeCString(ctx, ssid);
    JSValue r = ok ? JS_NewString(ctx, pass) : JS_NULL;
    memset(pass, 0, sizeof(pass));
    return r;
}

/** hotspot(): the hub's own Wi-Fi, where its password can be set (a board without a screen); otherwise null. */
static JSValue js_hotspot(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
#if CONFIG_RH_HAS_SCREEN
    return JS_NULL;
#else
    JSValue o = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, o, "ssid", JS_NewString(ctx, hotspot_ssid()));
    JS_SetPropertyStr(ctx, o, "defaultPassword", JS_NewBool(ctx, hotspot_password_default()));
    return o;
#endif
}

/** setHotspotPassword(password): kept on the card and used from now on. */
static JSValue js_set_hotspot_password(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    const char *password = JS_ToCString(ctx, argv[0]);
    if (!password) return JS_EXCEPTION;
    esp_err_t e = hotspot_set_password(password);
    JS_FreeCString(ctx, password);
    if (e == ESP_ERR_INVALID_ARG) return JS_ThrowRangeError(ctx, "Use 8 to 63 letters, digits or symbols (no space at either end)");
    if (e == ESP_ERR_NOT_SUPPORTED) return JS_ThrowTypeError(ctx, "This board shows a new password on its screen each time");
    if (e != ESP_OK) return JS_ThrowInternalError(ctx, "Couldn't keep the password on the microSD card (%s)", esp_err_to_name(e));
    return JS_UNDEFINED;
}

static const JSCFunctionListEntry FUNCS[] = {
    JS_CFUNC_DEF("scan", 0, js_scan),
    JS_CFUNC_DEF("join", 2, js_join),
    JS_CFUNC_DEF("leave", 1, js_leave),
    JS_CFUNC_DEF("status", 0, js_status),
    JS_CFUNC_DEF("password", 1, js_password),
    JS_CFUNC_DEF("hotspot", 0, js_hotspot),
    JS_CFUNC_DEF("setHotspotPassword", 1, js_set_hotspot_password),
};

void js_wifi_install(JSContext *ctx)
{
    if (!s_jobs) {
        s_jobs = xQueueCreate(4, sizeof(job_t *));
        // Its stack in internal RAM: joining reads and writes the Wi-Fi's settings.
        if (!s_jobs || xTaskCreate(worker, "wifi-jobs", 4096, NULL, 4, NULL) != pdPASS) ESP_LOGE(TAG, "no memory for the Wi-Fi task");
    }
    JSValue global = JS_GetGlobalObject(ctx);
    JSValue o = JS_NewObject(ctx);
    JS_SetPropertyFunctionList(ctx, o, FUNCS, sizeof(FUNCS) / sizeof(FUNCS[0]));
    JS_SetPropertyStr(ctx, global, "__wifi", o);
    JS_FreeValue(ctx, global);
}

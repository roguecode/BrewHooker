/*
 * MQTT for the hub's JavaScript through ESP-IDF's client (esp-mqtt), with the part of the mqtt package's API the hub
 * uses built on it in js/node/packages.ts. Each client has a number; what happens to it (connected, a message, an
 * acknowledgement, an error, closed, ended) goes to one JavaScript function as (id, what, ...). Errors carry the codes
 * the mqtt package gives (the broker's refusal as a number, the socket's or TLS's as Node's names), so the hub explains
 * them the same way.
 */
#include <errno.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "esp_crt_bundle.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_tls.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "js_host.h"
#include "js_mqtt.h"
#include "mbedtls/x509.h"
#include "mqtt_client.h"

static const char *TAG = "mqtt";

#define MAX_CLIENTS 4
#define MAX_MESSAGE (16 * 1024)
#define PSRAM (MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT)

typedef enum { EV_CONNECT, EV_CLOSE, EV_ERROR, EV_MESSAGE, EV_ACK, EV_END } ev_type_t;

typedef struct {
    int id;
    ev_type_t type;
    int msg_id;
    bool retain;
    char *topic;
    uint8_t *data;
    size_t len;
    char code[40];
    int number;  // the broker's refusal (1-5), when that's what it is
    char message[160];
    void *client;  // EV_END: the client, let go of on JavaScript's task
} mq_event_t;

typedef struct {
    int id;
    esp_mqtt_client_handle_t c;
    bool closing;
    char host[96];
    // A message arriving in pieces (bigger than the client's buffer)
    char *topic;
    uint8_t *data;
    size_t total, got;
    bool retain;
    bool force;
} mq_t;

static mq_t *s_clients[MAX_CLIENTS];
static int s_next_id = 1;
static JSValue s_handler = JS_UNDEFINED;

// ---------------------------------------------------------------- to JavaScript

static void ev_free(mq_event_t *e)
{
    free(e->topic);
    heap_caps_free(e->data);
    free(e);
}

/** On JavaScript's task (which looks clients up), once the client's stopped. */
static void client_free(mq_t *m)
{
    for (int i = 0; i < MAX_CLIENTS; i++)
        if (s_clients[i] == m) s_clients[i] = NULL;
    free(m->topic);
    heap_caps_free(m->data);
    free(m);
}

static void deliver(JSContext *ctx, void *arg)
{
    mq_event_t *e = arg;
    if (e->type == EV_END && e->client) client_free(e->client);
    if (JS_IsFunction(ctx, s_handler)) {
        JSValue args[5];
        int n = 2;
        args[0] = JS_NewInt32(ctx, e->id);
        static const char *NAMES[] = {"connect", "close", "error", "message", "ack", "end"};
        args[1] = JS_NewString(ctx, NAMES[e->type]);
        if (e->type == EV_ERROR) {
            JSValue err = JS_NewObject(ctx);
            JS_SetPropertyStr(ctx, err, "message", JS_NewString(ctx, e->message));
            JS_SetPropertyStr(ctx, err, "code", e->number ? JS_NewInt32(ctx, e->number) : JS_NewString(ctx, e->code));
            args[n++] = err;
        } else if (e->type == EV_MESSAGE) {
            args[n++] = JS_NewString(ctx, e->topic ? e->topic : "");
            args[n++] = JS_NewUint8ArrayCopy(ctx, e->data ? e->data : (const uint8_t *)"", e->len);
            args[n++] = JS_NewBool(ctx, e->retain);
        } else if (e->type == EV_ACK) {
            args[n++] = JS_NewInt32(ctx, e->msg_id);
        }
        JSValue r = JS_Call(ctx, s_handler, JS_UNDEFINED, n, args);
        if (JS_IsException(r)) {
            JSValue ex = JS_GetException(ctx);
            const char *s = JS_ToCString(ctx, ex);
            ESP_LOGW(TAG, "the MQTT handler threw: %s", s ? s : "?");
            JS_FreeCString(ctx, s);
            JS_FreeValue(ctx, ex);
        }
        JS_FreeValue(ctx, r);
        for (int i = 0; i < n; i++) JS_FreeValue(ctx, args[i]);
    }
    ev_free(e);
}

/** Hands an event to the engine; what changes the client's state waits for room rather than being dropped. */
static void post(mq_event_t *e)
{
    for (int tries = 0; !js_host_post(deliver, e); tries++) {
        if (e->type == EV_MESSAGE || tries > 50) {
            ESP_LOGW(TAG, "the engine is too busy: an MQTT event was dropped");
            ev_free(e);
            return;
        }
        vTaskDelay(pdMS_TO_TICKS(100));
    }
}

static mq_event_t *new_event(mq_t *m, ev_type_t type)
{
    mq_event_t *e = calloc(1, sizeof(*e));
    if (e) {
        e->id = m->id;
        e->type = type;
    }
    return e;
}

static void post_error(mq_t *m, const char *code, int number, const char *fmt, ...)
{
    mq_event_t *e = new_event(m, EV_ERROR);
    if (!e) return;
    snprintf(e->code, sizeof(e->code), "%s", code);
    e->number = number;
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(e->message, sizeof(e->message), fmt, ap);
    va_end(ap);
    post(e);
}

// ---------------------------------------------------------------- esp-mqtt's events, on its task

static void transport_error(mq_t *m, const esp_mqtt_error_codes_t *er)
{
    switch (er->esp_tls_last_esp_err) {
    case ESP_ERR_ESP_TLS_CANNOT_RESOLVE_HOSTNAME:
        post_error(m, "ENOTFOUND", 0, "getaddrinfo ENOTFOUND %s", m->host);
        return;
    case ESP_ERR_ESP_TLS_CONNECTION_TIMEOUT:
        post_error(m, "ETIMEDOUT", 0, "connect ETIMEDOUT %s", m->host);
        return;
    case ESP_ERR_MBEDTLS_SSL_HANDSHAKE_FAILED: {
        int f = er->esp_tls_cert_verify_flags;
        if (f & MBEDTLS_X509_BADCERT_EXPIRED) post_error(m, "CERT_HAS_EXPIRED", 0, "certificate has expired");
        else if (f & MBEDTLS_X509_BADCERT_CN_MISMATCH) post_error(m, "ERR_TLS_CERT_ALTNAME_INVALID", 0, "the certificate isn't for %s", m->host);
        else if (f & MBEDTLS_X509_BADCERT_NOT_TRUSTED) post_error(m, "SELF_SIGNED_CERT_IN_CHAIN", 0, "self-signed certificate in certificate chain");
        else if (f) post_error(m, "UNABLE_TO_VERIFY_LEAF_SIGNATURE", 0, "unable to verify the first certificate");
        else post_error(m, "EPROTO", 0, "TLS handshake with %s failed: wrong version number (ssl -0x%04x)", m->host, -er->esp_tls_stack_err);
        return;
    }
    default:
        break;
    }
    // lwIP reports a refused connection as reset: while connecting, that's what it is.
    bool connecting = er->esp_tls_last_esp_err == ESP_ERR_ESP_TLS_FAILED_CONNECT_TO_HOST;
    switch (er->esp_transport_sock_errno) {
    case ECONNREFUSED:
        post_error(m, "ECONNREFUSED", 0, "connect ECONNREFUSED %s", m->host);
        return;
    case EHOSTUNREACH:
        post_error(m, "EHOSTUNREACH", 0, "connect EHOSTUNREACH %s", m->host);
        return;
    case ENETUNREACH:
        post_error(m, "ENETUNREACH", 0, "connect ENETUNREACH %s", m->host);
        return;
    case EAGAIN:
    case ETIMEDOUT:
        post_error(m, "ETIMEDOUT", 0, "ETIMEDOUT %s", m->host);
        return;
    case EPIPE:
        post_error(m, "EPIPE", 0, "write EPIPE");
        return;
    case ECONNRESET:
    case ECONNABORTED:
        if (connecting) post_error(m, "ECONNREFUSED", 0, "connect ECONNREFUSED %s", m->host);
        else post_error(m, "ECONNRESET", 0, "read ECONNRESET");
        return;
    default:
        break;
    }
    if (connecting) post_error(m, "ECONNREFUSED", 0, "connect ECONNREFUSED %s", m->host);
    else if (er->esp_tls_last_esp_err) post_error(m, "ECONNRESET", 0, "the connection to %s failed (%s)", m->host, esp_err_to_name(er->esp_tls_last_esp_err));
    else post_error(m, "ECONNRESET", 0, "connack timeout or connection closed by %s", m->host);
}

static void refused(mq_t *m, esp_mqtt_connect_return_code_t rc)
{
    static const char *WHY[] = {"", "Connection refused: Unacceptable protocol version", "Connection refused: Identifier rejected",
                                "Connection refused: Server unavailable", "Connection refused: Bad username or password",
                                "Connection refused: Not authorized"};
    int n = rc >= 1 && rc <= 5 ? rc : 3;
    post_error(m, "", n, "%s", WHY[n]);
}

static void on_data(mq_t *m, const esp_mqtt_event_t *ev)
{
    if (ev->current_data_offset == 0) {
        free(m->topic);
        heap_caps_free(m->data);
        m->topic = NULL;
        m->data = NULL;
        m->total = ev->total_data_len;
        m->got = 0;
        m->retain = ev->retain;
        if (m->total > MAX_MESSAGE) {
            ESP_LOGW(TAG, "an MQTT message of %u bytes is too big: skipped", (unsigned)m->total);
            m->total = 0;
            return;
        }
        m->topic = strndup(ev->topic, ev->topic_len);
        m->data = heap_caps_malloc(m->total ? m->total : 1, PSRAM);
        if (!m->topic || !m->data) {
            m->total = 0;
            return;
        }
    }
    if (!m->data || ev->current_data_offset + ev->data_len > (int)m->total) return;
    memcpy(m->data + ev->current_data_offset, ev->data, ev->data_len);
    m->got += ev->data_len;
    if (m->got < m->total) return;
    mq_event_t *e = new_event(m, EV_MESSAGE);
    if (e) {
        e->topic = m->topic;
        e->data = m->data;
        e->len = m->total;
        e->retain = m->retain;
        m->topic = NULL;
        m->data = NULL;
        post(e);
    }
}

static void on_event(void *arg, esp_event_base_t base, int32_t id, void *data)
{
    mq_t *m = arg;
    esp_mqtt_event_handle_t ev = data;
    mq_event_t *e;
    switch ((esp_mqtt_event_id_t)id) {
    case MQTT_EVENT_CONNECTED:
        if ((e = new_event(m, EV_CONNECT))) post(e);
        break;
    case MQTT_EVENT_DISCONNECTED:
        if ((e = new_event(m, EV_CLOSE))) post(e);
        break;
    case MQTT_EVENT_PUBLISHED:
    case MQTT_EVENT_SUBSCRIBED:
        if ((e = new_event(m, EV_ACK))) {
            e->msg_id = ev->msg_id;
            post(e);
        }
        break;
    case MQTT_EVENT_DATA:
        on_data(m, ev);
        break;
    case MQTT_EVENT_ERROR:
        if (!ev->error_handle) break;
        if (ev->error_handle->error_type == MQTT_ERROR_TYPE_CONNECTION_REFUSED) refused(m, ev->error_handle->connect_return_code);
        else if (ev->error_handle->error_type == MQTT_ERROR_TYPE_TCP_TRANSPORT) transport_error(m, ev->error_handle);
        break;
    default:
        break;
    }
}

// ---------------------------------------------------------------- ending, on a task of its own

static void close_task(void *arg)
{
    mq_t *m = arg;
    if (!m->force) {
        // Lets what's queued (an "offline", say) go first, as the mqtt package's end() does.
        for (int i = 0; i < 30 && esp_mqtt_client_get_outbox_size(m->c) > 0; i++) vTaskDelay(pdMS_TO_TICKS(50));
        esp_mqtt_client_disconnect(m->c);
    }
    esp_mqtt_client_stop(m->c);
    esp_mqtt_client_destroy(m->c);
    mq_event_t *e = new_event(m, EV_END);
    if (e) {
        // JavaScript's task lets go of the client (deliver): it may be looking it up this moment.
        e->client = m;
        while (!js_host_post(deliver, e)) vTaskDelay(pdMS_TO_TICKS(100));
    } else {
        client_free(m);
    }
    vTaskDelete(NULL);
}

// ---------------------------------------------------------------- JavaScript's side

static mq_t *client_of(JSContext *ctx, JSValueConst v)
{
    int32_t id = 0;
    JS_ToInt32(ctx, &id, v);
    for (int i = 0; i < MAX_CLIENTS; i++)
        if (s_clients[i] && s_clients[i]->id == id && !s_clients[i]->closing) return s_clients[i];
    return NULL;
}

static char *prop_str(JSContext *ctx, JSValueConst o, const char *name)
{
    JSValue v = JS_GetPropertyStr(ctx, o, name);
    char *out = NULL;
    if (JS_IsString(v)) {
        const char *s = JS_ToCString(ctx, v);
        if (s) out = strdup(s);
        JS_FreeCString(ctx, s);
    }
    JS_FreeValue(ctx, v);
    return out;
}

static int prop_int(JSContext *ctx, JSValueConst o, const char *name, int fallback)
{
    JSValue v = JS_GetPropertyStr(ctx, o, name);
    int32_t n = fallback;
    if (JS_IsNumber(v)) JS_ToInt32(ctx, &n, v);
    JS_FreeValue(ctx, v);
    return n;
}

static bool prop_bool(JSContext *ctx, JSValueConst o, const char *name)
{
    JSValue v = JS_GetPropertyStr(ctx, o, name);
    bool b = JS_ToBool(ctx, v);
    JS_FreeValue(ctx, v);
    return b;
}

/** A string's (UTF-8) or a typed array's / ArrayBuffer's bytes, copied (malloc'd). */
static uint8_t *bytes_of(JSContext *ctx, JSValueConst v, size_t *len)
{
    const uint8_t *p = NULL;
    const char *str = NULL;
    *len = 0;
    if (JS_IsString(v)) {
        str = JS_ToCStringLen(ctx, len, v);
        p = (const uint8_t *)str;
    } else if (JS_IsArrayBuffer(v)) {
        p = JS_GetArrayBuffer(ctx, len, v);
    } else {
        size_t offset, per, all;
        JSValue buf = JS_GetTypedArrayBuffer(ctx, v, &offset, len, &per);
        if (JS_IsException(buf)) {
            JS_FreeValue(ctx, JS_GetException(ctx));
            *len = 0;
        } else {
            const uint8_t *base = JS_GetArrayBuffer(ctx, &all, buf);
            JS_FreeValue(ctx, buf);
            p = base ? base + offset : NULL;
        }
    }
    // NUL-terminated as well: esp-mqtt takes strlen() of a payload given as 0 bytes long (an empty retained message).
    uint8_t *out = malloc(*len + 1);
    if (out && p) memcpy(out, p, *len);
    else if (out) *len = 0;
    if (out) out[*len] = 0;
    if (str) JS_FreeCString(ctx, str);
    return out;
}

static void host_of(const char *uri, char *host, size_t len)
{
    const char *p = strstr(uri, "://");
    p = p ? p + 3 : uri;
    const char *at = strchr(p, '@');
    const char *slash = strchr(p, '/');
    if (at && (!slash || at < slash)) p = at + 1;
    size_t n = strcspn(p, "/?#");
    snprintf(host, len, "%.*s", (int)n, p);
}

/** connect({ uri, clientId, username, password, keepalive, timeoutMs, clean, will: { topic, payload, qos, retain } }) */
static JSValue js_connect(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    JSValueConst o = argv[0];
    int slot = -1;
    for (int i = 0; i < MAX_CLIENTS && slot < 0; i++)
        if (!s_clients[i]) slot = i;
    if (slot < 0) return JS_ThrowInternalError(ctx, "too many MQTT connections");
    char *uri = prop_str(ctx, o, "uri"), *client_id = prop_str(ctx, o, "clientId"), *user = prop_str(ctx, o, "username"),
         *pass = prop_str(ctx, o, "password"), *will_topic = NULL;
    uint8_t *will_msg = NULL;
    size_t will_len = 0;
    JSValue will = JS_GetPropertyStr(ctx, o, "will");
    if (JS_IsObject(will)) {
        will_topic = prop_str(ctx, will, "topic");
        JSValue payload = JS_GetPropertyStr(ctx, will, "payload");
        will_msg = bytes_of(ctx, payload, &will_len);
        JS_FreeValue(ctx, payload);
    }
    mq_t *m = calloc(1, sizeof(*m));
    JSValue result = JS_UNDEFINED;
    if (!uri || !m) {
        result = JS_ThrowTypeError(ctx, "connect: uri");
        goto out;
    }
    m->id = s_next_id++;
    host_of(uri, m->host, sizeof(m->host));
    esp_mqtt_client_config_t cfg = {
        .broker.address.uri = uri,
        .broker.verification.crt_bundle_attach = esp_crt_bundle_attach,
        .credentials.client_id = client_id,
        .credentials.username = user,
        .credentials.authentication.password = pass,
        .session.keepalive = prop_int(ctx, o, "keepalive", 60),
        .session.disable_clean_session = !prop_bool(ctx, o, "clean"),
        .session.protocol_ver = MQTT_PROTOCOL_V_3_1_1,
        .network.timeout_ms = prop_int(ctx, o, "timeoutMs", 10000),
        .network.disable_auto_reconnect = true,
        .buffer.size = 4096,
        .buffer.out_size = 4096,
        .task.stack_size = 8192,
        .outbox.limit = 64 * 1024,
    };
    if (will_topic) {
        cfg.session.last_will.topic = will_topic;
        cfg.session.last_will.msg = (const char *)will_msg;
        cfg.session.last_will.msg_len = (int)will_len;
        cfg.session.last_will.qos = prop_int(ctx, will, "qos", 0);
        cfg.session.last_will.retain = prop_bool(ctx, will, "retain");
    }
    m->c = esp_mqtt_client_init(&cfg);
    if (!m->c) {
        result = JS_ThrowInternalError(ctx, "couldn't set up MQTT (is the address right?)");
        goto out;
    }
    esp_mqtt_client_register_event(m->c, ESP_EVENT_ANY_ID, on_event, m);
    if (esp_mqtt_client_start(m->c) != ESP_OK) {
        esp_mqtt_client_destroy(m->c);
        result = JS_ThrowInternalError(ctx, "couldn't start MQTT");
        goto out;
    }
    s_clients[slot] = m;
    result = JS_NewInt32(ctx, m->id);
    m = NULL;
out:
    free(m);
    JS_FreeValue(ctx, will);
    // esp-mqtt keeps its own copies.
    free(uri);
    free(client_id);
    free(user);
    free(pass);
    free(will_topic);
    free(will_msg);
    return result;
}

/** publish(id, topic, payload, qos, retain): the message's id (0 for QoS 0), or -1 when it couldn't be queued. */
static JSValue js_publish(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    mq_t *m = client_of(ctx, argv[0]);
    if (!m) return JS_NewInt32(ctx, -1);
    const char *topic = JS_ToCString(ctx, argv[1]);
    size_t len = 0;
    uint8_t *data = bytes_of(ctx, argv[2], &len);
    int32_t qos = 0;
    JS_ToInt32(ctx, &qos, argv[3]);
    int id = topic && data ? esp_mqtt_client_enqueue(m->c, topic, (const char *)data, (int)len, qos, JS_ToBool(ctx, argv[4]), true) : -1;
    JS_FreeCString(ctx, topic);
    free(data);
    return JS_NewInt32(ctx, id < 0 ? -1 : id);
}

/** subscribe(id, topics, qos): the subscription's message id, or -1. */
static JSValue js_subscribe(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    mq_t *m = client_of(ctx, argv[0]);
    if (!m) return JS_NewInt32(ctx, -1);
    int32_t qos = 0, n = 0;
    JS_ToInt32(ctx, &qos, argv[2]);
    JSValue lv = JS_GetPropertyStr(ctx, argv[1], "length");
    JS_ToInt32(ctx, &n, lv);
    JS_FreeValue(ctx, lv);
    if (n <= 0 || n > 16) return JS_NewInt32(ctx, -1);
    esp_mqtt_topic_t list[16];
    const char *names[16] = {0};
    for (int i = 0; i < n; i++) {
        JSValue t = JS_GetPropertyUint32(ctx, argv[1], i);
        names[i] = JS_ToCString(ctx, t);
        JS_FreeValue(ctx, t);
        list[i].filter = names[i] ? names[i] : "";
        list[i].qos = qos;
    }
    int id = esp_mqtt_client_subscribe_multiple(m->c, list, n);
    for (int i = 0; i < n; i++) JS_FreeCString(ctx, names[i]);
    return JS_NewInt32(ctx, id < 0 ? -1 : id);
}

/** end(id, force): closes it; an "end" event follows. */
static JSValue js_end(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    mq_t *m = client_of(ctx, argv[0]);
    if (!m) return JS_FALSE;
    m->closing = true;
    m->force = JS_ToBool(ctx, argv[1]);
    if (xTaskCreate(close_task, "mqtt-end", 4096, m, 4, NULL) != pdPASS) {
        m->closing = false;
        return JS_ThrowInternalError(ctx, "no memory to close MQTT");
    }
    return JS_TRUE;
}

static JSValue js_set_handler(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    JS_FreeValue(ctx, s_handler);
    s_handler = JS_DupValue(ctx, argv[0]);
    return JS_UNDEFINED;
}

static const JSCFunctionListEntry FUNCS[] = {
    JS_CFUNC_DEF("connect", 1, js_connect),
    JS_CFUNC_DEF("publish", 5, js_publish),
    JS_CFUNC_DEF("subscribe", 3, js_subscribe),
    JS_CFUNC_DEF("end", 2, js_end),
    JS_CFUNC_DEF("setHandler", 1, js_set_handler),
};

void js_mqtt_install(JSContext *ctx)
{
    esp_log_level_set("mqtt_client", ESP_LOG_WARN);
    JSValue global = JS_GetGlobalObject(ctx);
    JSValue o = JS_NewObject(ctx);
    JS_SetPropertyFunctionList(ctx, o, FUNCS, sizeof(FUNCS) / sizeof(FUNCS[0]));
    JS_SetPropertyStr(ctx, global, "__mqtt", o);
    JS_FreeValue(ctx, global);
}

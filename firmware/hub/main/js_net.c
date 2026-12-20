/*
 * TCP connections for the hub's JavaScript (`__net`), plain or TLS, and a plain one switched to TLS in place
 * (STARTTLS): the SMTP client in js/node/packages.ts sends email over them. Each connection has a task of its own that
 * connects, reads and writes; JavaScript gets what happens as (id, what, ...) through one handler: "connect", "secure"
 * (after startTls), "data" (bytes), "error" ({ code, message }, worded as Node's) and "close" (always last).
 */
#include <errno.h>
#include <fcntl.h>
#include <netdb.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include "esp_crt_bundle.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_random.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/task.h"
#include "js_host.h"
#include "js_net.h"
#include "lwip/sockets.h"
#include "mbedtls/net_sockets.h"
#include "mbedtls/ssl.h"
#include "mbedtls/x509.h"

static const char *TAG = "net-js";

#define MAX_CONNS 4
#define PSRAM (MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT)

typedef enum { CMD_WRITE, CMD_STARTTLS, CMD_CLOSE } cmd_type_t;
typedef enum { EV_CONNECT, EV_SECURE, EV_DATA, EV_ERROR, EV_CLOSE } ev_type_t;

typedef struct {
    cmd_type_t type;
    uint8_t *data;
    size_t len;
} cmd_t;

typedef struct {
    int id;
    ev_type_t type;
    uint8_t *data;
    size_t len;
    char code[40];
    char message[200];
    void *conn;  // EV_CLOSE: the connection, let go of on JavaScript's task
} net_event_t;

typedef struct {
    int id;
    int fd;
    char host[128];
    int port;
    int timeout_ms;
    bool want_tls;
    bool tls;
    bool failed;
    mbedtls_ssl_context ssl;
    mbedtls_ssl_config conf;
    QueueHandle_t q;
    net_event_t *closed;  // made with it, so the last event can't fail
} conn_t;

static conn_t *s_conns[MAX_CONNS];
static int s_next_id = 1;
static JSValue s_handler = JS_UNDEFINED;
static portMUX_TYPE s_lock = portMUX_INITIALIZER_UNLOCKED;

// ---------------------------------------------------------------- to JavaScript

static void ev_free(net_event_t *e)
{
    heap_caps_free(e->data);
    free(e);
}

/** On JavaScript's task (the only one that writes to a connection), once its task has finished with it. */
static void conn_free(conn_t *c)
{
    taskENTER_CRITICAL(&s_lock);
    for (int i = 0; i < MAX_CONNS; i++)
        if (s_conns[i] == c) s_conns[i] = NULL;
    taskEXIT_CRITICAL(&s_lock);
    cmd_t cmd;
    while (xQueueReceive(c->q, &cmd, 0) == pdTRUE) heap_caps_free(cmd.data);
    vQueueDelete(c->q);
    free(c);
}

static void deliver(JSContext *ctx, void *arg)
{
    net_event_t *e = arg;
    if (e->type == EV_CLOSE && e->conn) conn_free(e->conn);
    if (JS_IsFunction(ctx, s_handler)) {
        static const char *NAMES[] = {"connect", "secure", "data", "error", "close"};
        JSValue args[3];
        int n = 2;
        args[0] = JS_NewInt32(ctx, e->id);
        args[1] = JS_NewString(ctx, NAMES[e->type]);
        if (e->type == EV_DATA) {
            args[n++] = JS_NewUint8ArrayCopy(ctx, e->data, e->len);
        } else if (e->type == EV_ERROR) {
            JSValue err = JS_NewObject(ctx);
            JS_SetPropertyStr(ctx, err, "code", JS_NewString(ctx, e->code));
            JS_SetPropertyStr(ctx, err, "message", JS_NewString(ctx, e->message));
            args[n++] = err;
        }
        JSValue r = JS_Call(ctx, s_handler, JS_UNDEFINED, n, args);
        if (JS_IsException(r)) JS_FreeValue(ctx, JS_GetException(ctx));
        JS_FreeValue(ctx, r);
        for (int i = 0; i < n; i++) JS_FreeValue(ctx, args[i]);
    }
    ev_free(e);
}

static void post(conn_t *c, ev_type_t type, const uint8_t *data, size_t len)
{
    net_event_t *e = calloc(1, sizeof(*e));
    if (!e) return;
    e->id = c->id;
    e->type = type;
    if (data && len) {
        e->data = heap_caps_malloc(len, PSRAM);
        if (!e->data) {
            free(e);
            return;
        }
        memcpy(e->data, data, len);
        e->len = len;
    }
    for (int tries = 0; !js_host_post(deliver, e); tries++) {
        if (tries > 100) {
            ESP_LOGW(TAG, "the engine is too busy: a connection's event was dropped");
            ev_free(e);
            return;
        }
        vTaskDelay(pdMS_TO_TICKS(50));
    }
}

static void fail(conn_t *c, const char *code, const char *fmt, ...)
{
    if (c->failed) return;
    c->failed = true;
    net_event_t *e = calloc(1, sizeof(*e));
    if (!e) return;
    e->id = c->id;
    e->type = EV_ERROR;
    snprintf(e->code, sizeof(e->code), "%s", code);
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(e->message, sizeof(e->message), fmt, ap);
    va_end(ap);
    for (int tries = 0; !js_host_post(deliver, e); tries++) {
        if (tries > 100) {
            ev_free(e);
            return;
        }
        vTaskDelay(pdMS_TO_TICKS(50));
    }
}

// ---------------------------------------------------------------- the socket, on the connection's task

static bool wait_for(conn_t *c, bool write, int ms)
{
    fd_set set;
    FD_ZERO(&set);
    FD_SET(c->fd, &set);
    struct timeval tv = {.tv_sec = ms / 1000, .tv_usec = (ms % 1000) * 1000};
    return select(c->fd + 1, write ? NULL : &set, write ? &set : NULL, NULL, &tv) > 0;
}

static bool connect_plain(conn_t *c)
{
    struct addrinfo hints = {.ai_family = AF_INET, .ai_socktype = SOCK_STREAM}, *res = NULL;
    char port[8];
    snprintf(port, sizeof(port), "%d", c->port);
    if (getaddrinfo(c->host, port, &hints, &res) != 0 || !res) {
        fail(c, "ENOTFOUND", "getaddrinfo ENOTFOUND %s", c->host);
        return false;
    }
    c->fd = socket(res->ai_family, res->ai_socktype, res->ai_protocol);
    if (c->fd < 0) {
        freeaddrinfo(res);
        fail(c, "EMFILE", "no socket for %s", c->host);
        return false;
    }
    fcntl(c->fd, F_SETFL, fcntl(c->fd, F_GETFL, 0) | O_NONBLOCK);
    int rc = connect(c->fd, res->ai_addr, res->ai_addrlen);
    char addr[48] = "";
    inet_ntop(AF_INET, &((struct sockaddr_in *)res->ai_addr)->sin_addr, addr, sizeof(addr));
    freeaddrinfo(res);
    if (rc != 0 && errno != EINPROGRESS) {
        fail(c, "ECONNREFUSED", "connect ECONNREFUSED %s:%d", addr, c->port);
        return false;
    }
    if (rc != 0) {
        if (!wait_for(c, true, c->timeout_ms)) {
            fail(c, "ETIMEDOUT", "Connection timeout");
            return false;
        }
        int err = 0;
        socklen_t len = sizeof(err);
        getsockopt(c->fd, SOL_SOCKET, SO_ERROR, &err, &len);
        if (err == EHOSTUNREACH || err == ENETUNREACH) {
            fail(c, err == EHOSTUNREACH ? "EHOSTUNREACH" : "ENETUNREACH", "connect %s %s:%d", err == EHOSTUNREACH ? "EHOSTUNREACH" : "ENETUNREACH", addr, c->port);
            return false;
        }
        if (err) {
            // lwIP reports a refused connection as reset.
            fail(c, "ECONNREFUSED", "connect ECONNREFUSED %s:%d", addr, c->port);
            return false;
        }
    }
    return true;
}

static int bio_send(void *ctx, const unsigned char *buf, size_t len)
{
    conn_t *c = ctx;
    int n = send(c->fd, buf, len, 0);
    if (n < 0) return errno == EAGAIN || errno == EWOULDBLOCK ? MBEDTLS_ERR_SSL_WANT_WRITE : MBEDTLS_ERR_NET_SEND_FAILED;
    return n;
}

static int bio_recv(void *ctx, unsigned char *buf, size_t len)
{
    conn_t *c = ctx;
    int n = recv(c->fd, buf, len, 0);
    if (n < 0) return errno == EAGAIN || errno == EWOULDBLOCK ? MBEDTLS_ERR_SSL_WANT_READ : MBEDTLS_ERR_NET_RECV_FAILED;
    return n;
}

static int rng(void *p, unsigned char *out, size_t len)
{
    esp_fill_random(out, len);
    return 0;
}

/** TLS on the connected socket (at once, or after STARTTLS), checking the certificate against the bundle. */
static bool start_tls(conn_t *c)
{
    mbedtls_ssl_init(&c->ssl);
    mbedtls_ssl_config_init(&c->conf);
    c->tls = true;
    int rc = mbedtls_ssl_config_defaults(&c->conf, MBEDTLS_SSL_IS_CLIENT, MBEDTLS_SSL_TRANSPORT_STREAM, MBEDTLS_SSL_PRESET_DEFAULT);
    if (rc == 0) {
        mbedtls_ssl_conf_authmode(&c->conf, MBEDTLS_SSL_VERIFY_REQUIRED);
        mbedtls_ssl_conf_rng(&c->conf, rng, NULL);
        rc = esp_crt_bundle_attach(&c->conf) == ESP_OK ? 0 : -1;
    }
    if (rc == 0) rc = mbedtls_ssl_setup(&c->ssl, &c->conf);
    if (rc == 0) rc = mbedtls_ssl_set_hostname(&c->ssl, c->host);
    if (rc != 0) {
        fail(c, "EPROTO", "TLS couldn't start (-0x%04x)", -rc);
        return false;
    }
    mbedtls_ssl_set_bio(&c->ssl, c, bio_send, bio_recv, NULL);
    int64_t until = esp_timer_get_time() + (int64_t)c->timeout_ms * 1000;
    while ((rc = mbedtls_ssl_handshake(&c->ssl)) != 0) {
        if (rc != MBEDTLS_ERR_SSL_WANT_READ && rc != MBEDTLS_ERR_SSL_WANT_WRITE) break;
        int left = (int)((until - esp_timer_get_time()) / 1000);
        if (left <= 0 || !wait_for(c, rc == MBEDTLS_ERR_SSL_WANT_WRITE, left)) {
            fail(c, "ETIMEDOUT", "Connection timeout (TLS)");
            return false;
        }
    }
    if (rc == 0) return true;
    uint32_t flags = mbedtls_ssl_get_verify_result(&c->ssl);
    if (rc == MBEDTLS_ERR_X509_CERT_VERIFY_FAILED && flags) {
        // A self-signed certificate is usually for some other name too: that's the thing to say.
        if (flags & MBEDTLS_X509_BADCERT_EXPIRED) fail(c, "CERT_HAS_EXPIRED", "certificate has expired");
        else if (flags & MBEDTLS_X509_BADCERT_FUTURE) fail(c, "CERT_NOT_YET_VALID", "certificate is not yet valid (is the hub's clock set?)");
        else if (flags & MBEDTLS_X509_BADCERT_NOT_TRUSTED) fail(c, "DEPTH_ZERO_SELF_SIGNED_CERT", "self-signed certificate");
        else if (flags & MBEDTLS_X509_BADCERT_CN_MISMATCH) fail(c, "ERR_TLS_CERT_ALTNAME_INVALID", "Hostname/IP does not match certificate's altnames: %s", c->host);
        else fail(c, "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "unable to verify the first certificate");
    } else {
        fail(c, "EPROTO", "TLS didn't work with %s: wrong version number? (-0x%04x)", c->host, -rc);
    }
    return false;
}

static bool write_all(conn_t *c, const uint8_t *data, size_t len)
{
    size_t done = 0;
    int64_t until = esp_timer_get_time() + (int64_t)c->timeout_ms * 1000;
    while (done < len) {
        int n = c->tls ? mbedtls_ssl_write(&c->ssl, data + done, len - done) : send(c->fd, data + done, len - done, 0);
        if (n > 0) {
            done += n;
            continue;
        }
        bool again = c->tls ? (n == MBEDTLS_ERR_SSL_WANT_WRITE || n == MBEDTLS_ERR_SSL_WANT_READ) : (errno == EAGAIN || errno == EWOULDBLOCK);
        int left = (int)((until - esp_timer_get_time()) / 1000);
        if (!again || left <= 0 || !wait_for(c, true, left)) {
            fail(c, again ? "ETIMEDOUT" : "EPIPE", again ? "Timeout writing" : "write EPIPE");
            return false;
        }
    }
    return true;
}

/** Reads what's there; false when the connection ended. */
static bool read_some(conn_t *c)
{
    uint8_t buf[1024];
    for (;;) {
        int n = c->tls ? mbedtls_ssl_read(&c->ssl, buf, sizeof(buf)) : recv(c->fd, buf, sizeof(buf), 0);
        if (n > 0) {
            post(c, EV_DATA, buf, n);
            if (!c->tls || mbedtls_ssl_get_bytes_avail(&c->ssl) == 0) return true;
            continue;
        }
        if (n == 0 || (c->tls && n == MBEDTLS_ERR_SSL_PEER_CLOSE_NOTIFY)) return false;
        bool again = c->tls ? (n == MBEDTLS_ERR_SSL_WANT_READ || n == MBEDTLS_ERR_SSL_WANT_WRITE) : (errno == EAGAIN || errno == EWOULDBLOCK);
        if (again) return true;
        fail(c, "ECONNRESET", "read ECONNRESET");
        return false;
    }
}

static void conn_task(void *arg)
{
    conn_t *c = arg;
    bool ok = connect_plain(c) && (!c->want_tls || start_tls(c));
    if (ok) post(c, EV_CONNECT, NULL, 0);
    while (ok) {
        cmd_t cmd;
        if (xQueueReceive(c->q, &cmd, 0) == pdTRUE) {
            if (cmd.type == CMD_WRITE) {
                ok = write_all(c, cmd.data, cmd.len);
                heap_caps_free(cmd.data);
            } else if (cmd.type == CMD_STARTTLS) {
                ok = !c->tls && start_tls(c);
                if (ok) post(c, EV_SECURE, NULL, 0);
            } else {
                break;
            }
            continue;
        }
        bool pending = c->tls && mbedtls_ssl_get_bytes_avail(&c->ssl) > 0;
        if (pending || wait_for(c, false, 20)) ok = read_some(c);
    }
    // What's still queued (writes after a close) is dropped.
    cmd_t cmd;
    while (xQueueReceive(c->q, &cmd, 0) == pdTRUE) heap_caps_free(cmd.data);
    if (c->tls) {
        mbedtls_ssl_close_notify(&c->ssl);
        mbedtls_ssl_free(&c->ssl);
        mbedtls_ssl_config_free(&c->conf);
    }
    if (c->fd >= 0) close(c->fd);
    // JavaScript's task lets go of the connection (deliver): it may be writing to it this moment.
    while (!js_host_post(deliver, c->closed)) vTaskDelay(pdMS_TO_TICKS(50));
    vTaskDelete(NULL);
}

// ---------------------------------------------------------------- JavaScript's side

static conn_t *conn_of(JSContext *ctx, JSValueConst v)
{
    int32_t id = 0;
    JS_ToInt32(ctx, &id, v);
    conn_t *found = NULL;
    taskENTER_CRITICAL(&s_lock);
    for (int i = 0; i < MAX_CONNS; i++)
        if (s_conns[i] && s_conns[i]->id == id) found = s_conns[i];
    taskEXIT_CRITICAL(&s_lock);
    return found;
}

static bool send_cmd(conn_t *c, cmd_t *cmd) { return xQueueSend(c->q, cmd, pdMS_TO_TICKS(1000)) == pdTRUE; }

/** open(host, port, tls, timeoutMs): the connection's id; events follow. */
static JSValue js_open(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    const char *host = JS_ToCString(ctx, argv[0]);
    if (!host) return JS_EXCEPTION;
    int32_t port = 0, timeout = 30000;
    JS_ToInt32(ctx, &port, argv[1]);
    if (argc > 3) JS_ToInt32(ctx, &timeout, argv[3]);
    conn_t *c = calloc(1, sizeof(*c));
    int slot = -1;
    taskENTER_CRITICAL(&s_lock);
    for (int i = 0; i < MAX_CONNS && slot < 0; i++)
        if (!s_conns[i]) slot = i;
    if (slot >= 0 && c) s_conns[slot] = c;
    taskEXIT_CRITICAL(&s_lock);
    if (!c || slot < 0) {
        free(c);
        JS_FreeCString(ctx, host);
        return JS_ThrowInternalError(ctx, "too many connections");
    }
    c->id = s_next_id++;
    c->fd = -1;
    snprintf(c->host, sizeof(c->host), "%s", host);
    JS_FreeCString(ctx, host);
    c->port = port;
    c->timeout_ms = timeout > 0 ? timeout : 30000;
    c->want_tls = JS_ToBool(ctx, argv[2]);
    c->q = xQueueCreate(16, sizeof(cmd_t));
    c->closed = calloc(1, sizeof(net_event_t));
    if (c->closed) {
        c->closed->id = c->id;
        c->closed->type = EV_CLOSE;
        c->closed->conn = c;
    }
    if (!c->q || !c->closed || xTaskCreate(conn_task, "js-conn", 8192, c, 4, NULL) != pdPASS) {
        if (c->q) vQueueDelete(c->q);
        free(c->closed);
        taskENTER_CRITICAL(&s_lock);
        s_conns[slot] = NULL;
        taskEXIT_CRITICAL(&s_lock);
        free(c);
        return JS_ThrowInternalError(ctx, "no memory for a connection");
    }
    return JS_NewInt32(ctx, c->id);
}

/** write(id, bytes or string): false if the connection's gone. */
static JSValue js_write(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    conn_t *c = conn_of(ctx, argv[0]);
    if (!c) return JS_FALSE;
    size_t len = 0;
    const uint8_t *p = NULL;
    const char *str = NULL;
    if (JS_IsString(argv[1])) {
        str = JS_ToCStringLen(ctx, &len, argv[1]);
        p = (const uint8_t *)str;
    } else {
        size_t off, per, all;
        JSValue buf = JS_GetTypedArrayBuffer(ctx, argv[1], &off, &len, &per);
        if (JS_IsException(buf)) return JS_EXCEPTION;
        const uint8_t *base = JS_GetArrayBuffer(ctx, &all, buf);
        JS_FreeValue(ctx, buf);
        p = base ? base + off : NULL;
    }
    cmd_t cmd = {.type = CMD_WRITE, .len = len, .data = heap_caps_malloc(len ? len : 1, PSRAM)};
    if (cmd.data && p) memcpy(cmd.data, p, len);
    if (str) JS_FreeCString(ctx, str);
    if (!cmd.data || !send_cmd(c, &cmd)) {
        heap_caps_free(cmd.data);
        return JS_FALSE;
    }
    return JS_TRUE;
}

static JSValue js_start_tls(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    conn_t *c = conn_of(ctx, argv[0]);
    cmd_t cmd = {.type = CMD_STARTTLS};
    return JS_NewBool(ctx, c && send_cmd(c, &cmd));
}

static JSValue js_close(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    conn_t *c = conn_of(ctx, argv[0]);
    cmd_t cmd = {.type = CMD_CLOSE};
    return JS_NewBool(ctx, c && send_cmd(c, &cmd));
}

static JSValue js_set_handler(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    JS_FreeValue(ctx, s_handler);
    s_handler = JS_DupValue(ctx, argv[0]);
    return JS_UNDEFINED;
}

static const JSCFunctionListEntry FUNCS[] = {
    JS_CFUNC_DEF("open", 4, js_open),
    JS_CFUNC_DEF("write", 2, js_write),
    JS_CFUNC_DEF("startTls", 1, js_start_tls),
    JS_CFUNC_DEF("close", 1, js_close),
    JS_CFUNC_DEF("setHandler", 1, js_set_handler),
};

void js_net_install(JSContext *ctx)
{
    JSValue global = JS_GetGlobalObject(ctx);
    JSValue o = JS_NewObject(ctx);
    JS_SetPropertyFunctionList(ctx, o, FUNCS, sizeof(FUNCS) / sizeof(FUNCS[0]));
    JS_SetPropertyStr(ctx, global, "__net", o);
    JS_FreeValue(ctx, global);
}

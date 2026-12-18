// Requests the hub makes: see js_fetch.h.
#include <errno.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <unistd.h>
#include "esp_crt_bundle.h"
#include "esp_heap_caps.h"
#include "esp_http_client.h"
#include "esp_log.h"
#include "esp_tls.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "js_fetch.h"
#include "js_host.h"
#include "storage.h"

static const char *TAG = "fetch";

#define PSRAM (MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT)
#define TASK_STACK 8192
// With the network stack and the web server, off the JavaScript engine's core: a TLS handshake is a lot of maths.
#define TASK_PRIORITY 4
#define TASK_CORE 0
#define MAX_HEADERS 64
#define READ_CHUNK (16 * 1024)

static JSClassID s_class;

typedef enum { OP_OPEN, OP_WRITE, OP_RESPONSE, OP_READ, OP_CLOSE } op_t;

typedef struct {
    esp_http_client_handle_t c;
    QueueHandle_t q;
    int refs;               // the JavaScript object, and the task
    bool closed;            // JavaScript has asked for it to be closed (only touched on the engine's task)
    bool chunked;           // the request body goes in chunks (its length wasn't known)
    bool sent;              // the request body has all gone
    // The first failure: every operation after it fails the same way.
    char code[32];
    char message[160];
    char host[96];
    int port;
    // The response's headers, as esp_http_client hands them over.
    int n_headers;
    char *names[MAX_HEADERS];
    char *values[MAX_HEADERS];
} client_t;

typedef struct {
    op_t op;
    client_t *cl;
    // OP_OPEN
    char *url;
    char *method;
    int n_headers;
    char **headers;         // name, value, name, value...
    int64_t length;         // of the request body, or -1 for chunks
    int timeout_ms;
    // OP_WRITE
    uint8_t *data;
    size_t len;
    // OP_READ: up to `max` bytes, or (all) everything left, failing past `max`; or everything into `file`.
    size_t max;
    bool all;
    char *file;
    // The outcome.
    bool failed;
    char code[32];
    char message[160];
    int status;
    int64_t content_length;
    uint8_t *out;
    size_t out_len;
    bool has_funcs;
    JSValue funcs[2];
} job_t;

static portMUX_TYPE s_lock = portMUX_INITIALIZER_UNLOCKED;

static void *ps_malloc(size_t n) { return heap_caps_malloc(n ? n : 1, PSRAM); }

static char *ps_strdup(const char *s)
{
    size_t n = strlen(s) + 1;
    char *d = ps_malloc(n);
    if (d) memcpy(d, s, n);
    return d;
}

static void clear_headers(client_t *cl)
{
    for (int i = 0; i < cl->n_headers; i++) {
        heap_caps_free(cl->names[i]);
        heap_caps_free(cl->values[i]);
    }
    cl->n_headers = 0;
}

static void client_unref(client_t *cl)
{
    taskENTER_CRITICAL(&s_lock);
    int left = --cl->refs;
    taskEXIT_CRITICAL(&s_lock);
    if (left > 0) return;
    clear_headers(cl);
    vQueueDelete(cl->q);
    heap_caps_free(cl);
}

static void job_free(job_t *j)
{
    heap_caps_free(j->url);
    heap_caps_free(j->method);
    for (int i = 0; i < j->n_headers * 2; i++) heap_caps_free(j->headers[i]);
    heap_caps_free(j->headers);
    heap_caps_free(j->data);
    heap_caps_free(j->file);
    heap_caps_free(j->out);
    heap_caps_free(j);
}

static esp_err_t on_event(esp_http_client_event_t *evt)
{
    client_t *cl = evt->user_data;
    if (evt->event_id == HTTP_EVENT_ON_HEADER && cl->n_headers < MAX_HEADERS && evt->header_key && evt->header_value) {
        char *name = ps_strdup(evt->header_key);
        char *value = ps_strdup(evt->header_value);
        if (name && value) {
            cl->names[cl->n_headers] = name;
            cl->values[cl->n_headers] = value;
            cl->n_headers++;
        } else {
            heap_caps_free(name);
            heap_caps_free(value);
        }
    }
    return ESP_OK;
}

/** Notes the first failure, as Node words it ("getaddrinfo ENOTFOUND example.com", "connect ECONNREFUSED ..."). */
static void fail(client_t *cl, const char *code, const char *fmt, ...)
{
    if (cl->code[0]) return;
    snprintf(cl->code, sizeof(cl->code), "%s", code);
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(cl->message, sizeof(cl->message), fmt, ap);
    va_end(ap);
}

/** Why a connection or a read failed, from esp-tls and the socket. */
static void fail_network(client_t *cl, esp_err_t err, const char *doing)
{
    int tls_code = 0, tls_flags = 0;
    esp_err_t tls = cl->c ? esp_http_client_get_and_clear_last_tls_error(cl->c, &tls_code, &tls_flags) : ESP_OK;
    int e = cl->c ? esp_http_client_get_errno(cl->c) : 0;
    switch (tls) {
    case ESP_ERR_ESP_TLS_CANNOT_RESOLVE_HOSTNAME:
        fail(cl, "ENOTFOUND", "getaddrinfo ENOTFOUND %s", cl->host);
        return;
    case ESP_ERR_ESP_TLS_CONNECTION_TIMEOUT:
        fail(cl, "ETIMEDOUT", "connect ETIMEDOUT %s:%d", cl->host, cl->port);
        return;
    case ESP_ERR_MBEDTLS_SSL_HANDSHAKE_FAILED:
        if (tls_flags) fail(cl, "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "%s's certificate couldn't be verified", cl->host);
        else fail(cl, "ECONNRESET", "the secure connection to %s failed (%d)", cl->host, tls_code);
        return;
    default:
        break;
    }
    switch (e) {
    case ECONNREFUSED:
        fail(cl, "ECONNREFUSED", "connect ECONNREFUSED %s:%d", cl->host, cl->port);
        return;
    case EHOSTUNREACH:
        fail(cl, "EHOSTUNREACH", "connect EHOSTUNREACH %s:%d", cl->host, cl->port);
        return;
    case ENETUNREACH:
        fail(cl, "ENETUNREACH", "connect ENETUNREACH %s:%d", cl->host, cl->port);
        return;
    case EAGAIN:
    case ETIMEDOUT:
        fail(cl, "ETIMEDOUT", "%s ETIMEDOUT %s:%d", doing, cl->host, cl->port);
        return;
    default:
        break;
    }
    if (tls == ESP_ERR_ESP_TLS_FAILED_CONNECT_TO_HOST || err == ESP_ERR_HTTP_CONNECT) {
        fail(cl, "ECONNREFUSED", "connect ECONNREFUSED %s:%d", cl->host, cl->port);
    } else {
        fail(cl, "ECONNRESET", "%s ECONNRESET %s:%d (%s)", doing, cl->host, cl->port, esp_err_to_name(err));
    }
}

static esp_http_client_method_t method_of(const char *m)
{
    static const struct {
        const char *name;
        esp_http_client_method_t method;
    } METHODS[] = {
        {"GET", HTTP_METHOD_GET},       {"POST", HTTP_METHOD_POST},       {"PUT", HTTP_METHOD_PUT},
        {"PATCH", HTTP_METHOD_PATCH},   {"DELETE", HTTP_METHOD_DELETE},   {"HEAD", HTTP_METHOD_HEAD},
        {"OPTIONS", HTTP_METHOD_OPTIONS},
    };
    for (size_t i = 0; i < sizeof(METHODS) / sizeof(METHODS[0]); i++) {
        if (!strcasecmp(m, METHODS[i].name)) return METHODS[i].method;
    }
    return HTTP_METHOD_MAX;
}

static void do_open(job_t *j)
{
    client_t *cl = j->cl;
    esp_http_client_method_t method = method_of(j->method);
    if (method == HTTP_METHOD_MAX) {
        fail(cl, "ERR_INVALID_HTTP_TOKEN", "the %s method isn't available", j->method);
        return;
    }
    esp_http_client_config_t cfg = {
        .url = j->url,
        .method = method,
        .timeout_ms = j->timeout_ms > 0 ? j->timeout_ms : 30000,
        .disable_auto_redirect = true,
        .event_handler = on_event,
        .user_data = cl,
        .buffer_size = 4096,
        .buffer_size_tx = 4096,
        .crt_bundle_attach = esp_crt_bundle_attach,
        .user_agent = "RaptHooker",
        .keep_alive_enable = false,
    };
    cl->c = esp_http_client_init(&cfg);
    if (!cl->c) {
        fail(cl, "ERR_INVALID_URL", "Invalid URL");
        return;
    }
    for (int i = 0; i < j->n_headers; i++) esp_http_client_set_header(cl->c, j->headers[2 * i], j->headers[2 * i + 1]);
    cl->chunked = j->length < 0;
    esp_err_t err = esp_http_client_open(cl->c, cl->chunked ? -1 : (int)j->length);
    if (err != ESP_OK) fail_network(cl, err, "connect");
    else if (j->length == 0) cl->sent = true;
}

static bool write_all(client_t *cl, const uint8_t *data, size_t len)
{
    while (len) {
        int n = esp_http_client_write(cl->c, (const char *)data, len);
        if (n <= 0) {
            fail_network(cl, ESP_FAIL, "write");
            return false;
        }
        data += n;
        len -= n;
    }
    return true;
}

static void do_write(job_t *j)
{
    client_t *cl = j->cl;
    if (!j->len) return;
    if (cl->chunked) {
        char size[16];
        int n = snprintf(size, sizeof(size), "%x\r\n", (unsigned)j->len);
        if (!write_all(cl, (const uint8_t *)size, n) || !write_all(cl, j->data, j->len)) return;
        write_all(cl, (const uint8_t *)"\r\n", 2);
    } else {
        write_all(cl, j->data, j->len);
    }
}

static void do_response(job_t *j)
{
    client_t *cl = j->cl;
    if (cl->chunked && !cl->sent && !write_all(cl, (const uint8_t *)"0\r\n\r\n", 5)) return;
    cl->sent = true;
    int64_t len = esp_http_client_fetch_headers(cl->c);
    if (len < 0) {
        fail_network(cl, (esp_err_t)-len, "read");
        return;
    }
    j->status = esp_http_client_get_status_code(cl->c);
    j->content_length = esp_http_client_is_chunked_response(cl->c) ? -1 : len;
}

static void do_read(job_t *j)
{
    client_t *cl = j->cl;
    FILE *f = NULL;
    if (j->file) {
        storage_clear(j->file);
        f = fopen(j->file, "wb");
        if (!f) {
            snprintf(j->code, sizeof(j->code), "ENOENT");
            snprintf(j->message, sizeof(j->message), "Couldn't save it to %s: %s", j->file, strerror(errno));
            j->failed = true;
            return;
        }
    }
    size_t cap = j->all || f ? READ_CHUNK : j->max;
    uint8_t *buf = ps_malloc(cap);
    if (!buf) {
        if (f) fclose(f);
        snprintf(j->code, sizeof(j->code), "ENOMEM");
        snprintf(j->message, sizeof(j->message), "Not enough memory for the response");
        j->failed = true;
        return;
    }
    size_t got = 0;
    for (;;) {
        if (!f && got == cap) {
            if (!j->all) break;
            if (cap >= j->max) {
                snprintf(j->code, sizeof(j->code), "ERR_RESPONSE_TOO_LARGE");
                snprintf(j->message, sizeof(j->message), "The response is larger than %u bytes", (unsigned)j->max);
                j->failed = true;
                break;
            }
            size_t bigger = cap * 2 > j->max ? j->max : cap * 2;
            uint8_t *grown = heap_caps_realloc(buf, bigger, PSRAM);
            if (!grown) {
                snprintf(j->code, sizeof(j->code), "ENOMEM");
                snprintf(j->message, sizeof(j->message), "Not enough memory for the response");
                j->failed = true;
                break;
            }
            buf = grown;
            cap = bigger;
        }
        size_t want = f ? READ_CHUNK : cap - got;
        int n = esp_http_client_read(cl->c, (char *)(f ? buf : buf + got), want);
        if (n < 0) {
            fail_network(cl, ESP_FAIL, "read");
            break;
        }
        if (n == 0) break;
        if (f) {
            if (fwrite(buf, 1, n, f) != (size_t)n) {
                snprintf(j->code, sizeof(j->code), "ENOSPC");
                snprintf(j->message, sizeof(j->message), "Couldn't save it to %s", j->file);
                j->failed = true;
                break;
            }
            got += n;
        } else {
            got += n;
            if (!j->all) break;
        }
    }
    if (f) {
        bool ok = fflush(f) == 0 && fsync(fileno(f)) == 0;
        fclose(f);
        heap_caps_free(buf);
        if (!ok && !j->failed) {
            snprintf(j->code, sizeof(j->code), "EIO");
            snprintf(j->message, sizeof(j->message), "Couldn't save it to %s", j->file);
            j->failed = true;
        }
        j->out_len = got;
        return;
    }
    j->out = buf;
    j->out_len = got;
}

static void finish(JSContext *ctx, void *arg);

static void client_task(void *arg)
{
    client_t *cl = arg;
    for (;;) {
        job_t *j;
        if (xQueueReceive(cl->q, &j, portMAX_DELAY) != pdTRUE) continue;
        bool closing = j->op == OP_CLOSE;
        if (closing) {
            if (cl->c) {
                esp_http_client_close(cl->c);
                esp_http_client_cleanup(cl->c);
                cl->c = NULL;
            }
        } else if (!cl->code[0]) {
            switch (j->op) {
            case OP_OPEN: do_open(j); break;
            case OP_WRITE: do_write(j); break;
            case OP_RESPONSE: do_response(j); break;
            case OP_READ: do_read(j); break;
            default: break;
            }
        }
        if (!closing && cl->code[0] && !j->failed) {
            j->failed = true;
            memcpy(j->code, cl->code, sizeof(j->code));
            memcpy(j->message, cl->message, sizeof(j->message));
        }
        heap_caps_free(j->data);
        j->data = NULL;
        // Its promise is settled whatever: the engine's queue being full a moment mustn't leave it waiting for ever.
        bool posted = false;
        for (int i = 0; j->has_funcs && i < 600 && !(posted = js_host_post(finish, j)); i++) vTaskDelay(pdMS_TO_TICKS(50));
        if (!posted) {
            // Nothing waits for it.
            client_unref(j->cl);
            job_free(j);
        }
        if (closing) {
            client_unref(cl);
            vTaskDelete(NULL);
        }
    }
}

static JSValue headers_array(JSContext *ctx, client_t *cl)
{
    JSValue list = JS_NewArray(ctx);
    for (int i = 0; i < cl->n_headers; i++) {
        JSValue pair = JS_NewArray(ctx);
        JS_SetPropertyUint32(ctx, pair, 0, JS_NewString(ctx, cl->names[i]));
        JS_SetPropertyUint32(ctx, pair, 1, JS_NewString(ctx, cl->values[i]));
        JS_SetPropertyUint32(ctx, list, i, pair);
    }
    return list;
}

/** Back on the engine's task: settles the operation's promise. */
static void finish(JSContext *ctx, void *arg)
{
    job_t *j = arg;
    JSValue result;
    if (j->failed) {
        result = JS_NewError(ctx);
        JS_SetPropertyStr(ctx, result, "message", JS_NewString(ctx, j->message));
        JS_SetPropertyStr(ctx, result, "code", JS_NewString(ctx, j->code));
    } else if (j->op == OP_RESPONSE) {
        result = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, result, "status", JS_NewInt32(ctx, j->status));
        JS_SetPropertyStr(ctx, result, "length", JS_NewInt64(ctx, j->content_length));
        JS_SetPropertyStr(ctx, result, "headers", headers_array(ctx, j->cl));
    } else if (j->op == OP_READ) {
        result = j->file ? JS_NewInt64(ctx, j->out_len) : JS_NewUint8ArrayCopy(ctx, j->out ? j->out : (const uint8_t *)"", j->out_len);
    } else {
        result = JS_UNDEFINED;
    }
    JSValue r = JS_Call(ctx, j->funcs[j->failed ? 1 : 0], JS_UNDEFINED, 1, &result);
    JS_FreeValue(ctx, r);
    JS_FreeValue(ctx, result);
    JS_FreeValue(ctx, j->funcs[0]);
    JS_FreeValue(ctx, j->funcs[1]);
    client_unref(j->cl);
    job_free(j);
}

// ---------------------------------------------------------------- JavaScript's side

static client_t *client_of(JSContext *ctx, JSValueConst v)
{
    client_t *cl = JS_GetOpaque(v, s_class);
    if (!cl) JS_ThrowTypeError(ctx, "not a request");
    else if (cl->closed) {
        JS_ThrowTypeError(ctx, "the request has been closed");
        return NULL;
    }
    return cl;
}

static job_t *new_job(client_t *cl, op_t op)
{
    job_t *j = heap_caps_calloc(1, sizeof(job_t), PSRAM);
    if (!j) return NULL;
    j->op = op;
    j->cl = cl;
    j->funcs[0] = j->funcs[1] = JS_UNDEFINED;
    return j;
}

/** Queues the job on the request's task; a promise for its outcome when `promise`. */
static JSValue queue(JSContext *ctx, job_t *j, bool promise)
{
    JSValue p = JS_UNDEFINED;
    if (promise) {
        p = JS_NewPromiseCapability(ctx, j->funcs);
        if (JS_IsException(p)) {
            job_free(j);
            return p;
        }
        j->has_funcs = true;
    }
    taskENTER_CRITICAL(&s_lock);
    j->cl->refs++;
    taskEXIT_CRITICAL(&s_lock);
    if (xQueueSend(j->cl->q, &j, pdMS_TO_TICKS(1000)) != pdTRUE) {
        client_unref(j->cl);
        if (promise) {
            JS_FreeValue(ctx, j->funcs[0]);
            JS_FreeValue(ctx, j->funcs[1]);
            JS_FreeValue(ctx, p);
        }
        job_free(j);
        return JS_ThrowInternalError(ctx, "the request is too busy");
    }
    return p;
}

static void client_finalizer(JSRuntime *rt, JSValueConst v)
{
    client_t *cl = JS_GetOpaque(v, s_class);
    if (!cl) return;
    if (!cl->closed) {
        cl->closed = true;
        job_t *j = new_job(cl, OP_CLOSE);
        if (j) {
            taskENTER_CRITICAL(&s_lock);
            cl->refs++;
            taskEXIT_CRITICAL(&s_lock);
            if (xQueueSend(cl->q, &j, portMAX_DELAY) != pdTRUE) {
                client_unref(cl);
                job_free(j);
            }
        }
    }
    client_unref(cl);
}

static const JSClassDef CLASS = {.class_name = "HttpClientRequest", .finalizer = client_finalizer};

static char *prop_string(JSContext *ctx, JSValueConst o, const char *name)
{
    JSValue v = JS_GetPropertyStr(ctx, o, name);
    const char *s = JS_IsUndefined(v) ? NULL : JS_ToCString(ctx, v);
    char *out = s ? ps_strdup(s) : NULL;
    if (s) JS_FreeCString(ctx, s);
    JS_FreeValue(ctx, v);
    return out;
}

static int64_t prop_int(JSContext *ctx, JSValueConst o, const char *name, int64_t fallback)
{
    JSValue v = JS_GetPropertyStr(ctx, o, name);
    int64_t n = fallback;
    if (JS_IsNumber(v)) JS_ToInt64(ctx, &n, v);
    JS_FreeValue(ctx, v);
    return n;
}

/** The host and port in a URL, for error messages. */
static void host_of(const char *url, char *host, size_t len, int *port)
{
    const char *p = strstr(url, "://");
    bool https = !strncasecmp(url, "https", 5);
    p = p ? p + 3 : url;
    const char *at = strpbrk(p, "@/");
    if (at && *at == '@') p = at + 1;
    size_t n = strcspn(p, ":/?#");
    snprintf(host, len, "%.*s", (int)n, p);
    *port = p[n] == ':' ? atoi(p + n + 1) : https ? 443 : 80;
}

/** request({ method, url, headers: [[name, value]...], length, timeout }): starts connecting; the request's handle. */
static JSValue js_request(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    if (argc < 1 || !JS_IsObject(argv[0])) return JS_ThrowTypeError(ctx, "request(options)");
    JSValueConst o = argv[0];
    client_t *cl = heap_caps_calloc(1, sizeof(client_t), PSRAM);
    job_t *j = cl ? new_job(cl, OP_OPEN) : NULL;
    if (!j) {
        heap_caps_free(cl);
        return JS_ThrowOutOfMemory(ctx);
    }
    cl->q = xQueueCreate(8, sizeof(job_t *));
    j->url = prop_string(ctx, o, "url");
    j->method = prop_string(ctx, o, "method");
    j->length = prop_int(ctx, o, "length", -1);
    j->timeout_ms = (int)prop_int(ctx, o, "timeout", 30000);
    JSValue headers = JS_GetPropertyStr(ctx, o, "headers");
    int64_t n = 0;
    if (JS_IsArray(headers)) {
        JSValue len = JS_GetPropertyStr(ctx, headers, "length");
        JS_ToInt64(ctx, &n, len);
        JS_FreeValue(ctx, len);
    }
    if (n > MAX_HEADERS) n = MAX_HEADERS;
    j->headers = heap_caps_calloc(n * 2 + 1, sizeof(char *), PSRAM);
    for (int64_t i = 0; j->headers && i < n; i++) {
        JSValue pair = JS_GetPropertyUint32(ctx, headers, i);
        JSValue name = JS_GetPropertyUint32(ctx, pair, 0);
        JSValue value = JS_GetPropertyUint32(ctx, pair, 1);
        const char *a = JS_ToCString(ctx, name);
        const char *b = JS_ToCString(ctx, value);
        if (a && b) {
            j->headers[2 * j->n_headers] = ps_strdup(a);
            j->headers[2 * j->n_headers + 1] = ps_strdup(b);
            j->n_headers++;
        }
        if (a) JS_FreeCString(ctx, a);
        if (b) JS_FreeCString(ctx, b);
        JS_FreeValue(ctx, name);
        JS_FreeValue(ctx, value);
        JS_FreeValue(ctx, pair);
    }
    JS_FreeValue(ctx, headers);
    if (!cl->q || !j->url || !j->method || !j->headers) {
        if (cl->q) vQueueDelete(cl->q);
        job_free(j);
        heap_caps_free(cl);
        return JS_ThrowOutOfMemory(ctx);
    }
    host_of(j->url, cl->host, sizeof(cl->host), &cl->port);
    cl->refs = 3;  // the JavaScript object, the task and the first job
    // The first job, so the queue has room.
    xQueueSend(cl->q, &j, 0);
    if (xTaskCreatePinnedToCore(client_task, "fetch", TASK_STACK, cl, TASK_PRIORITY, NULL, TASK_CORE) != pdPASS) {
        vQueueDelete(cl->q);
        job_free(j);
        heap_caps_free(cl);
        return JS_ThrowInternalError(ctx, "no memory for another request");
    }
    JSValue obj = JS_NewObjectClass(ctx, s_class);
    JS_SetOpaque(obj, cl);
    return obj;
}

/** write(handle, bytes or text): sends part of the request's body. */
static JSValue js_write(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    client_t *cl = argc > 1 ? client_of(ctx, argv[0]) : NULL;
    if (!cl) return JS_EXCEPTION;
    job_t *j = new_job(cl, OP_WRITE);
    if (!j) return JS_ThrowOutOfMemory(ctx);
    if (JS_IsString(argv[1])) {
        size_t len;
        const char *s = JS_ToCStringLen(ctx, &len, argv[1]);
        if (s) {
            j->data = ps_malloc(len);
            if (j->data) memcpy(j->data, s, len);
            j->len = len;
            JS_FreeCString(ctx, s);
        }
    } else {
        size_t len;
        uint8_t *p = JS_GetUint8Array(ctx, &len, argv[1]);
        if (!p) {
            JS_FreeValue(ctx, JS_GetException(ctx));
            size_t off, elem;
            JSValue ab = JS_GetTypedArrayBuffer(ctx, argv[1], &off, &len, &elem);
            if (!JS_IsException(ab)) {
                size_t total;
                uint8_t *base = JS_GetArrayBuffer(ctx, &total, ab);
                p = base ? base + off : NULL;
                JS_FreeValue(ctx, ab);
            }
        }
        if (!p) {
            job_free(j);
            return JS_ThrowTypeError(ctx, "write(handle, bytes or text)");
        }
        j->data = ps_malloc(len);
        if (j->data) memcpy(j->data, p, len);
        j->len = len;
    }
    if (j->len && !j->data) {
        job_free(j);
        return JS_ThrowOutOfMemory(ctx);
    }
    return queue(ctx, j, true);
}

/** response(handle): ends the request's body; its status, length (-1 when not known) and headers. */
static JSValue js_response(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    client_t *cl = argc > 0 ? client_of(ctx, argv[0]) : NULL;
    if (!cl) return JS_EXCEPTION;
    job_t *j = new_job(cl, OP_RESPONSE);
    return j ? queue(ctx, j, true) : JS_ThrowOutOfMemory(ctx);
}

/**
 * read(handle, max, all, file?): up to `max` bytes of the response (none at its end); with `all`, the rest of it,
 * failing when that's over `max`; with `file`, the rest of it saved there (synced), and its size.
 */
static JSValue js_read(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    client_t *cl = argc > 1 ? client_of(ctx, argv[0]) : NULL;
    if (!cl) return JS_EXCEPTION;
    job_t *j = new_job(cl, OP_READ);
    if (!j) return JS_ThrowOutOfMemory(ctx);
    double max = 0;
    JS_ToFloat64(ctx, &max, argv[1]);
    j->max = max < 1 ? 1 : max > 64 * 1024 * 1024 ? 64 * 1024 * 1024 : (size_t)max;
    j->all = argc > 2 && JS_ToBool(ctx, argv[2]);
    if (argc > 3 && JS_IsString(argv[3])) {
        const char *f = JS_ToCString(ctx, argv[3]);
        j->file = f ? ps_strdup(f) : NULL;
        if (f) JS_FreeCString(ctx, f);
    }
    return queue(ctx, j, true);
}

/** close(handle): ends the request, whatever it's doing. */
static JSValue js_close(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    client_t *cl = argc > 0 ? JS_GetOpaque(argv[0], s_class) : NULL;
    if (!cl || cl->closed) return JS_UNDEFINED;
    cl->closed = true;
    job_t *j = new_job(cl, OP_CLOSE);
    if (!j) return JS_ThrowOutOfMemory(ctx);
    taskENTER_CRITICAL(&s_lock);
    cl->refs++;
    taskEXIT_CRITICAL(&s_lock);
    if (xQueueSend(cl->q, &j, portMAX_DELAY) != pdTRUE) {
        client_unref(cl);
        job_free(j);
    }
    return JS_UNDEFINED;
}

static const JSCFunctionListEntry FUNCS[] = {
    JS_CFUNC_DEF("request", 1, js_request),
    JS_CFUNC_DEF("write", 2, js_write),
    JS_CFUNC_DEF("response", 1, js_response),
    JS_CFUNC_DEF("read", 4, js_read),
    JS_CFUNC_DEF("close", 1, js_close),
};

void js_fetch_install(JSContext *ctx)
{
    JS_NewClassID(JS_GetRuntime(ctx), &s_class);
    JS_NewClass(JS_GetRuntime(ctx), s_class, &CLASS);
    JSValue global = JS_GetGlobalObject(ctx);
    JSValue o = JS_NewObject(ctx);
    JS_SetPropertyFunctionList(ctx, o, FUNCS, sizeof(FUNCS) / sizeof(FUNCS[0]));
    JS_SetPropertyStr(ctx, global, "__fetch", o);
    JS_FreeValue(ctx, global);
    ESP_LOGD(TAG, "ready");
}

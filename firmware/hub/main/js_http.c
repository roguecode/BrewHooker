/*
 * The hub's web server: esp_http_server, with the request handling in JavaScript.
 *
 * - The web app (src/web/dist, packed into the image by js/pack-web.mjs) is served here, without JavaScript, as the
 *   Pi serves it: gzipped, the hashed assets cached for good, index.html for any other page.
 * - Requests under /api are handed to JavaScript (js/node/fastify.ts). It reads the body when it has decided it wants
 *   it, into memory or straight to a file for an upload, and sends the response whole or in chunks; the socket work
 *   is done by worker tasks, so a slow client never holds the hub up.
 * - /api/live is a WebSocket: JavaScript is told when one opens or closes, and sends text frames to it.
 */
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include "sdkconfig.h"
#include "esp_heap_caps.h"
#include "esp_http_server.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/idf_additions.h"
#include "freertos/queue.h"
#include "freertos/task.h"
#include "js_host.h"
#include "js_ble.h"
#include "js_http.h"
#include "hotspot.h"
#include "lwip/sockets.h"
#include "storage.h"

static const char *TAG = "http";

#define PSRAM (MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT)
#define IO_TASKS 2
#define IO_QUEUE_LEN 32
#define READ_CHUNK (16 * 1024)
// Transfers bigger than this pause Bluetooth listening while they go (js_ble_hold).
#define BIG_TRANSFER (64 * 1024)

extern const uint8_t web_bin_start[] asm("_binary_web_bin_start");
extern const uint8_t web_bin_end[] asm("_binary_web_bin_end");

static httpd_handle_t s_server;
static QueueHandle_t s_io;
static volatile bool s_listening;
static JSClassID s_req_class;
static JSValue s_on_request = JS_UNDEFINED;
static JSValue s_on_ws_open = JS_UNDEFINED;
static JSValue s_on_ws_close = JS_UNDEFINED;

static void *ps_malloc(size_t n) { return heap_caps_malloc(n ? n : 1, PSRAM); }

static char *ps_strdup(const char *s)
{
    size_t n = strlen(s) + 1;
    char *d = ps_malloc(n);
    if (d) memcpy(d, s, n);
    return d;
}

// ---------------------------------------------------------------- the web app, packed into the image

#define WEB_GZIP 1
#define WEB_IMMUTABLE 2
#define WEB_NO_CACHE 4

typedef struct {
    char *path;
    char *type;
    uint8_t flags;
    const uint8_t *data;
    uint32_t len;
} web_file_t;

static web_file_t *s_web;
static int s_web_count;
static const web_file_t *s_web_index;

static uint32_t rd32(const uint8_t *p) { return p[0] | (p[1] << 8) | (p[2] << 16) | ((uint32_t)p[3] << 24); }
static uint16_t rd16(const uint8_t *p) { return p[0] | (p[1] << 8); }

/** Reads the pack's index: "RHWEB001", a count, then path, type, flags, offset and length for each file. */
static void web_load(void)
{
    const uint8_t *p = web_bin_start, *end = web_bin_end;
    if (end - p < 12 || memcmp(p, "RHWEB001", 8)) {
        ESP_LOGW(TAG, "no web app in this image");
        return;
    }
    uint32_t count = rd32(p + 8);
    p += 12;
    s_web = heap_caps_calloc(count, sizeof(*s_web), PSRAM);
    if (!s_web) return;
    const uint8_t *entries = p;
    // The data follows the index: find where.
    for (uint32_t i = 0; i < count; i++) {
        uint16_t pl = rd16(p);
        p += 2 + pl;
        uint16_t tl = rd16(p);
        p += 2 + tl + 1 + 8;
    }
    const uint8_t *data = p;
    p = entries;
    for (uint32_t i = 0; i < count; i++) {
        web_file_t *f = &s_web[i];
        uint16_t pl = rd16(p);
        f->path = ps_malloc(pl + 1);
        memcpy(f->path, p + 2, pl);
        f->path[pl] = 0;
        p += 2 + pl;
        uint16_t tl = rd16(p);
        f->type = ps_malloc(tl + 1);
        memcpy(f->type, p + 2, tl);
        f->type[tl] = 0;
        p += 2 + tl;
        f->flags = *p++;
        uint32_t off = rd32(p), len = rd32(p + 4);
        p += 8;
        f->data = data + off;
        f->len = len;
        if (!strcmp(f->path, "/index.html")) s_web_index = f;
    }
    s_web_count = count;
    ESP_LOGI(TAG, "web app: %d files, %u KB", s_web_count, (unsigned)((web_bin_end - web_bin_start) / 1024));
}

static const web_file_t *web_find(const char *uri)
{
    char path[160];
    size_t n = strcspn(uri, "?#");
    if (n >= sizeof(path)) n = sizeof(path) - 1;
    memcpy(path, uri, n);
    path[n] = 0;
    if (!strcmp(path, "/")) return s_web_index;
    for (int i = 0; i < s_web_count; i++) {
        if (!strcmp(s_web[i].path, path)) return &s_web[i];
    }
    // Any other page is the app's: it routes itself (as on the Pi).
    return s_web_index;
}

// ---------------------------------------------------------------- requests and the jobs on them

typedef struct {
    httpd_req_t *req;       // the async copy; NULL once the response is complete
    int refs;               // the JavaScript object, and each job in flight
    bool started;           // a chunked response's headers have gone
    bool held;              // Bluetooth listening is paused for this response (js_ble_hold)
    bool body_done;         // its body has been read (or it had none): otherwise its connection closes after it
    bool cut;               // a chunked response cut short (js_abort): its connection closes without the last chunk
    size_t sent;            // bytes of a chunked response so far
    char status[40];
    char *type;
    int n_headers;
    char *names[16];
    char *values[16];
} http_req_t;

typedef enum { JOB_READ, JOB_RESPOND, JOB_CHUNK, JOB_END, JOB_ABANDON, JOB_STATIC, JOB_ABORT, JOB_BUSY } job_kind_t;

typedef struct {
    job_kind_t kind;
    http_req_t *r;
    httpd_req_t *static_req;
    size_t max;
    char *file;
    uint8_t *data;
    size_t len;
    // The outcome, for JavaScript.
    int error;              // 0, or an HTTP status for JavaScript to answer with (413), or -1 for a failure
    char message[80];
    uint8_t *out;
    size_t out_len;
    JSValue funcs[2];       // resolve, reject
} job_t;

static portMUX_TYPE s_ref_lock = portMUX_INITIALIZER_UNLOCKED;
// API requests handed to JavaScript and not answered yet: kept under the server's sockets, so it always has an idle one
// to close for a new connection.
#define MAX_IN_FLIGHT 16
static int s_in_flight;

static void req_ref(http_req_t *r)
{
    taskENTER_CRITICAL(&s_ref_lock);
    r->refs++;
    taskEXIT_CRITICAL(&s_ref_lock);
}

static void req_free_response(http_req_t *r)
{
    for (int i = 0; i < r->n_headers; i++) {
        heap_caps_free(r->names[i]);
        heap_caps_free(r->values[i]);
    }
    r->n_headers = 0;
    heap_caps_free(r->type);
    r->type = NULL;
}

static void req_unref(http_req_t *r)
{
    taskENTER_CRITICAL(&s_ref_lock);
    int left = --r->refs;
    taskEXIT_CRITICAL(&s_ref_lock);
    if (left > 0) return;
    req_free_response(r);
    heap_caps_free(r);
}

static void complete(http_req_t *r)
{
    if (r->held) {
        js_ble_hold(false);
        r->held = false;
    }
    if (!r->req) return;
    // Its body unread (refused, too big) or the response cut short: the connection isn't used again. What's left of
    // the body would otherwise be read as the next request (and one in it get past the checks on this one): the
    // socket's read side is shut, and what the server had read ahead of the body (it keeps a little) read and dropped.
    if (!r->body_done || r->cut) {
        shutdown(httpd_req_to_sockfd(r->req), SHUT_RD);
        char drop[256];
        for (int i = 0; i < 64 && httpd_req_recv(r->req, drop, sizeof(drop)) > 0; i++) {
        }
    }
    httpd_req_async_handler_complete(r->req);
    r->req = NULL;
    taskENTER_CRITICAL(&s_ref_lock);
    s_in_flight--;
    taskEXIT_CRITICAL(&s_ref_lock);
    req_free_response(r);
}

static void apply_head(http_req_t *r)
{
    httpd_resp_set_status(r->req, r->status);
    if (r->type) httpd_resp_set_type(r->req, r->type);
    for (int i = 0; i < r->n_headers; i++) httpd_resp_set_hdr(r->req, r->names[i], r->values[i]);
    if (!r->body_done) httpd_resp_set_hdr(r->req, "Connection", "close");
}

static void finish_job(JSContext *ctx, void *arg);

static void io_read(job_t *j)
{
    httpd_req_t *req = j->r->req;
    size_t total = req->content_len;
    if (total > j->max) {
        j->error = 413;
        snprintf(j->message, sizeof(j->message), "Request body is too large");
        return;
    }
    FILE *f = NULL;
    uint8_t *buf;
    if (j->file) {
        storage_clear(j->file);
        f = fopen(j->file, "wb");
        buf = ps_malloc(READ_CHUNK);
        if (!f || !buf) {
            if (f) fclose(f);
            heap_caps_free(buf);
            j->error = -1;
            snprintf(j->message, sizeof(j->message), "Couldn't save the upload: %s", strerror(errno));
            return;
        }
    } else {
        buf = ps_malloc(total);
        if (!buf) {
            j->error = 413;
            snprintf(j->message, sizeof(j->message), "Request body is too large");
            return;
        }
    }
    size_t got = 0;
    int timeouts = 0;
    // However it trickles in: 30 s, and a second more for each 16 KB (a slow client mustn't keep a worker for ever).
    int64_t deadline = esp_timer_get_time() + (30LL + total / (16 * 1024)) * 1000000LL;
    while (got < total) {
        if (esp_timer_get_time() > deadline) break;
        size_t want = total - got;
        uint8_t *into = buf + (f ? 0 : got);
        if (f && want > READ_CHUNK) want = READ_CHUNK;
        int n = httpd_req_recv(req, (char *)into, want);
        if (n == HTTPD_SOCK_ERR_TIMEOUT && ++timeouts < 6) continue;
        if (n <= 0) break;
        timeouts = 0;
        if (f && fwrite(buf, 1, n, f) != (size_t)n) {
            got = SIZE_MAX;
            break;
        }
        got += n;
    }
    if (f) {
        bool ok = got == total && fflush(f) == 0 && fsync(fileno(f)) == 0;
        fclose(f);
        heap_caps_free(buf);
        if (!ok) {
            unlink(j->file);
            j->error = -1;
            snprintf(j->message, sizeof(j->message), got == SIZE_MAX ? "Couldn't save the upload" : "The upload was cut short");
            return;
        }
        j->out_len = total;
        j->r->body_done = true;
        return;
    }
    if (got != total) {
        heap_caps_free(buf);
        j->error = -1;
        snprintf(j->message, sizeof(j->message), "The request was cut short");
        return;
    }
    j->out = buf;
    j->out_len = total;
    j->r->body_done = true;
}

static void io_task(void *arg)
{
    for (;;) {
        job_t *j;
        if (xQueueReceive(s_io, &j, portMAX_DELAY) != pdTRUE) continue;
        if (j->kind == JOB_STATIC) {
            httpd_req_t *req = j->static_req;
            const web_file_t *f = web_find(req->uri);
            if (!f) {
                httpd_resp_send_404(req);
            } else {
                httpd_resp_set_type(req, f->type);
                if (f->flags & WEB_GZIP) httpd_resp_set_hdr(req, "Content-Encoding", "gzip");
                if (f->flags & WEB_IMMUTABLE) httpd_resp_set_hdr(req, "Cache-Control", "public, max-age=31536000, immutable");
                else if (f->flags & WEB_NO_CACHE) httpd_resp_set_hdr(req, "Cache-Control", "no-cache");
                bool big = f->len > BIG_TRANSFER;
                if (big) js_ble_hold(true);
                httpd_resp_send(req, (const char *)f->data, f->len);
                if (big) js_ble_hold(false);
            }
            httpd_req_async_handler_complete(req);
            heap_caps_free(j);
            continue;
        }
        http_req_t *r = j->r;
        if (!r->req) {
            j->error = -1;
            snprintf(j->message, sizeof(j->message), "The response has already been sent");
        } else {
            switch (j->kind) {
            case JOB_READ: {
                bool big = j->r->req->content_len > BIG_TRANSFER;
                if (big) js_ble_hold(true);
                io_read(j);
                if (big) js_ble_hold(false);
                break;
            }
            case JOB_RESPOND:
                apply_head(r);
                if (httpd_resp_send(r->req, (const char *)j->data, j->len) != ESP_OK) j->error = -1;
                complete(r);
                break;
            case JOB_CHUNK:
                if (!r->started) {
                    apply_head(r);
                    r->started = true;
                }
                r->sent += j->len;
                if (!r->held && r->sent > BIG_TRANSFER) {
                    js_ble_hold(true);
                    r->held = true;
                }
                if (j->len && httpd_resp_send_chunk(r->req, (const char *)j->data, j->len) != ESP_OK) {
                    j->error = -1;
                    snprintf(j->message, sizeof(j->message), "The client went away");
                    complete(r);
                }
                break;
            case JOB_END:
                if (!r->started) apply_head(r);
                httpd_resp_send_chunk(r->req, NULL, 0);
                complete(r);
                break;
            case JOB_ABANDON:
                // Nothing answered it: say so rather than leave the client waiting.
                if (!r->started) httpd_resp_send_500(r->req);
                else httpd_resp_send_chunk(r->req, NULL, 0);
                complete(r);
                break;
            case JOB_ABORT:
                // Cut short: a 500 if nothing's gone yet, otherwise the connection closes without the last chunk.
                if (!r->started) httpd_resp_send_500(r->req);
                else r->cut = true;
                complete(r);
                break;
            case JOB_BUSY:
                httpd_resp_set_status(r->req, "503 Service Unavailable");
                httpd_resp_set_type(r->req, "application/json");
                httpd_resp_sendstr(r->req, "{\"error\":\"The hub is busy: try again in a moment\"}");
                complete(r);
                break;
            default:
                break;
            }
        }
        heap_caps_free(j->data);
        j->data = NULL;
        // Its promise is settled whatever: the engine's queue being full a moment mustn't leave it waiting for ever.
        bool js = j->kind != JOB_ABANDON && j->kind != JOB_BUSY;
        bool posted = false;
        for (int i = 0; js && i < 600 && !(posted = js_host_post(finish_job, j)); i++) vTaskDelay(pdMS_TO_TICKS(50));
        if (!posted) {
            // Never to be told (its promise is left, with the engine stuck): the response ends here, so its
            // connection and any pause of Bluetooth don't wait for ever.
            if (js) complete(r);
            heap_caps_free(j->out);
            heap_caps_free(j->file);
            req_unref(r);
            heap_caps_free(j);
        }
    }
}

/** Back on the engine's task: settles the job's promise. */
static void finish_job(JSContext *ctx, void *arg)
{
    job_t *j = arg;
    JSValue result;
    bool ok = j->error == 0;
    if (ok) {
        if (j->kind == JOB_READ) {
            result = j->file ? JS_NewInt64(ctx, j->out_len) : JS_NewUint8ArrayCopy(ctx, j->out ? j->out : (const uint8_t *)"", j->out_len);
        } else {
            result = JS_UNDEFINED;
        }
    } else {
        result = JS_NewError(ctx);
        JS_SetPropertyStr(ctx, result, "message", JS_NewString(ctx, j->message[0] ? j->message : "The request failed"));
        if (j->error > 0) JS_SetPropertyStr(ctx, result, "statusCode", JS_NewInt32(ctx, j->error));
    }
    JSValue r = JS_Call(ctx, j->funcs[ok ? 0 : 1], JS_UNDEFINED, 1, &result);
    JS_FreeValue(ctx, r);
    JS_FreeValue(ctx, result);
    JS_FreeValue(ctx, j->funcs[0]);
    JS_FreeValue(ctx, j->funcs[1]);
    heap_caps_free(j->out);
    heap_caps_free(j->file);
    req_unref(j->r);
    heap_caps_free(j);
}

// ---------------------------------------------------------------- handing requests to JavaScript

// The request headers the hub's code reads (esp_http_server can only be asked for them by name).
static const char *const HEADERS[] = {
    "host", "origin", "sec-fetch-site", "upgrade", "authorization", "cookie", "content-type", "content-length",
    "x-forwarded-proto", "x-forwarded-for", "tailscale-user-login", "tailscale-user-name", "user-agent", "accept",
    "accept-encoding", "accept-language", "if-none-match", "referer", "x-screen-firmware", "x-screen-id",
    "x-screen-status", "x-requested-with", "range",
};
#define N_HEADERS (sizeof(HEADERS) / sizeof(HEADERS[0]))

typedef struct {
    http_req_t *r;
    int fd;
    int32_t ws_id;  // a WebSocket's (ws_add)
    char method[8];
    char *uri;
    char ip[48];
    size_t length;
    char *values[N_HEADERS];
} incoming_t;

static void peer_ip(int fd, char *out, size_t len)
{
    struct sockaddr_storage a;
    socklen_t n = sizeof(a);
    out[0] = 0;
    if (getpeername(fd, (struct sockaddr *)&a, &n) != 0) return;
    if (a.ss_family == AF_INET) {
        inet_ntop(AF_INET, &((struct sockaddr_in *)&a)->sin_addr, out, len);
    } else if (a.ss_family == AF_INET6) {
        struct sockaddr_in6 *s6 = (struct sockaddr_in6 *)&a;
        // An IPv4 address seen through IPv6 is shown as IPv4.
        if (IN6_IS_ADDR_V4MAPPED(&s6->sin6_addr)) inet_ntop(AF_INET, &s6->sin6_addr.un.u32_addr[3], out, len);
        else inet_ntop(AF_INET6, &s6->sin6_addr, out, len);
    }
}

static incoming_t *capture(httpd_req_t *req)
{
    incoming_t *in = heap_caps_calloc(1, sizeof(*in), PSRAM);
    if (!in) return NULL;
    in->fd = httpd_req_to_sockfd(req);
    snprintf(in->method, sizeof(in->method), "%s", http_method_str(req->method));
    in->uri = ps_strdup(req->uri);
    in->length = req->content_len;
    peer_ip(in->fd, in->ip, sizeof(in->ip));
    for (size_t i = 0; i < N_HEADERS; i++) {
        size_t n = httpd_req_get_hdr_value_len(req, HEADERS[i]);
        if (!n) continue;
        in->values[i] = ps_malloc(n + 1);
        if (in->values[i]) httpd_req_get_hdr_value_str(req, HEADERS[i], in->values[i], n + 1);
    }
    return in;
}

static void incoming_free(incoming_t *in)
{
    for (size_t i = 0; i < N_HEADERS; i++) heap_caps_free(in->values[i]);
    heap_caps_free(in->uri);
    heap_caps_free(in);
}

static JSValue incoming_info(JSContext *ctx, const incoming_t *in)
{
    JSValue o = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, o, "method", JS_NewString(ctx, in->method));
    JS_SetPropertyStr(ctx, o, "url", JS_NewString(ctx, in->uri ? in->uri : "/"));
    JS_SetPropertyStr(ctx, o, "ip", JS_NewString(ctx, in->ip));
    JS_SetPropertyStr(ctx, o, "length", JS_NewInt64(ctx, in->length));
    JS_SetPropertyStr(ctx, o, "fd", JS_NewInt32(ctx, in->fd));
    JSValue h = JS_NewObject(ctx);
    for (size_t i = 0; i < N_HEADERS; i++) {
        if (in->values[i]) JS_SetPropertyStr(ctx, h, HEADERS[i], JS_NewString(ctx, in->values[i]));
    }
    JS_SetPropertyStr(ctx, o, "headers", h);
    return o;
}

static void call_js(JSContext *ctx, JSValueConst fn, int argc, JSValueConst *argv)
{
    if (!JS_IsFunction(ctx, fn)) return;
    JSValue r = JS_Call(ctx, fn, JS_UNDEFINED, argc, argv);
    if (JS_IsException(r)) {
        JSValue e = JS_GetException(ctx);
        const char *s = JS_ToCString(ctx, e);
        ESP_LOGE(TAG, "request handler threw: %s", s ? s : "?");
        if (s) JS_FreeCString(ctx, s);
        JS_FreeValue(ctx, e);
    }
    JS_FreeValue(ctx, r);
}

static void deliver_request(JSContext *ctx, void *arg)
{
    incoming_t *in = arg;
    JSValue handle = JS_NewObjectClass(ctx, s_req_class);
    JS_SetOpaque(handle, in->r);
    JSValue info = incoming_info(ctx, in);
    JSValue argv[2] = {handle, info};
    call_js(ctx, s_on_request, 2, argv);
    JS_FreeValue(ctx, handle);
    JS_FreeValue(ctx, info);
    incoming_free(in);
}

/**
 * A request whose body comes in chunks (Transfer-Encoding), which esp_http_server doesn't read: refused, and its
 * connection closed (returning ESP_FAIL), so the body isn't then read as more requests.
 */
static bool refuse_chunked(httpd_req_t *req)
{
    if (!httpd_req_get_hdr_value_len(req, "Transfer-Encoding")) return false;
    httpd_resp_set_status(req, "411 Length Required");
    httpd_resp_set_hdr(req, "Connection", "close");
    httpd_resp_sendstr(req, "A request body needs a Content-Length");
    return true;
}

/** "Busy", straight away on the server's task (it reads and drops the body itself, the request not being async). */
static esp_err_t busy(httpd_req_t *req)
{
    httpd_resp_set_status(req, "503 Service Unavailable");
    httpd_resp_set_type(req, "application/json");
    return httpd_resp_sendstr(req, "{\"error\":\"The hub is busy: try again in a moment\"}");
}

static esp_err_t api_handler(httpd_req_t *req)
{
    if (refuse_chunked(req)) return ESP_FAIL;
    if (hotspot_owns(req)) return hotspot_handle(req);
    // Before JavaScript is listening (the hotspot started the server): nothing to answer with yet.
    if (!s_listening) return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "The hub is still starting");
    // Asked before the request's taken on: an async one can't be finished on this task (it can wait on itself).
    if (s_in_flight >= MAX_IN_FLIGHT || !js_host_has_room()) return busy(req);
    incoming_t *in = capture(req);
    http_req_t *r = heap_caps_calloc(1, sizeof(*r), PSRAM);
    httpd_req_t *copy = NULL;
    if (!in || !r || httpd_req_async_handler_begin(req, &copy) != ESP_OK) {
        if (in) incoming_free(in);
        heap_caps_free(r);
        return busy(req);
    }
    r->req = copy;
    r->refs = 1;  // the JavaScript object
    r->body_done = req->content_len == 0;
    snprintf(r->status, sizeof(r->status), "200 OK");
    taskENTER_CRITICAL(&s_ref_lock);
    s_in_flight++;
    taskEXIT_CRITICAL(&s_ref_lock);
    in->r = r;
    if (!js_host_post(deliver_request, in)) {
        // The engine filled up just now: a worker answers.
        incoming_free(in);
        job_t *j = heap_caps_calloc(1, sizeof(*j), PSRAM);
        if (j) {
            j->kind = JOB_BUSY;
            j->r = r;
            if (xQueueSend(s_io, &j, 0) == pdTRUE) return ESP_OK;
            heap_caps_free(j);
        }
        httpd_resp_set_status(copy, "503 Service Unavailable");
        httpd_resp_sendstr(copy, "{\"error\":\"The hub is busy: try again in a moment\"}");
        complete(r);
        req_unref(r);
    }
    return ESP_OK;
}

static esp_err_t static_handler(httpd_req_t *req)
{
    if (refuse_chunked(req)) return ESP_FAIL;
    if (hotspot_owns(req)) return hotspot_handle(req);
    // Pages and files have no body to send: one that comes is read and dropped here (the request not yet async).
    if (req->content_len) return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "Not a request with a body");
    if (!uxQueueSpacesAvailable(s_io)) return busy(req);
    httpd_req_t *copy = NULL;
    job_t *j = heap_caps_calloc(1, sizeof(*j), PSRAM);
    if (!j || httpd_req_async_handler_begin(req, &copy) != ESP_OK) {
        heap_caps_free(j);
        return busy(req);
    }
    j->kind = JOB_STATIC;
    j->static_req = copy;
    if (xQueueSend(s_io, &j, 0) != pdTRUE) {
        httpd_resp_send_err(copy, HTTPD_500_INTERNAL_SERVER_ERROR, "Busy");
        httpd_req_async_handler_complete(copy);
        heap_caps_free(j);
    }
    return ESP_OK;
}

// ---------------------------------------------------------------- the WebSocket

// Each by an id of its own, as JavaScript knows it: a closed socket's number goes to the next connection, which must
// never get what was meant for the one before (an owner's live updates, say), nor be closed in its place.
#define WS_MAX 24
static struct {
    int fd;
    int32_t id;
} s_ws[WS_MAX];
static int32_t s_ws_next = 1;
static portMUX_TYPE s_ws_lock = portMUX_INITIALIZER_UNLOCKED;

static int32_t ws_add(int fd)
{
    int32_t id = 0;
    taskENTER_CRITICAL(&s_ws_lock);
    for (int i = 0; i < WS_MAX; i++) {
        if (!s_ws[i].id) {
            id = s_ws_next;
            s_ws_next = s_ws_next >= INT32_MAX - 1 ? 1 : s_ws_next + 1;
            s_ws[i].id = id;
            s_ws[i].fd = fd;
            break;
        }
    }
    taskEXIT_CRITICAL(&s_ws_lock);
    return id;
}

/** The socket's id, which it no longer has: 0 when it wasn't one. */
static int32_t ws_remove(int fd)
{
    int32_t id = 0;
    taskENTER_CRITICAL(&s_ws_lock);
    for (int i = 0; i < WS_MAX; i++) {
        if (s_ws[i].id && s_ws[i].fd == fd) {
            id = s_ws[i].id;
            s_ws[i].id = 0;
            break;
        }
    }
    taskEXIT_CRITICAL(&s_ws_lock);
    return id;
}

static int ws_fd(int32_t id)
{
    int fd = -1;
    taskENTER_CRITICAL(&s_ws_lock);
    for (int i = 0; id && i < WS_MAX; i++) {
        if (s_ws[i].id == id) {
            fd = s_ws[i].fd;
            break;
        }
    }
    taskEXIT_CRITICAL(&s_ws_lock);
    return fd;
}

static void deliver_ws_open(JSContext *ctx, void *arg)
{
    incoming_t *in = arg;
    JSValue argv[2] = {JS_NewInt32(ctx, in->ws_id), incoming_info(ctx, in)};
    call_js(ctx, s_on_ws_open, 2, argv);
    JS_FreeValue(ctx, argv[1]);
    incoming_free(in);
}

static void deliver_ws_close(JSContext *ctx, void *arg)
{
    JSValue id = JS_NewInt32(ctx, (int32_t)(intptr_t)arg);
    call_js(ctx, s_on_ws_close, 1, &id);
}

// ESP-IDF 5.5 no longer calls a WebSocket's handler after the handshake: it says so here.
#if !CONFIG_HTTPD_WS_POST_HANDSHAKE_CB_SUPPORT
#error "the live updates need CONFIG_HTTPD_WS_POST_HANDSHAKE_CB_SUPPORT (sdkconfig.defaults)"
#endif

/** The handshake is done: the socket is the hub's to send to. */
static esp_err_t ws_opened(httpd_req_t *req)
{
    // The hotspot's page has no live updates.
    if (hotspot_owns(req) || !s_listening) return ESP_FAIL;
    incoming_t *in = capture(req);
    if (!in) return ESP_FAIL;
    in->ws_id = ws_add(in->fd);
    if (!in->ws_id || !js_host_post(deliver_ws_open, in)) {
        ws_remove(in->fd);
        incoming_free(in);
        return ESP_FAIL;
    }
    return ESP_OK;
}

/** Whatever the app sends on it (nothing, so far) is read and dropped. */
static esp_err_t ws_handler(httpd_req_t *req)
{
    if (hotspot_owns(req) || !s_listening) return ESP_FAIL;
    httpd_ws_frame_t f = {0};
    if (httpd_ws_recv_frame(req, &f, 0) != ESP_OK) return ESP_FAIL;
    // The app sends nothing big: a frame that says it is isn't the app's.
    if (f.len > 1024) return ESP_FAIL;
    if (f.len) {
        uint8_t *buf = ps_malloc(f.len);
        if (!buf) return ESP_ERR_NO_MEM;
        f.payload = buf;
        esp_err_t e = httpd_ws_recv_frame(req, &f, f.len);
        heap_caps_free(buf);
        if (e != ESP_OK) return e;
    }
    return ESP_OK;
}

static void on_close(httpd_handle_t hd, int fd)
{
    // Its id goes first: nothing more is sent to (or closes) the next connection given this number. JavaScript is
    // told; if it isn't (its queue full), its next send to it fails, which tells it too.
    int32_t id = ws_remove(fd);
    if (id) js_host_post(deliver_ws_close, (void *)(intptr_t)id);
    close(fd);
}

typedef struct {
    int32_t id;
    size_t len;
    uint8_t data[];
} ws_send_t;

static void ws_send_work(void *arg)
{
    ws_send_t *m = arg;
    // On the server's task, as on_close is: the socket is still this WebSocket's.
    int fd = ws_fd(m->id);
    if (fd >= 0 && httpd_ws_get_fd_info(s_server, fd) == HTTPD_WS_CLIENT_WEBSOCKET) {
        httpd_ws_frame_t f = {.final = true, .type = HTTPD_WS_TYPE_TEXT, .payload = m->data, .len = m->len};
        if (httpd_ws_send_frame_async(s_server, fd, &f) != ESP_OK) httpd_sess_trigger_close(s_server, fd);
    }
    heap_caps_free(m);
}

static void ws_close_work(void *arg)
{
    int fd = ws_fd((int32_t)(intptr_t)arg);
    if (fd >= 0) httpd_sess_trigger_close(s_server, fd);
}

// ---------------------------------------------------------------- natives

static http_req_t *req_of(JSContext *ctx, JSValueConst v)
{
    http_req_t *r = JS_GetOpaque(v, s_req_class);
    if (!r) JS_ThrowTypeError(ctx, "not a request");
    return r;
}

static void req_finalizer(JSRuntime *rt, JSValueConst v)
{
    http_req_t *r = JS_GetOpaque(v, s_req_class);
    if (!r) return;
    if (r->req) {
        job_t *j = heap_caps_calloc(1, sizeof(*j), PSRAM);
        if (j) {
            j->kind = JOB_ABANDON;
            j->r = r;
            if (xQueueSend(s_io, &j, 0) == pdTRUE) return;  // the job lets go of it
            heap_caps_free(j);
        }
        complete(r);
    }
    req_unref(r);
}

static const JSClassDef REQ_CLASS = {.class_name = "HttpRequest", .finalizer = req_finalizer};

/** A job on the request, with a promise for its outcome. */
static JSValue queue_job(JSContext *ctx, job_t *j)
{
    JSValue promise = JS_NewPromiseCapability(ctx, j->funcs);
    if (JS_IsException(promise)) {
        heap_caps_free(j->data);
        heap_caps_free(j->file);
        heap_caps_free(j);
        return promise;
    }
    req_ref(j->r);
    // Never long: the workers' queue full means clients are holding them up, and the engine mustn't wait on them.
    if (xQueueSend(s_io, &j, pdMS_TO_TICKS(100)) != pdTRUE) {
        JSValue e = JS_NewError(ctx);
        JS_SetPropertyStr(ctx, e, "message", JS_NewString(ctx, "The web server is too busy"));
        JSValue r = JS_Call(ctx, j->funcs[1], JS_UNDEFINED, 1, &e);
        JS_FreeValue(ctx, r);
        JS_FreeValue(ctx, e);
        JS_FreeValue(ctx, j->funcs[0]);
        JS_FreeValue(ctx, j->funcs[1]);
        req_unref(j->r);
        heap_caps_free(j->data);
        heap_caps_free(j->file);
        heap_caps_free(j);
    }
    return promise;
}

static job_t *new_job(JSContext *ctx, JSValueConst handle, job_kind_t kind)
{
    http_req_t *r = req_of(ctx, handle);
    if (!r) return NULL;
    job_t *j = heap_caps_calloc(1, sizeof(*j), PSRAM);
    if (!j) {
        JS_ThrowOutOfMemory(ctx);
        return NULL;
    }
    j->kind = kind;
    j->r = r;
    return j;
}

/** Copies `body` (a string or bytes) into the job. */
static int job_data(JSContext *ctx, job_t *j, JSValueConst body)
{
    if (JS_IsUndefined(body) || JS_IsNull(body)) return 0;
    size_t len;
    const uint8_t *src;
    const char *str = NULL;
    if (JS_IsString(body)) {
        str = JS_ToCStringLen(ctx, &len, body);
        src = (const uint8_t *)str;
    } else {
        size_t offset, per, all;
        JSValue buf = JS_GetTypedArrayBuffer(ctx, body, &offset, &len, &per);
        if (JS_IsException(buf)) return -1;
        uint8_t *d = JS_GetArrayBuffer(ctx, &all, buf);
        JS_FreeValue(ctx, buf);
        src = d ? d + offset : (const uint8_t *)"";
    }
    if (!src) return -1;
    j->data = ps_malloc(len);
    if (!j->data) {
        if (str) JS_FreeCString(ctx, str);
        JS_ThrowOutOfMemory(ctx);
        return -1;
    }
    memcpy(j->data, src, len);
    j->len = len;
    if (str) JS_FreeCString(ctx, str);
    return 0;
}

/** head(request, status, [[name, value], ...]): the response's status line and headers, before it's sent. */
static JSValue js_head(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    http_req_t *r = req_of(ctx, argv[0]);
    if (!r) return JS_EXCEPTION;
    if (r->started || !r->req) return JS_ThrowTypeError(ctx, "the response has already started");
    const char *status = JS_ToCString(ctx, argv[1]);
    if (!status) return JS_EXCEPTION;
    snprintf(r->status, sizeof(r->status), "%s", status);
    JS_FreeCString(ctx, status);
    req_free_response(r);
    int64_t n = 0;
    if (JS_IsArray(argv[2]) && JS_GetLength(ctx, argv[2], &n)) return JS_EXCEPTION;
    for (int64_t i = 0; i < n; i++) {
        JSValue pair = JS_GetPropertyInt64(ctx, argv[2], i);
        JSValue k = JS_GetPropertyInt64(ctx, pair, 0), v = JS_GetPropertyInt64(ctx, pair, 1);
        const char *ks = JS_ToCString(ctx, k), *vs = JS_ToCString(ctx, v);
        if (ks && vs) {
            if (!strcasecmp(ks, "content-type")) {
                heap_caps_free(r->type);
                r->type = ps_strdup(vs);
            } else if (strcasecmp(ks, "content-length") && strcasecmp(ks, "transfer-encoding") && r->n_headers < 16) {
                r->names[r->n_headers] = ps_strdup(ks);
                r->values[r->n_headers] = ps_strdup(vs);
                r->n_headers++;
            }
        }
        if (ks) JS_FreeCString(ctx, ks);
        if (vs) JS_FreeCString(ctx, vs);
        JS_FreeValue(ctx, k);
        JS_FreeValue(ctx, v);
        JS_FreeValue(ctx, pair);
    }
    return JS_UNDEFINED;
}

/** read(request, maxBytes, file?): the body, as bytes (or its size, once it's been written to `file`) */
static JSValue js_read(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    job_t *j = new_job(ctx, argv[0], JOB_READ);
    if (!j) return JS_EXCEPTION;
    double max = 0;
    JS_ToFloat64(ctx, &max, argv[1]);
    j->max = max > 0 ? (size_t)max : 0;
    if (argc > 2 && JS_IsString(argv[2])) {
        const char *f = JS_ToCString(ctx, argv[2]);
        j->file = f ? ps_strdup(f) : NULL;
        if (f) JS_FreeCString(ctx, f);
    }
    return queue_job(ctx, j);
}

/** send(request, body): sends the whole response (head() first) and finishes it */
static JSValue js_send(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    job_t *j = new_job(ctx, argv[0], JOB_RESPOND);
    if (!j) return JS_EXCEPTION;
    if (job_data(ctx, j, argc > 1 ? argv[1] : JS_UNDEFINED)) {
        heap_caps_free(j);
        return JS_EXCEPTION;
    }
    return queue_job(ctx, j);
}

/** chunk(request, bytes): one more piece of a response sent as it's made */
static JSValue js_chunk(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    job_t *j = new_job(ctx, argv[0], JOB_CHUNK);
    if (!j) return JS_EXCEPTION;
    if (job_data(ctx, j, argv[1])) {
        heap_caps_free(j);
        return JS_EXCEPTION;
    }
    return queue_job(ctx, j);
}

/** end(request): finishes a response sent in chunks */
static JSValue js_end(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    job_t *j = new_job(ctx, argv[0], JOB_END);
    if (!j) return JS_EXCEPTION;
    return queue_job(ctx, j);
}

/** abort(request): a response that failed half-way: a 500 if nothing's gone, otherwise it ends without its last chunk */
static JSValue js_abort(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    job_t *j = new_job(ctx, argv[0], JOB_ABORT);
    if (!j) return JS_EXCEPTION;
    return queue_job(ctx, j);
}

/** wsSend(id, text) */
static JSValue js_ws_send(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    int32_t id;
    if (!s_server || JS_ToInt32(ctx, &id, argv[0])) return JS_FALSE;
    // Gone already (its close not yet heard): false, as for a socket that's closed.
    if (ws_fd(id) < 0) return JS_FALSE;
    size_t len;
    const char *s = JS_ToCStringLen(ctx, &len, argv[1]);
    if (!s) return JS_EXCEPTION;
    ws_send_t *m = ps_malloc(sizeof(*m) + len);
    bool ok = false;
    if (m) {
        m->id = id;
        m->len = len;
        memcpy(m->data, s, len);
        ok = httpd_queue_work(s_server, ws_send_work, m) == ESP_OK;
        if (!ok) heap_caps_free(m);
    }
    JS_FreeCString(ctx, s);
    return JS_NewBool(ctx, ok);
}

/** wsClose(id) */
static JSValue js_ws_close(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    int32_t id;
    if (s_server && !JS_ToInt32(ctx, &id, argv[0])) httpd_queue_work(s_server, ws_close_work, (void *)(intptr_t)id);
    return JS_UNDEFINED;
}

/** Anything else (a POST that isn't under /api): the hotspot's page's, or nothing here. */
static esp_err_t other_handler(httpd_req_t *req)
{
    if (refuse_chunked(req)) return ESP_FAIL;
    if (hotspot_owns(req)) return hotspot_handle(req);
    return httpd_resp_send_err(req, HTTPD_404_NOT_FOUND, "Not found");
}

static void io_start(void)
{
    if (s_io) return;
    s_io = xQueueCreate(IO_QUEUE_LEN, sizeof(job_t *));
    for (int i = 0; i < IO_TASKS; i++) {
        xTaskCreatePinnedToCoreWithCaps(io_task, "http-io", 6144, NULL, 5, NULL, 0, MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    }
    web_load();
}

static esp_err_t server_start(int port)
{
    if (s_server) return ESP_OK;
    io_start();
    httpd_config_t cfg = HTTPD_DEFAULT_CONFIG();
    cfg.server_port = port;
    cfg.ctrl_port = 32768 + (port % 1000);
    cfg.max_open_sockets = 24;
    cfg.max_uri_handlers = 12;
    cfg.max_resp_headers = 16;
    cfg.uri_match_fn = httpd_uri_match_wildcard;
    cfg.lru_purge_enable = true;
    cfg.stack_size = 8192;
    cfg.recv_wait_timeout = 10;
    cfg.send_wait_timeout = 10;
    cfg.close_fn = on_close;
    cfg.core_id = 0;
    esp_err_t e = httpd_start(&s_server, &cfg);
    if (e != ESP_OK) {
        s_server = NULL;
        return e;
    }
    const httpd_uri_t ws = {
        .uri = "/api/live", .method = HTTP_GET, .handler = ws_handler, .is_websocket = true, .ws_post_handshake_cb = ws_opened};
    httpd_register_uri_handler(s_server, &ws);
    const httpd_method_t methods[] = {HTTP_GET, HTTP_POST, HTTP_PUT, HTTP_PATCH, HTTP_DELETE, HTTP_HEAD, HTTP_OPTIONS};
    for (size_t i = 0; i < sizeof(methods) / sizeof(methods[0]); i++) {
        const httpd_uri_t api = {.uri = "/api/*", .method = methods[i], .handler = api_handler};
        httpd_register_uri_handler(s_server, &api);
    }
    const httpd_uri_t web = {.uri = "/*", .method = HTTP_GET, .handler = static_handler};
    httpd_register_uri_handler(s_server, &web);
    const httpd_uri_t other = {.uri = "/*", .method = HTTP_POST, .handler = other_handler};
    httpd_register_uri_handler(s_server, &other);
    ESP_LOGI(TAG, "listening on port %d", port);
    return ESP_OK;
}

esp_err_t js_http_start(void) { return server_start(80); }

/** listen(port, onRequest, onWsOpen, onWsClose): starts the server (or takes over the one the hotspot started) */
static JSValue js_listen(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    if (s_listening) return JS_ThrowTypeError(ctx, "the web server is already running");
    int32_t port;
    if (JS_ToInt32(ctx, &port, argv[0])) return JS_EXCEPTION;
    if (s_server && port != 80) return JS_ThrowTypeError(ctx, "the web server is running on port 80 already");
    esp_err_t e = server_start(port);
    if (e != ESP_OK) return JS_ThrowInternalError(ctx, "the web server didn't start: %s", esp_err_to_name(e));
    s_on_request = JS_DupValue(ctx, argv[1]);
    s_on_ws_open = JS_DupValue(ctx, argv[2]);
    s_on_ws_close = JS_DupValue(ctx, argv[3]);
    s_listening = true;
    return JS_UNDEFINED;
}

static const JSCFunctionListEntry FUNCS[] = {
    JS_CFUNC_DEF("listen", 4, js_listen),
    JS_CFUNC_DEF("head", 3, js_head),
    JS_CFUNC_DEF("read", 3, js_read),
    JS_CFUNC_DEF("send", 2, js_send),
    JS_CFUNC_DEF("chunk", 2, js_chunk),
    JS_CFUNC_DEF("end", 1, js_end),
    JS_CFUNC_DEF("abort", 1, js_abort),
    JS_CFUNC_DEF("wsSend", 2, js_ws_send),
    JS_CFUNC_DEF("wsClose", 1, js_ws_close),
};

void js_http_install(JSContext *ctx)
{
    io_start();
    JSRuntime *rt = JS_GetRuntime(ctx);
    JS_NewClassID(rt, &s_req_class);
    JS_NewClass(rt, s_req_class, &REQ_CLASS);
    JSValue global = JS_GetGlobalObject(ctx);
    JSValue o = JS_NewObject(ctx);
    JS_SetPropertyFunctionList(ctx, o, FUNCS, sizeof(FUNCS) / sizeof(FUNCS[0]));
    JS_SetPropertyStr(ctx, global, "__http", o);
    JS_FreeValue(ctx, global);
}

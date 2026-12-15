#include <dirent.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#include "sdkconfig.h"
#include "js_host.h"
#include "js_ble.h"
#include "display.h"
#include "js_mqtt.h"
#include "js_net.h"
#include "js_ota.h"
#include "js_wifi.h"
#include "usb_drive.h"
#include "pictures.h"
#include "js_fetch.h"
#include "js_http.h"
#include "js_node.h"
#include "js_sqlite.h"
#include "esp_app_desc.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_psram.h"
#include "esp_rom_crc.h"
#include "esp_timer.h"
#include "multi_heap.h"
#include "freertos/FreeRTOS.h"
#include "freertos/idf_additions.h"
#include "freertos/queue.h"
#include "freertos/task.h"

static const char *TAG = "js";

// The engine's task. QuickJS recurses on the C stack (parsing, JSON, deep calls), so it gets a big one, in PSRAM.
#define JS_STACK_BYTES (256 * 1024)
#define JS_STACK_MARGIN (48 * 1024)
#define JS_TASK_PRIORITY 3
#define JS_TASK_CORE 1
#define JS_QUEUE_LEN 128

typedef struct {
    js_host_fn fn;
    void *arg;
} js_event_t;

typedef struct js_timer {
    struct js_timer *next;
    uint32_t id;
    int64_t due_us;
    JSValue fn;
} js_timer_t;

static QueueHandle_t s_queue;
static JSRuntime *s_rt;
static JSContext *s_ctx;
static js_timer_t *s_timers;  // soonest first
static uint32_t s_next_timer = 1;
static const char *s_app;
static size_t s_app_len;

// ---------------------------------------------------------------- a watchdog for the JavaScript

// When one turn of the event loop (a timer, a request, the promise jobs after it) runs this long, where it is gets
// logged, once: nothing else in JavaScript runs meanwhile.
#define JS_BUSY_REPORT_US (3 * 1000 * 1000)

static int64_t s_turn_started_us;
static bool s_turn_reported;
static bool s_in_report;

static void turn_start(void)
{
    s_turn_started_us = esp_timer_get_time();
    s_turn_reported = false;
}

static void fit_gc(void);

static void turn_end(void)
{
    s_turn_started_us = 0;
    fit_gc();
}

/** QuickJS calls this every so often while running JavaScript (regular expressions too). */
static int on_interrupt(JSRuntime *rt, void *opaque)
{
    if (!s_turn_started_us || s_turn_reported || s_in_report) return 0;
    int64_t busy = esp_timer_get_time() - s_turn_started_us;
    if (busy < JS_BUSY_REPORT_US) return 0;
    s_turn_reported = true;
    s_in_report = true;
    JSValue e = JS_NewError(s_ctx);
    JSValue stack = JS_GetPropertyStr(s_ctx, e, "stack");
    const char *s = JS_IsString(stack) ? JS_ToCString(s_ctx, stack) : NULL;
    ESP_LOGW(TAG, "JavaScript has been busy for %lld ms, at:\n%s", busy / 1000, s && s[0] ? s : "(somewhere it can't say)");
    if (s) JS_FreeCString(s_ctx, s);
    JS_FreeValue(s_ctx, stack);
    JS_FreeValue(s_ctx, e);
    s_in_report = false;
    return 0;
}

// ---------------------------------------------------------------- memory: everything the engine allocates is in PSRAM

#define JS_CAPS (MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT)
// The engine's own heap: a block of PSRAM with an allocator nothing else shares, so allocating takes no lock and
// doesn't search the system's heaps. When it's full, the system's PSRAM heap takes over. Half that on a board with
// 8 MB of PSRAM or less (an ESP32-S3), where the rest of the hub needs its share.
#define JS_ARENA_BYTES (8 * 1024 * 1024)
#define JS_ARENA_BYTES_SMALL (4 * 1024 * 1024)
#define JS_GC_THRESHOLD (2 * 1024 * 1024)

static multi_heap_handle_t s_arena;
static uint8_t *s_arena_start, *s_arena_end;
static bool s_use_arena = true;
// What the engine has allocated, for fit_gc.
static size_t s_js_bytes;

static inline bool in_arena(const void *ptr) { return (const uint8_t *)ptr >= s_arena_start && (const uint8_t *)ptr < s_arena_end; }

static size_t qjs_usable_size(const void *ptr);

static void *qjs_malloc(void *opaque, size_t size)
{
    void *p = NULL;
    if (s_arena && s_use_arena) p = multi_heap_malloc(s_arena, size);
    if (!p) p = heap_caps_malloc(size, JS_CAPS);
    if (p) s_js_bytes += qjs_usable_size(p);
    return p;
}

static void *qjs_calloc(void *opaque, size_t count, size_t size)
{
    size_t bytes;
    if (__builtin_mul_overflow(count, size, &bytes)) return NULL;
    void *p = qjs_malloc(opaque, bytes);
    if (p) memset(p, 0, bytes);
    return p;
}

static void qjs_free(void *opaque, void *ptr)
{
    if (!ptr) return;
    s_js_bytes -= qjs_usable_size(ptr);
    if (in_arena(ptr)) multi_heap_free(s_arena, ptr);
    else heap_caps_free(ptr);
}

static size_t qjs_usable_size(const void *ptr)
{
    if (!ptr) return 0;
    return in_arena(ptr) ? multi_heap_get_allocated_size(s_arena, (void *)ptr) : heap_caps_get_allocated_size((void *)ptr);
}

static void *qjs_realloc(void *opaque, void *ptr, size_t size)
{
    if (!ptr) return qjs_malloc(opaque, size);
    if (size == 0) {
        qjs_free(opaque, ptr);
        return NULL;
    }
    size_t was = qjs_usable_size(ptr);
    void *p;
    if (in_arena(ptr)) {
        p = multi_heap_realloc(s_arena, ptr, size);
        if (!p) {
            // The arena is full: move it to the system's heap.
            p = heap_caps_malloc(size, JS_CAPS);
            if (!p) return NULL;
            memcpy(p, ptr, was < size ? was : size);
            multi_heap_free(s_arena, ptr);
        }
    } else {
        p = heap_caps_realloc(ptr, size, JS_CAPS);
        if (!p) return NULL;
    }
    s_js_bytes += qjs_usable_size(p) - was;
    return p;
}

// When the engine collects garbage: QuickJS's own rule (at 1.5 times what it held after the last collection) is past
// what a board with 8 MB of PSRAM has, which runs out before it collects. There, it's kept to what's free, less what
// the rest of the hub needs (Wi-Fi, TLS, the web server).
#define JS_OTHERS_RESERVE (768 * 1024)
#define JS_GC_MIN_ROOM (64 * 1024)
static bool s_small_psram;

static void fit_gc(void)
{
    if (!s_small_psram) return;
    size_t avail = heap_caps_get_free_size(JS_CAPS) + (s_arena ? multi_heap_free_size(s_arena) : 0);
    size_t room = avail > JS_OTHERS_RESERVE + JS_GC_MIN_ROOM ? avail - JS_OTHERS_RESERVE : JS_GC_MIN_ROOM;
    if (JS_GetGCThreshold(s_rt) > s_js_bytes + room) JS_SetGCThreshold(s_rt, s_js_bytes + room);
}

static void arena_init(void)
{
    s_small_psram = esp_psram_get_size() <= 8 * 1024 * 1024;
    size_t bytes = s_small_psram ? JS_ARENA_BYTES_SMALL : JS_ARENA_BYTES;
    s_arena_start = heap_caps_malloc(bytes, JS_CAPS);
    if (!s_arena_start) {
        ESP_LOGW(TAG, "no room for the engine's own heap; using the system's");
        return;
    }
    s_arena_end = s_arena_start + bytes;
    s_arena = multi_heap_register(s_arena_start, bytes);
    if (!s_arena) {
        heap_caps_free(s_arena_start);
        s_arena_start = s_arena_end = NULL;
    }
}

static const JSMallocFunctions MALLOC = {
    .js_calloc = qjs_calloc,
    .js_malloc = qjs_malloc,
    .js_free = qjs_free,
    .js_realloc = qjs_realloc,
    .js_malloc_usable_size = qjs_usable_size,
};

// ---------------------------------------------------------------- errors

static void log_exception(JSContext *ctx)
{
    JSValue e = JS_GetException(ctx);
    // QuickJS throws null when it has no memory left even for the error.
    const char *text = JS_IsNull(e) ? NULL : JS_ToCString(ctx, e);
    ESP_LOGE(TAG, "%s", text ? text : JS_IsNull(e) ? "out of memory" : "(an exception that can't be shown)");
    if (text) JS_FreeCString(ctx, text);
    if (JS_IsError(e)) {
        JSValue stack = JS_GetPropertyStr(ctx, e, "stack");
        if (JS_IsString(stack)) {
            const char *s = JS_ToCString(ctx, stack);
            if (s && s[0]) ESP_LOGE(TAG, "%s", s);
            if (s) JS_FreeCString(ctx, s);
        }
        JS_FreeValue(ctx, stack);
    }
    JS_FreeValue(ctx, e);
}

/** Rejected promises nothing has handled yet: Node reports those still unhandled once the promise jobs have run. */
typedef struct {
    JSValue promise;
    JSValue reason;
} js_rejection_t;

static js_rejection_t *s_rejections;
static size_t s_rejection_count, s_rejection_cap;
static JSValue s_on_rejection = JS_UNDEFINED;

static void track_rejection(JSContext *ctx, JSValueConst promise, JSValueConst reason, bool is_handled, void *opaque)
{
    if (is_handled) {
        for (size_t i = 0; i < s_rejection_count; i++) {
            if (JS_IsStrictEqual(ctx, s_rejections[i].promise, promise)) {
                JS_FreeValue(ctx, s_rejections[i].promise);
                JS_FreeValue(ctx, s_rejections[i].reason);
                s_rejections[i] = s_rejections[--s_rejection_count];
                return;
            }
        }
        return;
    }
    if (s_rejection_count == s_rejection_cap) {
        size_t cap = s_rejection_cap ? s_rejection_cap * 2 : 8;
        js_rejection_t *grown = realloc(s_rejections, cap * sizeof(*grown));
        if (!grown) return;
        s_rejections = grown;
        s_rejection_cap = cap;
    }
    s_rejections[s_rejection_count++] = (js_rejection_t){JS_DupValue(ctx, promise), JS_DupValue(ctx, reason)};
}

/** Hands the rejections still unhandled to the handler (process 'unhandledRejection'); false when there were none. */
static bool report_rejections(JSContext *ctx)
{
    if (!s_rejection_count) return false;
    size_t n = s_rejection_count;
    js_rejection_t *list = malloc(n * sizeof(*list));
    if (!list) return false;
    memcpy(list, s_rejections, n * sizeof(*list));
    s_rejection_count = 0;
    for (size_t i = 0; i < n; i++) {
        if (JS_IsFunction(ctx, s_on_rejection)) {
            JSValue args[2] = {list[i].reason, list[i].promise};
            JSValue r = JS_Call(ctx, s_on_rejection, JS_UNDEFINED, 2, args);
            if (JS_IsException(r)) log_exception(ctx);
            JS_FreeValue(ctx, r);
        } else {
            const char *text = JS_ToCString(ctx, list[i].reason);
            ESP_LOGE(TAG, "unhandled promise rejection: %s", text ? text : "?");
            if (text) JS_FreeCString(ctx, text);
        }
        JS_FreeValue(ctx, list[i].promise);
        JS_FreeValue(ctx, list[i].reason);
    }
    free(list);
    return true;
}

/** Runs the promise jobs waiting (await, then), then reports rejections nothing handled. */
static void run_jobs(void)
{
    JSContext *ctx;
    do {
        for (;;) {
            int r = JS_ExecutePendingJob(s_rt, &ctx);
            if (r == 0) break;
            if (r < 0) log_exception(ctx);
        }
    } while (report_rejections(s_ctx));
}

// ---------------------------------------------------------------- timers

static void timer_insert(js_timer_t *t)
{
    js_timer_t **at = &s_timers;
    while (*at && (*at)->due_us <= t->due_us) at = &(*at)->next;
    t->next = *at;
    *at = t;
}

static void run_timers(void)
{
    int64_t now = esp_timer_get_time();
    while (s_timers && s_timers->due_us <= now) {
        js_timer_t *t = s_timers;
        s_timers = t->next;
        turn_start();
        JSValue r = JS_Call(s_ctx, t->fn, JS_UNDEFINED, 0, NULL);
        if (JS_IsException(r)) log_exception(s_ctx);
        JS_FreeValue(s_ctx, r);
        JS_FreeValue(s_ctx, t->fn);
        free(t);
        run_jobs();
        turn_end();
    }
}

/** __rh.setTimer(ms, fn): calls fn once after ms. Returns its id for clearTimer. */
static JSValue js_set_timer(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    double ms = 0;
    if (argc < 2 || JS_ToFloat64(ctx, &ms, argv[0]) || !JS_IsFunction(ctx, argv[1])) {
        return JS_ThrowTypeError(ctx, "setTimer(ms, fn)");
    }
    js_timer_t *t = calloc(1, sizeof(*t));
    if (!t) return JS_ThrowOutOfMemory(ctx);
    if (!(ms >= 0)) ms = 0;
    t->id = s_next_timer++;
    if (s_next_timer == 0) s_next_timer = 1;
    t->due_us = esp_timer_get_time() + (int64_t)(ms * 1000.0);
    t->fn = JS_DupValue(ctx, argv[1]);
    timer_insert(t);
    return JS_NewUint32(ctx, t->id);
}

static JSValue js_clear_timer(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    uint32_t id;
    if (argc < 1 || JS_ToUint32(ctx, &id, argv[0])) return JS_UNDEFINED;
    for (js_timer_t **at = &s_timers; *at; at = &(*at)->next) {
        if ((*at)->id == id) {
            js_timer_t *t = *at;
            *at = t->next;
            JS_FreeValue(ctx, t->fn);
            free(t);
            break;
        }
    }
    return JS_UNDEFINED;
}

// ---------------------------------------------------------------- other natives

/** __rh.log(level, text): 0 debug, 1 info, 2 warn, 3 error. */
static JSValue js_log(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    int32_t level = 1;
    if (argc > 0) JS_ToInt32(ctx, &level, argv[0]);
    const char *text = argc > 1 ? JS_ToCString(ctx, argv[1]) : NULL;
    const char *t = text ? text : "";
    switch (level) {
    case 0: ESP_LOGD(TAG, "%s", t); break;
    case 2: ESP_LOGW(TAG, "%s", t); break;
    case 3: ESP_LOGE(TAG, "%s", t); break;
    default: ESP_LOGI(TAG, "%s", t); break;
    }
    if (text) JS_FreeCString(ctx, text);
    return JS_UNDEFINED;
}

/** __rh.now(): milliseconds since the hub started, to the microsecond (performance.now). */
static JSValue js_now(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    return JS_NewFloat64(ctx, esp_timer_get_time() / 1000.0);
}

/** __rh.memory(): the free memory and what the engine uses, in bytes. */
static JSValue js_memory(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    JSMemoryUsage u;
    JS_ComputeMemoryUsage(s_rt, &u);
    JSValue o = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, o, "internalFree", JS_NewInt64(ctx, heap_caps_get_free_size(MALLOC_CAP_INTERNAL)));
    JS_SetPropertyStr(ctx, o, "internalLowest", JS_NewInt64(ctx, heap_caps_get_minimum_free_size(MALLOC_CAP_INTERNAL)));
    JS_SetPropertyStr(ctx, o, "psramFree", JS_NewInt64(ctx, heap_caps_get_free_size(MALLOC_CAP_SPIRAM)));
    JS_SetPropertyStr(ctx, o, "psramLowest", JS_NewInt64(ctx, heap_caps_get_minimum_free_size(MALLOC_CAP_SPIRAM)));
    JS_SetPropertyStr(ctx, o, "psramTotal", JS_NewInt64(ctx, heap_caps_get_total_size(MALLOC_CAP_SPIRAM)));
    JS_SetPropertyStr(ctx, o, "engineUsed", JS_NewInt64(ctx, u.memory_used_size));
    JS_SetPropertyStr(ctx, o, "engineObjects", JS_NewInt64(ctx, u.obj_count));
    JS_SetPropertyStr(ctx, o, "stackFree", JS_NewInt64(ctx, uxTaskGetStackHighWaterMark(NULL) * sizeof(StackType_t)));
    JS_SetPropertyStr(ctx, o, "arenaFree", JS_NewInt64(ctx, s_arena ? multi_heap_free_size(s_arena) : 0));
    JS_SetPropertyStr(ctx, o, "arenaLowest", JS_NewInt64(ctx, s_arena ? multi_heap_minimum_free_size(s_arena) : 0));
    JS_SetPropertyStr(ctx, o, "engineBytes", JS_NewInt64(ctx, s_js_bytes));
    JS_SetPropertyStr(ctx, o, "gcThreshold", JS_NewInt64(ctx, JS_GetGCThreshold(s_rt)));
    // What the engine holds, by kind (bytes), for working out where memory goes.
    JSValue d = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, d, "atoms", JS_NewInt64(ctx, u.atom_size));
    JS_SetPropertyStr(ctx, d, "strings", JS_NewInt64(ctx, u.str_size));
    JS_SetPropertyStr(ctx, d, "objects", JS_NewInt64(ctx, u.obj_size));
    JS_SetPropertyStr(ctx, d, "properties", JS_NewInt64(ctx, u.prop_size));
    JS_SetPropertyStr(ctx, d, "shapes", JS_NewInt64(ctx, u.shape_size));
    JS_SetPropertyStr(ctx, d, "functions", JS_NewInt64(ctx, u.js_func_size));
    JS_SetPropertyStr(ctx, d, "bytecode", JS_NewInt64(ctx, u.js_func_code_size));
    JS_SetPropertyStr(ctx, d, "lineNumbers", JS_NewInt64(ctx, u.js_func_pc2line_size));
    JS_SetPropertyStr(ctx, d, "arrayElements", JS_NewInt64(ctx, u.fast_array_elements * 8));
    JS_SetPropertyStr(ctx, d, "binary", JS_NewInt64(ctx, u.binary_object_size));
    JS_SetPropertyStr(ctx, o, "detail", d);
    return o;
}

static JSValue js_gc(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    JS_RunGC(s_rt);
    return JS_UNDEFINED;
}

/** __rh.tune({ arena, gcThreshold }): for measuring. arena: new allocations in the engine's own heap or not. */
static JSValue js_tune(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    if (argc > 0 && JS_IsObject(argv[0])) {
        JSValue v = JS_GetPropertyStr(ctx, argv[0], "arena");
        if (JS_IsBool(v)) s_use_arena = JS_ToBool(ctx, v);
        JS_FreeValue(ctx, v);
        v = JS_GetPropertyStr(ctx, argv[0], "gcThreshold");
        double t;
        if (JS_IsNumber(v) && !JS_ToFloat64(ctx, &t, v) && t > 0) JS_SetGCThreshold(s_rt, (size_t)t);
        JS_FreeValue(ctx, v);
    }
    JSValue o = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, o, "arena", JS_NewBool(ctx, s_arena && s_use_arena));
    JS_SetPropertyStr(ctx, o, "gcThreshold", JS_NewInt64(ctx, JS_GetGCThreshold(s_rt)));
    return o;
}

/** __rh.onUnhandledRejection(fn): fn(reason, promise) for each rejection nothing handled. */
static JSValue js_on_rejection(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    if (argc < 1 || !JS_IsFunction(ctx, argv[0])) return JS_ThrowTypeError(ctx, "onUnhandledRejection(fn)");
    JS_FreeValue(ctx, s_on_rejection);
    s_on_rejection = JS_DupValue(ctx, argv[0]);
    return JS_UNDEFINED;
}

static const JSCFunctionListEntry RH_FUNCS[] = {
    JS_CFUNC_DEF("log", 2, js_log),
    JS_CFUNC_DEF("now", 0, js_now),
    JS_CFUNC_DEF("setTimer", 2, js_set_timer),
    JS_CFUNC_DEF("clearTimer", 1, js_clear_timer),
    JS_CFUNC_DEF("memory", 0, js_memory),
    JS_CFUNC_DEF("gc", 0, js_gc),
    JS_CFUNC_DEF("tune", 1, js_tune),
    JS_CFUNC_DEF("onUnhandledRejection", 1, js_on_rejection),
};

static void install_natives(JSContext *ctx)
{
    JSValue global = JS_GetGlobalObject(ctx);
    JSValue rh = JS_NewObject(ctx);
    JS_SetPropertyFunctionList(ctx, rh, RH_FUNCS, sizeof(RH_FUNCS) / sizeof(RH_FUNCS[0]));
    JS_SetPropertyStr(ctx, global, "__rh", rh);
    JS_FreeValue(ctx, global);
    js_sqlite_install(ctx);
    js_node_install(ctx);
    js_http_install(ctx);
    js_fetch_install(ctx);
    js_ble_install(ctx);
#if CONFIG_RH_HAS_SCREEN
    js_display_install(ctx);
#endif
    js_mqtt_install(ctx);
    js_net_install(ctx);
    js_ota_install(ctx);
#if CONFIG_RH_HAS_USB_DRIVE
    js_usb_install(ctx);
#endif
#if CONFIG_RH_HAS_PICTURES
    js_pictures_install(ctx);
#endif
    js_wifi_install(ctx);
}

// ---------------------------------------------------------------- the task

// The app compiled once and kept on the card, for this firmware (its ELF's hash): later starts skip compiling, and
// it's kept without the functions' source text (which only Function.prototype.toString shows), so the engine holds
// far less. A file that doesn't check out is compiled again.
#if !CONFIG_RH_JS_PRECOMPILED
#define CACHE_DIR "/sd/cache"
#define CACHE_MAGIC 0x42515852  // "RXQB"

typedef struct {
    uint32_t magic;
    uint32_t len;
    uint32_t crc;
} cache_head_t;

static void cache_path(char *out, size_t len)
{
    char sha[17];
    esp_app_get_elf_sha256(sha, sizeof(sha));
    snprintf(out, len, CACHE_DIR "/app-%s.qbc", sha);
}

static JSValue read_cache(const char *path)
{
    FILE *f = fopen(path, "rb");
    if (!f) return JS_UNDEFINED;
    cache_head_t h;
    uint8_t *buf = NULL;
    JSValue fn = JS_UNDEFINED;
    if (fread(&h, sizeof(h), 1, f) == 1 && h.magic == CACHE_MAGIC && h.len > 0 && h.len < 64 * 1024 * 1024) {
        buf = heap_caps_malloc(h.len, JS_CAPS);
        if (buf && fread(buf, 1, h.len, f) == h.len && esp_rom_crc32_le(0, buf, h.len) == h.crc) {
            fn = JS_ReadObject(s_ctx, buf, h.len, JS_READ_OBJ_BYTECODE);
            if (JS_IsException(fn)) {
                JS_FreeValue(s_ctx, JS_GetException(s_ctx));
                fn = JS_UNDEFINED;
            }
        }
    }
    fclose(f);
    heap_caps_free(buf);
    if (JS_IsUndefined(fn)) {
        ESP_LOGW(TAG, "the compiled app on the card doesn't check out: compiling it again");
        unlink(path);
    }
    return fn;
}

/** Writes the cache safely (a .partial copy, synced, then renamed), leaving no other versions behind. */
static void write_cache(const char *path, const uint8_t *bc, size_t len)
{
    mkdir(CACHE_DIR, 0775);
    DIR *d = opendir(CACHE_DIR);
    if (d) {
        struct dirent *e;
        char old[300];
        while ((e = readdir(d))) {
            snprintf(old, sizeof(old), CACHE_DIR "/%s", e->d_name);
            if (strcmp(old, path)) unlink(old);
        }
        closedir(d);
    }
    char tmp[96];
    snprintf(tmp, sizeof(tmp), "%s.partial", path);
    FILE *f = fopen(tmp, "wb");
    if (!f) return;
    cache_head_t h = {.magic = CACHE_MAGIC, .len = len, .crc = esp_rom_crc32_le(0, bc, len)};
    bool ok = fwrite(&h, sizeof(h), 1, f) == 1 && fwrite(bc, 1, len, f) == len && fflush(f) == 0 && fsync(fileno(f)) == 0;
    fclose(f);
    if (!ok || rename(tmp, path) != 0) unlink(tmp);
}
#endif

/** The app as a function to run: from the card's cache, or compiled now (and cached). */
static JSValue compiled_app(bool *cached)
{
#if CONFIG_RH_JS_PRECOMPILED
    // Compiled when the firmware was built (tools/qjs-compile.c): this board hasn't the memory to compile it.
    *cached = true;
    return JS_ReadObject(s_ctx, (const uint8_t *)s_app, s_app_len, JS_READ_OBJ_BYTECODE);
#else
    char path[64];
    cache_path(path, sizeof(path));
    JSValue fn = read_cache(path);
    if (!JS_IsUndefined(fn)) {
        *cached = true;
        return fn;
    }
    fn = JS_Eval(s_ctx, s_app, s_app_len, "app.js", JS_EVAL_TYPE_GLOBAL | JS_EVAL_FLAG_COMPILE_ONLY);
    if (JS_IsException(fn)) return fn;
    size_t len = 0;
    uint8_t *bc = JS_WriteObject(s_ctx, &len, fn, JS_WRITE_OBJ_BYTECODE | JS_WRITE_OBJ_STRIP_SOURCE);
    if (!bc) {
        JS_FreeValue(s_ctx, JS_GetException(s_ctx));
        return fn;
    }
    // This start runs the copy without source text too, so it holds as little as later starts. The copy with the
    // source goes first: both at once may not fit (an ESP32-S3 has 8 MB of PSRAM).
    JS_FreeValue(s_ctx, fn);
    JS_RunGC(s_rt);
    fn = JS_ReadObject(s_ctx, bc, len, JS_READ_OBJ_BYTECODE);
    ESP_LOGI(TAG, "compiled: %u KB of bytecode, %u KB of PSRAM free", (unsigned)(len / 1024),
             (unsigned)(heap_caps_get_free_size(MALLOC_CAP_SPIRAM) / 1024));
    if (JS_IsException(fn)) {
        js_free(s_ctx, bc);
        return fn;
    }
#if !CONFIG_RH_STORAGE_RAM
    // Not on a disk in PSRAM: it's lost at the next start, and would take the room the data needs.
    write_cache(path, bc, len);
#endif
    js_free(s_ctx, bc);
    return fn;
#endif
}

static void eval_and_print(JSContext *ctx, void *arg)
{
    char *code = arg;
    JSValue r = JS_Eval(ctx, code, strlen(code), "<console>", JS_EVAL_TYPE_GLOBAL);
    free(code);
    if (JS_IsException(r)) {
        log_exception(ctx);
        return;
    }
    JSValue json = JS_IsUndefined(r) || JS_IsFunction(ctx, r) ? JS_UNDEFINED : JS_JSONStringify(ctx, r, JS_UNDEFINED, JS_UNDEFINED);
    const char *s = JS_ToCString(ctx, JS_IsUndefined(json) ? r : json);
    printf("%s\n", s ? s : "");
    if (s) JS_FreeCString(ctx, s);
    JS_FreeValue(ctx, json);
    JS_FreeValue(ctx, r);
}

static void js_task(void *arg)
{
    arena_init();
    s_rt = JS_NewRuntime2(&MALLOC, NULL);
    s_ctx = s_rt ? JS_NewContext(s_rt) : NULL;
    if (!s_ctx) {
        ESP_LOGE(TAG, "no memory for the JavaScript engine");
        vTaskDelete(NULL);
        return;
    }
    JS_SetMaxStackSize(s_rt, JS_STACK_BYTES - JS_STACK_MARGIN);
    JS_SetGCThreshold(s_rt, JS_GC_THRESHOLD);
    JS_SetHostPromiseRejectionTracker(s_rt, track_rejection, NULL);
    JS_SetInterruptHandler(s_rt, on_interrupt, NULL);
    install_natives(s_ctx);

    int64_t t0 = esp_timer_get_time();
    bool cached = false;
    JSValue fn = compiled_app(&cached);
    JSValue r = JS_IsException(fn) ? fn : JS_EvalFunction(s_ctx, fn);
    if (JS_IsException(r)) log_exception(s_ctx);
    JS_FreeValue(s_ctx, r);
    ESP_LOGI(TAG, "app loaded in %lld ms (%u KB of JavaScript, %s)", (esp_timer_get_time() - t0) / 1000,
             (unsigned)(s_app_len / 1024), cached ? "compiled before" : "compiled now");
    run_jobs();

    for (;;) {
        TickType_t wait = portMAX_DELAY;
        if (s_timers) {
            int64_t us = s_timers->due_us - esp_timer_get_time();
            wait = us <= 0 ? 0 : pdMS_TO_TICKS((us + 999) / 1000);
            if (us > 0 && wait == 0) wait = 1;
        }
        js_event_t ev;
        if (xQueueReceive(s_queue, &ev, wait) == pdTRUE) {
            turn_start();
            ev.fn(s_ctx, ev.arg);
            run_jobs();
            turn_end();
        }
        run_timers();
    }
}

esp_err_t js_host_start(const char *app, size_t len)
{
    s_app = app;
    s_app_len = len;
    s_queue = xQueueCreate(JS_QUEUE_LEN, sizeof(js_event_t));
    if (!s_queue) return ESP_ERR_NO_MEM;
    BaseType_t ok = xTaskCreatePinnedToCoreWithCaps(js_task, "js", JS_STACK_BYTES, NULL, JS_TASK_PRIORITY, NULL,
                                                    JS_TASK_CORE, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    return ok == pdPASS ? ESP_OK : ESP_ERR_NO_MEM;
}

bool js_host_post(js_host_fn fn, void *arg)
{
    js_event_t ev = {.fn = fn, .arg = arg};
    return s_queue && xQueueSend(s_queue, &ev, 0) == pdTRUE;
}

bool js_host_eval_async(char *code) { return js_host_post(eval_and_print, code); }

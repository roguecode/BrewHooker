/*
 * Pictures for screens on the ESP32 (`__pictures`), in place of resvg on a Pi: the hub's SVG (js/esp/pictures.ts
 * evens out the text first) drawn by ThorVG with the same Inter fonts, then encoded as the screen asked: PNG, baseline
 * JPEG (the P4's JPEG encoder, as ESP8266 screens decode) or 24-bit BMP. Drawing takes a moment, so it's done on a
 * thread of its own and JavaScript gets a promise.
 */
#include <math.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "driver/jpeg_encode.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_pthread.h"
#include "esp_rom_crc.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "js_host.h"
#include "miniz.h"
#include "pictures.h"
#include "thorvg_capi.h"

static const char *TAG = "pictures";

#define PSRAM (MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT)
#define MAX_SIDE 2048

// The fonts in src/server/screen/fonts, as FONT_FILES there (embedded by main/CMakeLists.txt).
extern const uint8_t font_400_start[] asm("_binary_Inter_Regular_ttf_start");
extern const uint8_t font_400_end[] asm("_binary_Inter_Regular_ttf_end");
extern const uint8_t font_600_start[] asm("_binary_Inter_SemiBold_ttf_start");
extern const uint8_t font_600_end[] asm("_binary_Inter_SemiBold_ttf_end");
extern const uint8_t font_700_start[] asm("_binary_Inter_Bold_ttf_start");
extern const uint8_t font_700_end[] asm("_binary_Inter_Bold_ttf_end");
extern const uint8_t font_800_start[] asm("_binary_Inter_ExtraBold_ttf_start");
extern const uint8_t font_800_end[] asm("_binary_Inter_ExtraBold_ttf_end");

static const struct {
    const char *name;  // what js/esp/pictures.ts names each weight
    const uint8_t *start, *end;
} FONTS[] = {
    {"Inter-400", font_400_start, font_400_end},
    {"Inter-600", font_600_start, font_600_end},
    {"Inter-700", font_700_start, font_700_end},
    {"Inter-800", font_800_start, font_800_end},
};

typedef enum { FMT_PNG, FMT_JPG, FMT_BMP } format_t;

typedef struct {
    char *svg;
    size_t svg_len;
    format_t format;
    uint8_t bg[3];
    JSValue funcs[2];
    uint8_t *out;
    size_t out_len;
    char error[120];
    int width, height;
} job_t;

static bool s_ready;
static jpeg_encoder_handle_t s_jpeg;

// ---------------------------------------------------------------- encoders

static void put32be(uint8_t *p, uint32_t v)
{
    p[0] = v >> 24;
    p[1] = v >> 16;
    p[2] = v >> 8;
    p[3] = v;
}

/** RGBA pixels as a PNG (8-bit RGBA, deflated with the ROM's compressor). */
static bool encode_png(job_t *j, const uint8_t *rgba)
{
    size_t row = (size_t)j->width * 4 + 1, raw_len = row * j->height;
    uint8_t *raw = heap_caps_malloc(raw_len, PSRAM);
    tdefl_compressor *d = heap_caps_malloc(sizeof(tdefl_compressor), PSRAM);
    size_t cap = raw_len / 2 + 1024, zlen = 0;
    uint8_t *z = heap_caps_malloc(cap, PSRAM);
    bool ok = raw && d && z;
    if (ok) {
        for (int y = 0; y < j->height; y++) {
            raw[y * row] = 0;  // no filter
            memcpy(raw + y * row + 1, rgba + (size_t)y * j->width * 4, (size_t)j->width * 4);
        }
        ok = tdefl_init(d, NULL, NULL, TDEFL_WRITE_ZLIB_HEADER | 64) == TDEFL_STATUS_OKAY;
        size_t in_done = 0;
        while (ok) {
            size_t in_len = raw_len - in_done, out_len = cap - zlen;
            tdefl_status st = tdefl_compress(d, raw + in_done, &in_len, z + zlen, &out_len, TDEFL_FINISH);
            in_done += in_len;
            zlen += out_len;
            if (st == TDEFL_STATUS_DONE) break;
            if (st != TDEFL_STATUS_OKAY) {
                ok = false;
                break;
            }
            uint8_t *bigger = heap_caps_realloc(z, cap * 2, PSRAM);
            if (!bigger) {
                ok = false;
                break;
            }
            z = bigger;
            cap *= 2;
        }
    }
    if (ok) {
        static const uint8_t SIG[8] = {0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'};
        j->out_len = 8 + 25 + (12 + zlen) + 12;
        j->out = heap_caps_malloc(j->out_len, PSRAM);
        ok = j->out != NULL;
        if (ok) {
            uint8_t *p = j->out;
            memcpy(p, SIG, 8);
            p += 8;
            // IHDR
            put32be(p, 13);
            memcpy(p + 4, "IHDR", 4);
            put32be(p + 8, j->width);
            put32be(p + 12, j->height);
            p[16] = 8;  // bit depth
            p[17] = 6;  // RGBA
            p[18] = p[19] = p[20] = 0;
            put32be(p + 21, esp_rom_crc32_le(0, p + 4, 17));
            p += 25;
            put32be(p, zlen);
            memcpy(p + 4, "IDAT", 4);
            memcpy(p + 8, z, zlen);
            put32be(p + 8 + zlen, esp_rom_crc32_le(0, p + 4, 4 + zlen));
            p += 12 + zlen;
            put32be(p, 0);
            memcpy(p + 4, "IEND", 4);
            put32be(p + 8, esp_rom_crc32_le(0, p + 4, 4));
        }
    }
    heap_caps_free(raw);
    heap_caps_free(d);
    heap_caps_free(z);
    if (!ok) snprintf(j->error, sizeof(j->error), "couldn't make the PNG");
    return ok;
}

/** RGBA pixels (opaque) as a 24-bit bottom-up BMP, as raster.ts encodeBmp. */
static bool encode_bmp(job_t *j, const uint8_t *rgba)
{
    size_t row = ((size_t)j->width * 3 + 3) & ~(size_t)3;
    j->out_len = 54 + row * j->height;
    j->out = heap_caps_calloc(1, j->out_len, PSRAM);
    if (!j->out) {
        snprintf(j->error, sizeof(j->error), "no memory for the BMP");
        return false;
    }
    uint8_t *o = j->out;
    o[0] = 'B';
    o[1] = 'M';
#define LE32(at, v) (o[at] = (v) & 0xff, o[(at) + 1] = ((v) >> 8) & 0xff, o[(at) + 2] = ((v) >> 16) & 0xff, o[(at) + 3] = ((uint32_t)(v) >> 24) & 0xff)
    LE32(2, (uint32_t)j->out_len);
    LE32(10, 54);
    LE32(14, 40);
    LE32(18, (uint32_t)j->width);
    LE32(22, (uint32_t)j->height);
    o[26] = 1;
    o[28] = 24;
    LE32(34, (uint32_t)(row * j->height));
    LE32(38, 2835);
    LE32(42, 2835);
#undef LE32
    for (int y = 0; y < j->height; y++) {
        const uint8_t *src = rgba + (size_t)(j->height - 1 - y) * j->width * 4;
        uint8_t *dst = o + 54 + y * row;
        for (int x = 0; x < j->width; x++) {
            dst[x * 3] = src[x * 4 + 2];
            dst[x * 3 + 1] = src[x * 4 + 1];
            dst[x * 3 + 2] = src[x * 4];
        }
    }
    return true;
}

/** Baseline JPEG from the P4's encoder (4:4:4, quality 90, as jpeg-js makes on a Pi). */
static bool encode_jpg(job_t *j, const uint8_t *rgba)
{
    if (!s_jpeg) {
        jpeg_encode_engine_cfg_t eng = {.timeout_ms = 2000};
        if (jpeg_new_encoder_engine(&eng, &s_jpeg) != ESP_OK) {
            s_jpeg = NULL;
            snprintf(j->error, sizeof(j->error), "the JPEG encoder didn't start");
            return false;
        }
    }
    size_t in_cap = 0, out_cap = 0, px = (size_t)j->width * j->height;
    jpeg_encode_memory_alloc_cfg_t in_cfg = {.buffer_direction = JPEG_ENC_ALLOC_INPUT_BUFFER};
    jpeg_encode_memory_alloc_cfg_t out_cfg = {.buffer_direction = JPEG_ENC_ALLOC_OUTPUT_BUFFER};
    uint8_t *in = jpeg_alloc_encoder_mem(px * 3, &in_cfg, &in_cap);
    uint8_t *out = jpeg_alloc_encoder_mem(px * 3 / 2 + 4096, &out_cfg, &out_cap);
    bool ok = in && out;
    if (ok) {
        // The encoder reads RGB888 as B, G, R in memory.
        for (size_t i = 0; i < px; i++) {
            in[i * 3] = rgba[i * 4 + 2];
            in[i * 3 + 1] = rgba[i * 4 + 1];
            in[i * 3 + 2] = rgba[i * 4];
        }
        jpeg_encode_cfg_t cfg = {
            .width = j->width,
            .height = j->height,
            .src_type = JPEG_ENCODE_IN_FORMAT_RGB888,
            .sub_sample = JPEG_DOWN_SAMPLING_YUV444,
            .image_quality = 90,
        };
        uint32_t len = 0;
        ok = jpeg_encoder_process(s_jpeg, &cfg, in, px * 3, out, out_cap, &len) == ESP_OK && len > 0;
        if (ok) {
            j->out = heap_caps_malloc(len, PSRAM);
            ok = j->out != NULL;
            if (ok) {
                memcpy(j->out, out, len);
                j->out_len = len;
            }
        }
    }
    free(in);
    free(out);
    if (!ok) snprintf(j->error, sizeof(j->error), "the JPEG encoder couldn't make it");
    return ok;
}

// ---------------------------------------------------------------- drawing, on its own task

static void finish(JSContext *ctx, void *arg)
{
    job_t *j = arg;
    if (j->out) {
        JSValue bytes = JS_NewUint8ArrayCopy(ctx, j->out, j->out_len);
        JSValue r = JS_Call(ctx, j->funcs[0], JS_UNDEFINED, 1, &bytes);
        JS_FreeValue(ctx, r);
        JS_FreeValue(ctx, bytes);
    } else {
        JSValue e = JS_NewError(ctx);
        JS_SetPropertyStr(ctx, e, "message", JS_NewString(ctx, j->error[0] ? j->error : "couldn't draw the picture"));
        JSValue r = JS_Call(ctx, j->funcs[1], JS_UNDEFINED, 1, &e);
        JS_FreeValue(ctx, r);
        JS_FreeValue(ctx, e);
    }
    JS_FreeValue(ctx, j->funcs[0]);
    JS_FreeValue(ctx, j->funcs[1]);
    heap_caps_free(j->out);
    heap_caps_free(j->svg);
    free(j);
}

static bool start_engine(job_t *j)
{
    if (s_ready) return true;
    if (tvg_engine_init(0) != TVG_RESULT_SUCCESS) {
        snprintf(j->error, sizeof(j->error), "the renderer didn't start");
        return false;
    }
    for (size_t i = 0; i < sizeof(FONTS) / sizeof(FONTS[0]); i++) {
        if (tvg_font_load_data(FONTS[i].name, (const char *)FONTS[i].start, FONTS[i].end - FONTS[i].start, "ttf", false) != TVG_RESULT_SUCCESS)
            ESP_LOGW(TAG, "couldn't load %s", FONTS[i].name);
    }
    s_ready = true;
    return true;
}

static void draw(job_t *j)
{
    if (!start_engine(j)) return;
    Tvg_Paint pic = tvg_picture_new();
    if (tvg_picture_load_data(pic, j->svg, j->svg_len, "svg", NULL, false) != TVG_RESULT_SUCCESS) {
        tvg_paint_rel(pic);
        snprintf(j->error, sizeof(j->error), "the renderer couldn't read the SVG");
        return;
    }
    float w = 0, h = 0;
    tvg_picture_get_size(pic, &w, &h);
    j->width = (int)ceilf(w);
    j->height = (int)ceilf(h);
    if (j->width < 1 || j->height < 1 || j->width > MAX_SIDE || j->height > MAX_SIDE) {
        tvg_paint_rel(pic);
        snprintf(j->error, sizeof(j->error), "a picture %dx%d is too big", j->width, j->height);
        return;
    }
    size_t px = (size_t)j->width * j->height;
    uint32_t *buf = heap_caps_calloc(px, 4, PSRAM);
    Tvg_Canvas canvas = buf ? tvg_swcanvas_create(TVG_ENGINE_OPTION_DEFAULT) : NULL;
    if (!canvas) {
        heap_caps_free(buf);
        tvg_paint_rel(pic);
        snprintf(j->error, sizeof(j->error), "no memory for a %dx%d picture", j->width, j->height);
        return;
    }
    // Un-premultiplied R, G, B, A in memory, as resvg gives.
    tvg_swcanvas_set_target(canvas, buf, j->width, j->width, j->height, TVG_COLORSPACE_ABGR8888S);
    Tvg_Paint bg = tvg_shape_new();
    tvg_shape_append_rect(bg, 0, 0, j->width, j->height, 0, 0, true);
    tvg_shape_set_fill_color(bg, j->bg[0], j->bg[1], j->bg[2], 255);
    tvg_canvas_add(canvas, bg);
    tvg_canvas_add(canvas, pic);
    bool drawn = tvg_canvas_draw(canvas, true) == TVG_RESULT_SUCCESS && tvg_canvas_sync(canvas) == TVG_RESULT_SUCCESS;
    tvg_canvas_destroy(canvas);
    if (!drawn) snprintf(j->error, sizeof(j->error), "the renderer couldn't draw it");
    else if (j->format == FMT_PNG) encode_png(j, (const uint8_t *)buf);
    else if (j->format == FMT_BMP) encode_bmp(j, (const uint8_t *)buf);
    else encode_jpg(j, (const uint8_t *)buf);
    heap_caps_free(buf);
}

static void render_job(void *arg)
{
    job_t *j = arg;
    int64_t t0 = esp_timer_get_time();
    draw(j);
    ESP_LOGD(TAG, "%dx%d in %lld ms", j->width, j->height, (esp_timer_get_time() - t0) / 1000);
    while (!js_host_post(finish, j)) vTaskDelay(pdMS_TO_TICKS(50));
}

// Every picture is drawn on one thread that stays. ThorVG keeps a memory pool for each thread it draws on until it's
// shut down, so a new thread for each picture left one behind every time (a screen's picture a minute ran the board
// out of memory in hours). A pthread, with a good stack (its SVG parser recurses), in PSRAM: drawing never writes the
// flash, and the internal RAM is for what needs it (the card's and the network's DMA).
#define WORK_MAX 16

typedef struct {
    void (*run)(void *arg);
    void *arg;
} work_t;

static QueueHandle_t s_work;
static pthread_once_t s_work_once = PTHREAD_ONCE_INIT;

static void *worker(void *arg)
{
    work_t w;
    for (;;) {
        if (xQueueReceive(s_work, &w, portMAX_DELAY) != pdTRUE) continue;
        // ThorVG makes thousands of small allocations, which malloc() puts in internal RAM: drawing would take nearly
        // all of it. Every allocation prefers PSRAM while a picture is drawn.
        heap_caps_malloc_extmem_enable(0);
        w.run(w.arg);
        heap_caps_malloc_extmem_enable(CONFIG_SPIRAM_MALLOC_ALWAYSINTERNAL);
    }
    return NULL;
}

static void start_worker(void)
{
    QueueHandle_t q = xQueueCreate(WORK_MAX, sizeof(work_t));
    if (!q) return;
    s_work = q;
    esp_pthread_cfg_t cfg = esp_pthread_get_default_config();
    cfg.stack_size = 32 * 1024;
    cfg.stack_alloc_caps = MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT;
    cfg.prio = 2;
    cfg.thread_name = "pictures";
    esp_pthread_set_cfg(&cfg);
    pthread_t thread;
    if (pthread_create(&thread, NULL, worker, NULL) != 0) {
        ESP_LOGE(TAG, "no thread to draw pictures on");
        s_work = NULL;
        vQueueDelete(q);
        return;
    }
    pthread_detach(thread);
}

/** Hands `run` to the drawing thread (started by whichever needs it first: the screen draws its icons before JavaScript starts). */
static bool post_work(void (*run)(void *), void *arg, TickType_t wait)
{
    pthread_once(&s_work_once, start_worker);
    work_t w = {run, arg};
    return s_work && xQueueSend(s_work, &w, wait) == pdTRUE;
}

// ---------------------------------------------------------------- the board's own screen

typedef struct {
    pictures_svg_t *jobs;
    int n;
    bool ok;
    SemaphoreHandle_t done;
} svg_batch_t;

static bool draw_svg(pictures_svg_t *s)
{
    Tvg_Paint pic = tvg_picture_new();
    if (tvg_picture_load_data(pic, s->svg, strlen(s->svg), "svg", NULL, false) != TVG_RESULT_SUCCESS ||
        tvg_picture_set_size(pic, s->w, s->h) != TVG_RESULT_SUCCESS) {
        tvg_paint_rel(pic);
        return false;
    }
    Tvg_Canvas canvas = tvg_swcanvas_create(TVG_ENGINE_OPTION_DEFAULT);
    if (!canvas) {
        tvg_paint_rel(pic);
        return false;
    }
    memset(s->out, 0, (size_t)s->w * s->h * 4);
    // ARGB in a uint32_t is B, G, R, A in memory, as LVGL's ARGB8888; not premultiplied, as LVGL blends it.
    tvg_swcanvas_set_target(canvas, s->out, s->w, s->w, s->h, TVG_COLORSPACE_ARGB8888S);
    tvg_canvas_add(canvas, pic);
    bool ok = tvg_canvas_draw(canvas, true) == TVG_RESULT_SUCCESS && tvg_canvas_sync(canvas) == TVG_RESULT_SUCCESS;
    tvg_canvas_destroy(canvas);
    return ok;
}

static void svg_job(void *arg)
{
    svg_batch_t *b = arg;
    job_t engine = {0};
    b->ok = start_engine(&engine);
    for (int i = 0; b->ok && i < b->n; i++) b->ok = draw_svg(&b->jobs[i]);
    xSemaphoreGive(b->done);
}

bool pictures_draw_svgs(pictures_svg_t *jobs, int n)
{
    svg_batch_t b = {.jobs = jobs, .n = n, .done = xSemaphoreCreateBinary()};
    if (!b.done) return false;
    bool ok = post_work(svg_job, &b, portMAX_DELAY) && xSemaphoreTake(b.done, portMAX_DELAY) == pdTRUE && b.ok;
    vSemaphoreDelete(b.done);
    return ok;
}

// ---------------------------------------------------------------- JavaScript's side

static int hexval(char c) { return c >= '0' && c <= '9' ? c - '0' : (c | 32) >= 'a' && (c | 32) <= 'f' ? (c | 32) - 'a' + 10 : -1; }

/** render(svg, format, background "#rrggbb"): a promise for the picture's bytes. */
static JSValue js_render(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    size_t len;
    const char *svg = JS_ToCStringLen(ctx, &len, argv[0]);
    const char *fmt = JS_ToCString(ctx, argv[1]);
    const char *bg = JS_ToCString(ctx, argv[2]);
    job_t *j = calloc(1, sizeof(*j));
    JSValue p = JS_EXCEPTION;
    if (!svg || !fmt || !bg || !j) goto out;
    j->svg = heap_caps_malloc(len + 1, PSRAM);
    if (!j->svg) goto out;
    memcpy(j->svg, svg, len + 1);
    j->svg_len = len;
    j->format = !strcmp(fmt, "png") ? FMT_PNG : !strcmp(fmt, "bmp") ? FMT_BMP : FMT_JPG;
    if (bg[0] == '#' && strlen(bg) == 7)
        for (int i = 0; i < 3; i++) j->bg[i] = (uint8_t)(hexval(bg[1 + i * 2]) * 16 + hexval(bg[2 + i * 2]));
    p = JS_NewPromiseCapability(ctx, j->funcs);
    if (JS_IsException(p)) goto out;
    if (!post_work(render_job, j, 0)) {
        JS_FreeValue(ctx, j->funcs[0]);
        JS_FreeValue(ctx, j->funcs[1]);
        JS_FreeValue(ctx, p);
        p = JS_ThrowInternalError(ctx, "too many pictures being drawn: try again in a moment");
        goto out;
    }
    j = NULL;
out:
    if (j) {
        heap_caps_free(j->svg);
        free(j);
    }
    JS_FreeCString(ctx, svg);
    JS_FreeCString(ctx, fmt);
    JS_FreeCString(ctx, bg);
    return p;
}

/** fonts(): the TrueType files, in FONT_FILES order (views of the firmware, for measuring text). */
static JSValue js_fonts(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    JSValue list = JS_NewArray(ctx);
    for (uint32_t i = 0; i < sizeof(FONTS) / sizeof(FONTS[0]); i++)
        JS_SetPropertyUint32(ctx, list, i, JS_NewUint8Array(ctx, (uint8_t *)FONTS[i].start, FONTS[i].end - FONTS[i].start, NULL, NULL, false));
    return list;
}

static const JSCFunctionListEntry FUNCS[] = {
    JS_CFUNC_DEF("render", 3, js_render),
    JS_CFUNC_DEF("fonts", 0, js_fonts),
};

void js_pictures_install(JSContext *ctx)
{
    JSValue global = JS_GetGlobalObject(ctx);
    JSValue o = JS_NewObject(ctx);
    JS_SetPropertyFunctionList(ctx, o, FUNCS, sizeof(FUNCS) / sizeof(FUNCS[0]));
    JS_SetPropertyStr(ctx, global, "__pictures", o);
    JS_FreeValue(ctx, global);
}

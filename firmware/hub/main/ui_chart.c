// A device's sparkline, drawn as the web app's (src/web/app/components/Sparkline.tsx): the reading as a line in the
// device's colour over an area fading out below it, and the temperature as a faint dashed line. Drawn into an
// ARGB8888 buffer when the readings change, so moving a card only copies it.
#include <math.h>
#include <stdlib.h>
#include <string.h>
#include "esp_heap_caps.h"
#include "ui_internal.h"

typedef struct {
    float x, y, s;  // s: the length of the line up to here (for dashes)
} pt_t;

static const uint8_t BAYER[4][4] = {{0, 8, 2, 10}, {12, 4, 14, 6}, {3, 11, 1, 9}, {15, 7, 13, 5}};

/** The points of a series, in pixels: runs between gaps, readings marked to skip left out. Returns how many. */
static int points(const int16_t *v, int n, int w, int h, float inset, pt_t *out, int *run_start, int *runs)
{
    int k = 0;
    *runs = 0;
    bool open = false;
    for (int i = 0; i < n; i++) {
        if (v[i] == CHART_SKIP) continue;
        if (v[i] == CHART_GAP) {
            open = false;
            continue;
        }
        if (!open) {
            run_start[(*runs)++] = k;
            open = true;
        }
        out[k].x = inset + (float)i * (w - 1 - 2 * inset) / (n > 1 ? n - 1 : 1);
        out[k].y = inset + (1000 - v[i]) * (h - 1 - 2 * inset) / 1000.0f;
        out[k].s = 0;
        k++;
    }
    run_start[*runs] = k;
    return k;
}

/** The line's coverage of each pixel, as the most any of its segments gives it (so joins aren't drawn twice). */
static void stroke(uint8_t *cov, int w, int h, const pt_t *p, int from, int to, float width, float dash, float gap)
{
    float r = width / 2;
    float s = 0;
    for (int i = from; i + 1 < to; i++) {
        float ax = p[i].x, ay = p[i].y, dx = p[i + 1].x - ax, dy = p[i + 1].y - ay;
        float len2 = dx * dx + dy * dy, len = sqrtf(len2);
        int x0 = (int)floorf(fminf(ax, ax + dx) - r - 1), x1 = (int)ceilf(fmaxf(ax, ax + dx) + r + 1);
        int y0 = (int)floorf(fminf(ay, ay + dy) - r - 1), y1 = (int)ceilf(fmaxf(ay, ay + dy) + r + 1);
        x0 = x0 < 0 ? 0 : x0;
        y0 = y0 < 0 ? 0 : y0;
        x1 = x1 > w - 1 ? w - 1 : x1;
        y1 = y1 > h - 1 ? h - 1 : y1;
        for (int y = y0; y <= y1; y++)
            for (int x = x0; x <= x1; x++) {
                float px = x + 0.5f - ax, py = y + 0.5f - ay;
                float t = len2 > 0 ? (px * dx + py * dy) / len2 : 0;
                t = t < 0 ? 0 : t > 1 ? 1 : t;
                float ex = px - t * dx, ey = py - t * dy;
                float c = r + 0.5f - sqrtf(ex * ex + ey * ey);
                if (c <= 0) continue;
                if (dash > 0 && fmodf(s + t * len, dash + gap) >= dash) continue;
                uint8_t v = (uint8_t)(c >= 1 ? 255 : c * 255);
                if (v > cov[y * w + x]) cov[y * w + x] = v;
            }
        s += len;
    }
}

/** A colour over a pixel (B, G, R, A, not premultiplied) at `sa` (0 to 1). */
static inline void over(uint8_t *d, lv_color_t color, float sa)
{
    float da = d[3] / 255.0f;
    float oa = sa + da * (1 - sa);
    if (oa <= 0) return;
    float k = da * (1 - sa);
    d[0] = (uint8_t)lroundf((color.blue * sa + d[0] * k) / oa);
    d[1] = (uint8_t)lroundf((color.green * sa + d[1] * k) / oa);
    d[2] = (uint8_t)lroundf((color.red * sa + d[2] * k) / oa);
    d[3] = (uint8_t)lroundf(oa * 255);
}

/** Puts a colour over the buffer where `cov` says, at `opa` (0 to 1). */
static void paint(lv_draw_buf_t *buf, const uint8_t *cov, lv_color_t color, float opa)
{
    int w = buf->header.w, h = buf->header.h;
    for (int y = 0; y < h; y++) {
        uint8_t *row = buf->data + y * buf->header.stride;
        for (int x = 0; x < w; x++)
            if (cov[y * w + x]) over(row + x * 4, color, cov[y * w + x] / 255.0f * opa);
    }
}

/** The area under the line: the colour at 35% at the line's highest point, fading to nothing at the bottom. */
static void area(lv_draw_buf_t *buf, const pt_t *p, const int *run_start, int runs, lv_color_t color)
{
    int w = buf->header.w, h = buf->header.h;
    float top = h;
    for (int i = 0; i < run_start[runs]; i++) top = fminf(top, p[i].y);
    if (top >= h - 1) return;
    for (int r = 0; r < runs; r++) {
        int a = run_start[r], b = run_start[r + 1];
        if (b - a < 2) continue;
        int k = a;
        for (int x = (int)ceilf(p[a].x - 0.5f); x <= (int)floorf(p[b - 1].x - 0.5f) && x < w; x++) {
            if (x < 0) continue;
            float cx = x + 0.5f;
            while (k + 2 < b && p[k + 1].x < cx) k++;
            float t = (cx - p[k].x) / fmaxf(p[k + 1].x - p[k].x, 1e-3f);
            float yl = p[k].y + (p[k + 1].y - p[k].y) * (t < 0 ? 0 : t > 1 ? 1 : t);
            for (int y = (int)floorf(yl); y < h; y++) {
                if (y < 0) continue;
                float cover = y + 1 - yl;
                cover = cover > 1 ? 1 : cover;
                float g = 0.35f * (1 - (y + 0.5f - top) / (h - top));
                float a8 = g * cover * 255 + ((BAYER[y & 3][x & 3] + 0.5f) / 16 - 0.5f) * 8;
                if (a8 <= 0) continue;
                over(buf->data + y * buf->header.stride + x * 4, color, (a8 > 255 ? 255 : a8) / 255.0f);
            }
        }
    }
}

void chart_draw(lv_draw_buf_t *buf, const ui_card_t *c, lv_color_t color, float line_w)
{
    int w = buf->header.w, h = buf->header.h;
    for (int y = 0; y < h; y++) memset(buf->data + y * buf->header.stride, 0, w * 4);
    pt_t *p = malloc(sizeof(pt_t) * UI_CHART_POINTS);
    int *run_start = malloc(sizeof(int) * (UI_CHART_POINTS + 1));
    uint8_t *cov = heap_caps_calloc(1, (size_t)w * h, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!p || !run_start || !cov) goto out;
    float inset = line_w / 2 + 1;
    int runs;
    // The temperature, behind: --series-temp at 45%, dashed.
    if (points(c->chart_second, c->n_second, w, h, inset, p, run_start, &runs) > 1) {
        for (int r = 0; r < runs; r++) stroke(cov, w, h, p, run_start[r], run_start[r + 1], line_w * 0.6f, line_w * 2, line_w * 1.6f);
        paint(buf, cov, C(COL_TEMP), 0.45f);
        memset(cov, 0, (size_t)w * h);
    }
    if (points(c->chart_main, c->n_main, w, h, inset, p, run_start, &runs) > 1) {
        area(buf, p, run_start, runs, color);
        for (int r = 0; r < runs; r++) stroke(cov, w, h, p, run_start[r], run_start[r + 1], line_w, 0, 0);
        paint(buf, cov, color, 1);
    }
out:
    free(p);
    free(run_start);
    heap_caps_free(cov);
}

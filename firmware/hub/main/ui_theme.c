// The screen's look, as the web app's: its palettes dark or light (ui_palettes.c, made from its CSS), Inter, its icons
// and logo, the ambient glow behind everything, the cards' glow in their device's colour, and the pieces the views
// are made of. See ui_internal.h.
#include <math.h>
#include <stdlib.h>
#include <string.h>
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "pictures.h"
#include "ui_internal.h"

static const char *TAG = "ui";

// The fonts the firmware has for pictures (main/CMakeLists.txt embeds them).
extern const uint8_t inter_400_start[] asm("_binary_Inter_Regular_ttf_start");
extern const uint8_t inter_400_end[] asm("_binary_Inter_Regular_ttf_end");
extern const uint8_t inter_600_start[] asm("_binary_Inter_SemiBold_ttf_start");
extern const uint8_t inter_600_end[] asm("_binary_Inter_SemiBold_ttf_end");
extern const uint8_t inter_700_start[] asm("_binary_Inter_Bold_ttf_start");
extern const uint8_t inter_700_end[] asm("_binary_Inter_Bold_ttf_end");
extern const uint8_t inter_800_start[] asm("_binary_Inter_ExtraBold_ttf_start");
extern const uint8_t inter_800_end[] asm("_binary_Inter_ExtraBold_ttf_end");

// js/ui-assets.mjs
extern const char *const UI_ICON_SVG[];
extern const size_t UI_ICON_COUNT;
extern const char UI_LOGO_SVG[];

static const struct {
    int weight, px;
} FONTS[F_COUNT] = {
    [F_CAPS] = {700, 12},   [F_SMALL] = {600, 14},  [F_BODY] = {600, 17},   [F_BODY_L] = {600, 20},
    [F_NAME] = {700, 20},   [F_NAME_M] = {700, 24}, [F_TITLE] = {700, 28},  [F_NAME_L] = {700, 30},
    [F_STAT] = {700, 24},   [F_TEMP_S] = {700, 24}, [F_TEMP_L] = {700, 46}, [F_UNIT_S] = {600, 16},
    [F_UNIT_L] = {600, 26}, [F_READ_S] = {800, 34}, [F_READ_MS] = {800, 44}, [F_READ_M] = {800, 54},
    [F_READ_LS] = {800, 88}, [F_READ_L] = {800, 112},
};
static const int ICON_PX[IS_COUNT] = {16, 20, 24, 32};

static lv_font_t *s_fonts[F_COUNT];
static lv_draw_buf_t *s_icons[IC_COUNT][IS_COUNT];
static lv_draw_buf_t *s_logo_s, *s_logo_l;
static lv_draw_buf_t *s_bg;

const ui_palette_t *g_pal = &UI_PALETTES[0][0];

// A 4x4 ordered dither: RGB565 bands smooth gradients (the glows) without it.
static const uint8_t BAYER[4][4] = {{0, 8, 2, 10}, {12, 4, 14, 6}, {3, 11, 1, 9}, {15, 7, 13, 5}};
static inline float dither(int x, int y) { return (BAYER[y & 3][x & 3] + 0.5f) / 16.0f - 0.5f; }

const lv_font_t *ui_font(font_id_t f) { return s_fonts[f] ? s_fonts[f] : &lv_font_montserrat_20; }

static void load_fonts(void)
{
    for (int i = 0; i < F_COUNT; i++) {
        const uint8_t *start = FONTS[i].weight == 400 ? inter_400_start
                               : FONTS[i].weight == 600 ? inter_600_start
                               : FONTS[i].weight == 700 ? inter_700_start
                                                        : inter_800_start;
        const uint8_t *end = FONTS[i].weight == 400 ? inter_400_end
                             : FONTS[i].weight == 600 ? inter_600_end
                             : FONTS[i].weight == 700 ? inter_700_end
                                                      : inter_800_end;
        // The big readings have few glyphs; the rest keep more of theirs.
        s_fonts[i] = lv_tiny_ttf_create_data_ex(start, end - start, FONTS[i].px, LV_FONT_KERNING_NORMAL, FONTS[i].px > 40 ? 24 : 96);
        // LVGL's own symbols (the keyboard's) come from Montserrat.
        if (s_fonts[i]) s_fonts[i]->fallback = FONTS[i].px < 18 ? &lv_font_montserrat_14 : &lv_font_montserrat_20;
        else ESP_LOGW(TAG, "font %d px didn't load", FONTS[i].px);
    }
}

// ---------------------------------------------------------------- icons and the logo, drawn once by ThorVG

static void load_pictures(void)
{
    int n = IC_COUNT * IS_COUNT + 2;
    pictures_svg_t *jobs = calloc(n, sizeof(*jobs));
    size_t px = 0;
    for (int i = 0; i < IS_COUNT; i++) px += (size_t)IC_COUNT * ICON_PX[i] * ICON_PX[i];
    px += 40 * 40 + 96 * 96;
    uint32_t *argb = heap_caps_malloc(px * 4, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!jobs || !argb || UI_ICON_COUNT != IC_COUNT) {
        ESP_LOGE(TAG, "no icons (memory, or %d of %d)", (int)UI_ICON_COUNT, IC_COUNT);
        free(jobs);
        heap_caps_free(argb);
        return;
    }
    uint32_t *at = argb;
    int k = 0;
    for (int i = 0; i < IC_COUNT; i++)
        for (int s = 0; s < IS_COUNT; s++) {
            jobs[k++] = (pictures_svg_t){.svg = UI_ICON_SVG[i], .w = ICON_PX[s], .h = ICON_PX[s], .out = at};
            at += ICON_PX[s] * ICON_PX[s];
        }
    jobs[k++] = (pictures_svg_t){.svg = UI_LOGO_SVG, .w = 40, .h = 40, .out = at};
    at += 40 * 40;
    jobs[k++] = (pictures_svg_t){.svg = UI_LOGO_SVG, .w = 96, .h = 96, .out = at};
    if (!pictures_draw_svgs(jobs, n)) ESP_LOGW(TAG, "some icons couldn't be drawn");
    k = 0;
    for (int i = 0; i < IC_COUNT; i++)
        for (int s = 0; s < IS_COUNT; s++, k++) {
            int side = ICON_PX[s];
            lv_draw_buf_t *b = lv_draw_buf_create(side, side, LV_COLOR_FORMAT_A8, 0);
            if (!b) continue;
            for (int y = 0; y < side; y++)
                for (int x = 0; x < side; x++) b->data[y * b->header.stride + x] = jobs[k].out[y * side + x] >> 24;
            s_icons[i][s] = b;
        }
    for (int l = 0; l < 2; l++, k++) {
        int side = jobs[k].w;
        lv_draw_buf_t *b = lv_draw_buf_create(side, side, LV_COLOR_FORMAT_ARGB8888, 0);
        if (!b) continue;
        for (int y = 0; y < side; y++) memcpy(b->data + y * b->header.stride, jobs[k].out + y * side, side * 4);
        if (l == 0) s_logo_s = b;
        else s_logo_l = b;
    }
    heap_caps_free(argb);
    free(jobs);
}

lv_obj_t *ui_icon(lv_obj_t *parent, icon_t icon, icon_size_t size, lv_color_t color)
{
    lv_obj_t *img = lv_image_create(parent);
    lv_obj_set_size(img, ICON_PX[size], ICON_PX[size]);
    lv_obj_set_style_image_recolor(img, color, 0);
    lv_obj_set_style_image_recolor_opa(img, LV_OPA_COVER, 0);
    ui_icon_set(img, icon, size);
    return img;
}

void ui_icon_set(lv_obj_t *img, icon_t icon, icon_size_t size)
{
    if (s_icons[icon][size]) lv_image_set_src(img, s_icons[icon][size]);
}

const void *ui_logo(int size) { return size > 60 ? (const void *)s_logo_l : (const void *)s_logo_s; }

const void *ui_background(void) { return s_bg; }

// ---------------------------------------------------------------- the ambient glow (the web's .ambient)

typedef struct {
    float cx, cy, rx, ry;
    int i;  // its --bg-glow
} glow_t;

static void draw_background(void)
{
    if (!s_bg) s_bg = lv_draw_buf_create(UI_W, UI_H, LV_COLOR_FORMAT_RGB565, 0);
    if (!s_bg) return;
    // radial-gradient(60rem 40rem at 8% -10%, --bg-glow-1, transparent 60%), and the others: the last one listed first.
    const glow_t glows[] = {
        {0.50f * UI_W, 1.20f * UI_H, 640, 480, 2},
        {1.05f * UI_W, 0.10f * UI_H, 800, 640, 1},
        {0.08f * UI_W, -0.10f * UI_H, 960, 640, 0},
    };
    float base[3] = {(g_pal->bg >> 16) & 255, (g_pal->bg >> 8) & 255, g_pal->bg & 255}, col[3][3];
    for (int i = 0; i < 3; i++) {
        col[i][0] = (g_pal->glow[i] >> 16) & 255;
        col[i][1] = (g_pal->glow[i] >> 8) & 255;
        col[i][2] = g_pal->glow[i] & 255;
    }
    for (int y = 0; y < UI_H; y++) {
        uint16_t *row = (uint16_t *)(s_bg->data + y * s_bg->header.stride);
        for (int x = 0; x < UI_W; x++) {
            float r = base[0], g = base[1], b = base[2];
            for (size_t i = 0; i < sizeof(glows) / sizeof(glows[0]); i++) {
                const glow_t *o = &glows[i];
                float dx = (x + 0.5f - o->cx) / o->rx, dy = (y + 0.5f - o->cy) / o->ry;
                float t = sqrtf(dx * dx + dy * dy) / 0.6f;
                if (t >= 1) continue;
                float a = g_pal->glow_a[o->i] * (1 - t);
                r += (col[o->i][0] - r) * a;
                g += (col[o->i][1] - g) * a;
                b += (col[o->i][2] - b) * a;
            }
            float d = dither(x, y);
            int r5 = (int)floorf(r * 31 / 255 + 0.5f + d), g6 = (int)floorf(g * 63 / 255 + 0.5f + d), b5 = (int)floorf(b * 31 / 255 + 0.5f + d);
            r5 = r5 < 0 ? 0 : r5 > 31 ? 31 : r5;
            g6 = g6 < 0 ? 0 : g6 > 63 ? 63 : g6;
            b5 = b5 < 0 ? 0 : b5 > 31 ? 31 : b5;
            row[x] = (uint16_t)(r5 << 11 | g6 << 5 | b5);
        }
    }
}

// ---------------------------------------------------------------- a card's glow (the web's .kiosk-tile::before)

#define GLOWS 10
static struct {
    int w, h, radius;
    lv_draw_buf_t *buf;
} s_glows[GLOWS];

const void *ui_glow(int w, int h, int radius)
{
    for (int i = 0; i < GLOWS; i++)
        if (s_glows[i].buf && s_glows[i].w == w && s_glows[i].h == h && s_glows[i].radius == radius) return s_glows[i].buf;
    // radial-gradient(70% 55% at 100% 0%, pill 26%, transparent 72%): it reaches half way across, 40% down.
    int gw = (int)ceilf(w * 0.504f), gh = (int)ceilf(h * 0.396f);
    lv_draw_buf_t *b = lv_draw_buf_create(gw, gh, LV_COLOR_FORMAT_A8, 0);
    if (!b) return NULL;
    float rx = 0.7f * w, ry = 0.55f * h;
    for (int y = 0; y < gh; y++)
        for (int x = 0; x < gw; x++) {
            float cx = w - gw + x + 0.5f, cy = y + 0.5f;
            float dx = (w - cx) / rx, dy = cy / ry;
            float a = 0.26f * (1 - sqrtf(dx * dx + dy * dy) / 0.72f);
            // The card's rounded corner: nothing outside it.
            if (cx > w - radius && cy < radius) {
                float ox = cx - (w - radius), oy = radius - cy;
                float cover = radius - sqrtf(ox * ox + oy * oy) + 0.5f;
                a *= cover < 0 ? 0 : cover > 1 ? 1 : cover;
            }
            int v = a > 0 ? (int)lroundf(a * 255 + dither(x, y) * 10) : 0;
            b->data[y * b->header.stride + x] = (uint8_t)(v < 0 ? 0 : v > 255 ? 255 : v);
        }
    int slot = 0;
    for (int i = 0; i < GLOWS; i++)
        if (!s_glows[i].buf) {
            slot = i;
            break;
        }
    if (s_glows[slot].buf) lv_draw_buf_destroy(s_glows[slot].buf);  // full: sizes come and go with the views
    s_glows[slot].w = w;
    s_glows[slot].h = h;
    s_glows[slot].radius = radius;
    s_glows[slot].buf = b;
    return b;
}

// ---------------------------------------------------------------- the accent, dithered

#define ACCENTS 16
static struct {
    int w, h;
    const ui_palette_t *pal;
    lv_draw_buf_t *buf;
} s_accents[ACCENTS];

static const void *accent_image(int w, int h)
{
    if (w <= 0 || h <= 0) return NULL;
    int slot = -1;
    for (int i = 0; i < ACCENTS; i++) {
        if (s_accents[i].buf && s_accents[i].pal == g_pal && s_accents[i].w == w && s_accents[i].h == h) return s_accents[i].buf;
        // Free, or another theme's (everything's been built again since: nothing shows it).
        if (slot < 0 && (!s_accents[i].buf || s_accents[i].pal != g_pal)) slot = i;
    }
    if (slot < 0) return NULL;
    lv_draw_buf_t *b = lv_draw_buf_create(w, h, LV_COLOR_FORMAT_ARGB8888, 0);
    if (!b) return NULL;
    const uint32_t *stop = g_pal->accent;
    const uint8_t *at = g_pal->accent_at;
    // linear-gradient(135deg, ...): along the diagonal, the line's length taking in both corners.
    float len = (w + h) * 0.7071f, r = h / 2.0f;
    for (int y = 0; y < h; y++) {
        uint8_t *row = b->data + y * b->header.stride;
        for (int x = 0; x < w; x++) {
            float t = (((x + 0.5f) - w / 2.0f) * 0.7071f + ((y + 0.5f) - h / 2.0f) * 0.7071f) / len * 100 + 50;
            int k = 0;
            while (k < 2 && t > at[k + 1]) k++;
            float f = at[k + 1] > at[k] ? (t - at[k]) / (at[k + 1] - at[k]) : 1;
            f = f < 0 ? 0 : f > 1 ? 1 : f;
            // LVGL drops the low bits going to RGB565: a step's worth of ordered noise first, so they average out.
            float d = (BAYER[y & 3][x & 3] + 0.5f) / 16.0f;
            for (int c = 0; c < 3; c++) {
                int shift = 16 - 8 * c, from = (stop[k] >> shift) & 255, to = (stop[k + 1] >> shift) & 255;
                int v = (int)(from + (to - from) * f + d * (c == 1 ? 4 : 8));
                row[x * 4 + 2 - c] = (uint8_t)(v > 255 ? 255 : v);
            }
            // The pill's round ends.
            float cx = x + 0.5f < r ? r : x + 0.5f > w - r ? w - r : x + 0.5f;
            float dx = x + 0.5f - cx, dy = y + 0.5f - r;
            float cover = r - sqrtf(dx * dx + dy * dy) + 0.5f;
            row[x * 4 + 3] = (uint8_t)(cover <= 0 ? 0 : cover >= 1 ? 255 : cover * 255);
        }
    }
    if (s_accents[slot].buf) lv_draw_buf_destroy(s_accents[slot].buf);
    s_accents[slot].w = w;
    s_accents[slot].h = h;
    s_accents[slot].pal = g_pal;
    s_accents[slot].buf = b;
    return b;
}

static void accent_fit(lv_obj_t *obj)
{
    const void *img = accent_image(lv_obj_get_width(obj), lv_obj_get_height(obj));
    lv_obj_set_style_bg_image_src(obj, img, 0);
    // Without one (no memory), LVGL's own gradient.
    lv_obj_set_style_bg_opa(obj, img ? LV_OPA_TRANSP : LV_OPA_COVER, 0);
}

static void accent_sized(lv_event_t *e) { accent_fit(lv_event_get_current_target_obj(e)); }

void ui_accent(lv_obj_t *obj)
{
    lv_obj_set_style_bg_color(obj, C(COL_ACCENT_A), 0);
    lv_obj_set_style_bg_grad_color(obj, C(COL_ACCENT_B), 0);
    lv_obj_set_style_bg_grad_dir(obj, LV_GRAD_DIR_HOR, 0);
    lv_obj_add_event_cb(obj, accent_sized, LV_EVENT_SIZE_CHANGED, NULL);
    accent_fit(obj);
}

// ---------------------------------------------------------------- start

void ui_theme_init(void)
{
    int64_t t0 = esp_timer_get_time();
    load_fonts();
    load_pictures();
    ui_theme_apply();
    ESP_LOGI(TAG, "theme ready in %lld ms", (esp_timer_get_time() - t0) / 1000);
}

void ui_theme_apply(void)
{
    g_pal = &UI_PALETTES[g_prefs.palette % UI_PALETTE_COUNT][g_prefs.light ? 1 : 0];
    draw_background();
    lv_obj_t *scr = lv_screen_active();
    lv_obj_set_style_bg_color(scr, C(COL_BG), 0);
    lv_obj_set_style_bg_opa(scr, LV_OPA_COVER, 0);
    if (s_bg) {
        lv_obj_t *bg = lv_image_create(scr);
        lv_image_set_src(bg, s_bg);
        lv_obj_set_pos(bg, 0, 0);
        lv_obj_set_clickable(bg, false);
    }
}

// ---------------------------------------------------------------- pieces

lv_obj_t *ui_box(lv_obj_t *parent)
{
    lv_obj_t *o = lv_obj_create(parent);
    lv_obj_remove_style_all(o);
    lv_obj_set_clickable(o, false);
    lv_obj_set_scrollable(o, false);
    lv_obj_set_event_bubble(o, true);
    lv_obj_set_size(o, LV_SIZE_CONTENT, LV_SIZE_CONTENT);
    return o;
}

lv_obj_t *ui_label(lv_obj_t *parent, font_id_t f, uint32_t color, const char *text)
{
    lv_obj_t *l = lv_label_create(parent);
    lv_obj_set_style_text_font(l, ui_font(f), 0);
    lv_obj_set_style_text_color(l, C(color), 0);
    lv_label_set_text(l, text ? text : "");
    return l;
}

bool ui_label_text(lv_obj_t *label, const char *text)
{
    // Setting the same text again would still redraw it.
    if (!strcmp(lv_label_get_text(label), text)) return false;
    lv_label_set_text(label, text);
    return true;
}

void ui_one_line(lv_obj_t *label)
{
    lv_label_set_long_mode(label, LV_LABEL_LONG_MODE_DOTS);
    lv_obj_set_height(label, lv_font_get_line_height(lv_obj_get_style_text_font(label, 0)));
}

lv_obj_t *ui_card(lv_obj_t *parent, int radius)
{
    lv_obj_t *c = ui_box(parent);
    lv_obj_set_style_bg_color(c, C(COL_SURFACE), 0);
    lv_obj_set_style_bg_opa(c, OPA_SURFACE, 0);
    lv_obj_set_style_border_color(c, C(COL_BORDER), 0);
    lv_obj_set_style_border_opa(c, OPA_BORDER, 0);
    lv_obj_set_style_border_width(c, 1, 0);
    lv_obj_set_style_border_post(c, true, 0);
    lv_obj_set_style_radius(c, radius, 0);
    return c;
}

static void press_style(lv_obj_t *b)
{
    lv_obj_set_style_bg_color(b, C(COL_SURFACE3), LV_STATE_PRESSED);
    lv_obj_set_style_bg_opa(b, LV_OPA_COVER, LV_STATE_PRESSED);
}

lv_obj_t *ui_button(lv_obj_t *parent, int icon, const char *text, bool primary, lv_event_cb_t cb, void *data)
{
    lv_obj_t *b = ui_box(parent);
    lv_obj_set_clickable(b, true);
    lv_obj_set_event_bubble(b, false);
    lv_obj_set_style_radius(b, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_min_height(b, 52, 0);
    lv_obj_set_style_pad_hor(b, 22, 0);
    lv_obj_set_style_pad_ver(b, 12, 0);
    lv_obj_set_style_pad_column(b, 8, 0);
    lv_obj_set_flex_flow(b, LV_FLEX_FLOW_ROW);
    lv_obj_set_flex_align(b, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    lv_obj_set_style_bg_opa(b, LV_OPA_COVER, 0);
    if (primary) {
        ui_accent(b);
        // Pressed: a step darker, flat.
        lv_obj_set_style_bg_color(b, C(COL_PRESSED), LV_STATE_PRESSED);
        lv_obj_set_style_bg_grad_dir(b, LV_GRAD_DIR_NONE, LV_STATE_PRESSED);
        lv_obj_set_style_bg_opa(b, LV_OPA_COVER, LV_STATE_PRESSED);
        lv_obj_set_style_bg_image_opa(b, LV_OPA_TRANSP, LV_STATE_PRESSED);
        lv_obj_set_style_opa(b, LV_OPA_60, LV_STATE_DISABLED);
    } else {
        lv_obj_set_style_bg_color(b, C(COL_SURFACE2), 0);
        lv_obj_set_style_bg_opa(b, OPA_SURFACE2, 0);
        lv_obj_set_style_border_color(b, C(COL_BORDER), 0);
        lv_obj_set_style_border_opa(b, OPA_BORDER_STRONG, 0);
        lv_obj_set_style_border_width(b, 1, 0);
        press_style(b);
    }
    if (icon >= 0) ui_icon(b, (icon_t)icon, IS_20, C(primary ? COL_ON_ACCENT : COL_TEXT));
    if (text) ui_label(b, F_BODY, primary ? COL_ON_ACCENT : COL_TEXT, text);
    if (cb) lv_obj_add_event_cb(b, cb, LV_EVENT_CLICKED, data);
    return b;
}

lv_obj_t *ui_icon_button(lv_obj_t *parent, icon_t icon, lv_event_cb_t cb, void *data)
{
    lv_obj_t *b = ui_box(parent);
    lv_obj_set_clickable(b, true);
    lv_obj_set_event_bubble(b, false);
    lv_obj_set_size(b, 48, 48);
    lv_obj_set_style_radius(b, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_bg_color(b, C(COL_SURFACE2), 0);
    lv_obj_set_style_bg_opa(b, OPA_SURFACE2, 0);
    lv_obj_set_style_border_color(b, C(COL_BORDER), 0);
    lv_obj_set_style_border_opa(b, OPA_BORDER_STRONG, 0);
    lv_obj_set_style_border_width(b, 1, 0);
    press_style(b);
    // A finger is bigger than the button.
    lv_obj_set_ext_click_area(b, 8);
    lv_obj_t *i = ui_icon(b, icon, IS_24, C(COL_TEXT));
    lv_obj_center(i);
    if (cb) lv_obj_add_event_cb(b, cb, LV_EVENT_CLICKED, data);
    return b;
}

// The segmented control: a thumb (the accent) slides to the segment picked.
#define SEG_MAX 6

static void seg_place(lv_obj_t *seg, bool animate)
{
    int on = (int)(intptr_t)lv_obj_get_user_data(seg);
    lv_obj_t *thumb = lv_obj_get_child(seg, 0);
    lv_obj_t *pick = lv_obj_get_child(seg, on + 1);
    if (!thumb || !pick) return;
    lv_obj_update_layout(seg);
    int32_t x = lv_obj_get_x(pick), w = lv_obj_get_width(pick);
    lv_obj_set_size(thumb, w, lv_obj_get_height(pick));
    lv_obj_set_y(thumb, lv_obj_get_y(pick));
    if (animate) ui_anim(thumb, ui_set_x, lv_obj_get_x(thumb), x, 260, 0, NULL);
    else lv_obj_set_x(thumb, x);
    for (uint32_t i = 1; i < lv_obj_get_child_count(seg); i++) {
        lv_obj_t *l = lv_obj_get_child(lv_obj_get_child(seg, i), 0);
        lv_obj_set_style_text_color(l, C((int)i - 1 == on ? COL_ON_ACCENT : COL_MUTED), 0);
    }
}

static void seg_clicked(lv_event_t *e)
{
    lv_obj_t *b = lv_event_get_current_target_obj(e);
    lv_obj_t *seg = lv_obj_get_parent(b);
    int i = (int)lv_obj_get_index(b) - 1;
    if (i == (int)(intptr_t)lv_obj_get_user_data(seg)) return;
    lv_obj_set_user_data(seg, (void *)(intptr_t)i);
    seg_place(seg, true);
    lv_obj_send_event(seg, LV_EVENT_VALUE_CHANGED, NULL);
}

static void seg_sized(lv_event_t *e) { seg_place(lv_event_get_current_target_obj(e), false); }

lv_obj_t *ui_segmented(lv_obj_t *parent, const char *const *labels, int n, int on, lv_event_cb_t cb)
{
    lv_obj_t *seg = ui_box(parent);
    lv_obj_set_event_bubble(seg, false);
    lv_obj_set_size(seg, LV_PCT(100), LV_SIZE_CONTENT);
    lv_obj_set_style_radius(seg, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_bg_color(seg, C(COL_SURFACE2), 0);
    lv_obj_set_style_bg_opa(seg, OPA_SURFACE2, 0);
    lv_obj_set_style_border_color(seg, C(COL_BORDER), 0);
    lv_obj_set_style_border_opa(seg, OPA_BORDER, 0);
    lv_obj_set_style_border_width(seg, 1, 0);
    lv_obj_set_style_pad_all(seg, 4, 0);
    lv_obj_set_style_pad_column(seg, 2, 0);
    lv_obj_set_flex_flow(seg, LV_FLEX_FLOW_ROW);
    lv_obj_t *thumb = ui_box(seg);
    lv_obj_set_ignore_layout(thumb, true);
    lv_obj_set_style_radius(thumb, LV_RADIUS_CIRCLE, 0);
    ui_accent(thumb);
    for (int i = 0; i < n && i < SEG_MAX; i++) {
        lv_obj_t *b = ui_box(seg);
        lv_obj_set_clickable(b, true);
        lv_obj_set_event_bubble(b, false);
        lv_obj_set_flex_grow(b, 1);
        lv_obj_set_height(b, 44);
        lv_obj_set_ext_click_area(b, 4);
        lv_obj_t *l = ui_label(b, F_SMALL, COL_MUTED, labels[i]);
        lv_obj_center(l);
        lv_obj_add_event_cb(b, seg_clicked, LV_EVENT_CLICKED, NULL);
    }
    lv_obj_set_user_data(seg, (void *)(intptr_t)on);
    lv_obj_add_event_cb(seg, seg_sized, LV_EVENT_SIZE_CHANGED, NULL);
    if (cb) lv_obj_add_event_cb(seg, cb, LV_EVENT_VALUE_CHANGED, NULL);
    return seg;
}

int ui_segmented_get(lv_obj_t *seg) { return (int)(intptr_t)lv_obj_get_user_data(seg); }

void ui_segmented_set(lv_obj_t *seg, int on)
{
    // Straight there: it's set before a picture of it is taken.
    lv_obj_set_user_data(seg, (void *)(intptr_t)on);
    seg_place(seg, false);
}

lv_obj_t *ui_dot(lv_obj_t *parent, bool on)
{
    lv_obj_t *d = ui_box(parent);
    lv_obj_set_size(d, 10, 10);
    lv_obj_set_style_radius(d, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_bg_opa(d, LV_OPA_COVER, 0);
    lv_obj_set_style_shadow_color(d, C(COL_SUCCESS), 0);
    lv_obj_set_style_shadow_opa(d, LV_OPA_70, 0);
    ui_dot_set(d, on);
    return d;
}

void ui_dot_set(lv_obj_t *dot, bool on)
{
    lv_obj_set_style_bg_color(dot, C(on ? COL_SUCCESS : COL_FAINT), 0);
    lv_obj_set_style_shadow_width(dot, on ? 12 : 0, 0);
}

void ui_baseline(lv_obj_t *small, const lv_font_t *big)
{
    const lv_font_t *f = lv_obj_get_style_text_font(small, 0);
    lv_obj_set_style_translate_y(small, -(big->base_line - f->base_line), 0);
}

void ui_hide(lv_obj_t *obj, bool hidden)
{
    if (lv_obj_is_hidden(obj) != hidden) lv_obj_set_hidden(obj, hidden);
}

static void flatten(lv_obj_t *obj, lv_color_t under)
{
    lv_opa_t opa = lv_obj_get_style_bg_opa(obj, LV_PART_MAIN);
    if (opa > LV_OPA_TRANSP) {
        // Over a gradient, what shows through isn't one colour: left as it is.
        if (lv_obj_get_style_bg_grad_dir(obj, LV_PART_MAIN) != LV_GRAD_DIR_NONE) return;
        lv_color_t c = lv_obj_get_style_bg_color(obj, LV_PART_MAIN);
        if (opa < LV_OPA_MAX) {
            c = lv_color_mix(c, under, opa);
            lv_obj_set_style_bg_color(obj, c, LV_PART_MAIN);
            lv_obj_set_style_bg_opa(obj, LV_OPA_COVER, LV_PART_MAIN);
        }
        under = c;
    }
    uint32_t n = lv_obj_get_child_count(obj);
    for (uint32_t i = 0; i < n; i++) flatten(lv_obj_get_child(obj, i), under);
}

void ui_flatten(lv_obj_t *obj, lv_color_t under) { flatten(obj, under); }

// ---------------------------------------------------------------- steps: the Wi-Fi and the hub's set-up

lv_obj_t *ui_view(void)
{
    lv_obj_t *v = ui_box(lv_screen_active());
    lv_obj_set_size(v, UI_W, UI_H);
    lv_obj_set_style_pad_all(v, UI_PAD, 0);
    lv_obj_set_style_pad_row(v, 12, 0);
    lv_obj_set_flex_flow(v, LV_FLEX_FLOW_COLUMN);
    ui_backdrop(v, 0, 0);
    ui_hide(v, true);
    return v;
}

lv_obj_t *ui_header(lv_obj_t *parent, lv_event_cb_t back, const char *text, lv_obj_t **title)
{
    lv_obj_t *h = ui_box(parent);
    lv_obj_set_width(h, LV_PCT(100));
    lv_obj_set_flex_flow(h, LV_FLEX_FLOW_ROW);
    lv_obj_set_flex_align(h, LV_FLEX_ALIGN_START, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    lv_obj_set_style_pad_column(h, 14, 0);
    lv_obj_set_style_min_height(h, 60, 0);
    lv_obj_set_style_pad_ver(h, 6, 0);
    if (back) ui_icon_button(h, IC_LEFT, back, NULL);
    lv_obj_t *t = ui_label(h, F_TITLE, COL_TEXT, text);
    ui_one_line(t);
    lv_obj_set_flex_grow(t, 1);
    if (title) *title = t;
    return h;
}

static void field_focused(lv_event_t *e)
{
    lv_obj_t *kb = lv_event_get_user_data(e);
    if (kb) lv_keyboard_set_textarea(kb, lv_event_get_target_obj(e));
}

lv_obj_t *ui_field(lv_obj_t *parent, const char *placeholder, int max, lv_obj_t *kb)
{
    lv_obj_t *ta = lv_textarea_create(parent);
    lv_textarea_set_one_line(ta, true);
    lv_textarea_set_placeholder_text(ta, placeholder);
    lv_textarea_set_max_length(ta, max);
    lv_obj_set_scrollbar_mode(ta, LV_SCROLLBAR_MODE_OFF);
    lv_obj_set_width(ta, LV_PCT(100));
    lv_obj_set_style_text_font(ta, ui_font(F_BODY_L), 0);
    lv_obj_set_style_text_color(ta, C(COL_TEXT), 0);
    lv_obj_set_style_bg_color(ta, C(COL_SURFACE2), 0);
    lv_obj_set_style_bg_opa(ta, OPA_SURFACE2, 0);
    lv_obj_set_style_radius(ta, RADIUS, 0);
    lv_obj_set_style_border_width(ta, 1, 0);
    lv_obj_set_style_border_color(ta, C(COL_BORDER), 0);
    lv_obj_set_style_border_opa(ta, OPA_BORDER_STRONG, 0);
    lv_obj_set_style_border_color(ta, C(COL_VIOLET2), LV_STATE_FOCUSED);
    lv_obj_set_style_border_opa(ta, LV_OPA_COVER, LV_STATE_FOCUSED);
    lv_obj_set_style_border_width(ta, 2, LV_STATE_FOCUSED);
    lv_obj_set_style_pad_hor(ta, 16, 0);
    lv_obj_set_style_pad_ver(ta, 14, 0);
    lv_obj_set_style_text_color(ta, C(COL_FAINT), LV_PART_TEXTAREA_PLACEHOLDER);
    lv_obj_set_style_bg_color(ta, C(COL_VIOLET2), LV_PART_CURSOR);
    lv_obj_add_event_cb(ta, field_focused, LV_EVENT_FOCUSED, kb);
    return ta;
}

lv_obj_t *ui_keyboard(lv_obj_t *parent, lv_event_cb_t ready)
{
    lv_obj_t *kb = lv_keyboard_create(parent);
    lv_obj_set_floating(kb, true);
    lv_obj_set_size(kb, UI_W, 340);
    lv_obj_align(kb, LV_ALIGN_BOTTOM_MID, 0, UI_PAD);
    lv_obj_set_style_text_font(kb, ui_font(F_BODY_L), 0);
    // Keys a step off the keyboard: lighter in the dark, white on grey in the light.
    lv_color_t under = g_pal->light ? lv_color_mix(C(COL_SURFACE3), C(COL_BG), OPA_SURFACE3) : C(COL_SURFACE_SOLID);
    lv_color_t keys = g_pal->light ? C(COL_SURFACE_SOLID) : C(COL_SURFACE2);
    lv_obj_set_style_bg_color(kb, under, 0);
    lv_obj_set_style_bg_opa(kb, LV_OPA_COVER, 0);
    lv_obj_set_style_border_width(kb, 0, 0);
    lv_obj_set_style_radius(kb, 0, 0);
    lv_obj_set_style_pad_all(kb, 6, 0);
    lv_obj_set_style_pad_gap(kb, 6, 0);
    lv_obj_set_style_radius(kb, 10, LV_PART_ITEMS);
    lv_obj_set_style_bg_color(kb, keys, LV_PART_ITEMS);
    lv_obj_set_style_bg_opa(kb, LV_OPA_COVER, LV_PART_ITEMS);
    lv_obj_set_style_bg_color(kb, lv_color_mix(keys, under, 128), LV_PART_ITEMS | LV_STATE_CHECKED);
    lv_obj_set_style_bg_color(kb, C(COL_VIOLET), LV_PART_ITEMS | LV_STATE_PRESSED);
    lv_obj_set_style_text_color(kb, C(COL_TEXT), LV_PART_ITEMS);
    lv_obj_set_style_text_color(kb, C(COL_TEXT), LV_PART_ITEMS | LV_STATE_CHECKED);
    lv_obj_set_style_text_color(kb, C(COL_ON_ACCENT), LV_PART_ITEMS | LV_STATE_PRESSED);
    lv_obj_set_style_border_width(kb, 0, LV_PART_ITEMS);
    lv_obj_set_style_shadow_width(kb, 0, LV_PART_ITEMS);
    if (ready) lv_obj_add_event_cb(kb, ready, LV_EVENT_READY, NULL);
    return kb;
}

lv_obj_t *ui_list_row(lv_obj_t *list, icon_t icon, uint32_t icon_color, const char *text, lv_event_cb_t cb, void *data)
{
    lv_obj_t *r = ui_box(list);
    lv_obj_set_clickable(r, true);
    lv_obj_set_width(r, LV_PCT(100));
    lv_obj_set_style_pad_hor(r, 18, 0);
    lv_obj_set_style_pad_ver(r, 16, 0);
    lv_obj_set_style_pad_column(r, 14, 0);
    lv_obj_set_flex_flow(r, LV_FLEX_FLOW_ROW);
    lv_obj_set_flex_align(r, LV_FLEX_ALIGN_START, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    lv_obj_set_style_bg_color(r, C(COL_SURFACE3), LV_STATE_PRESSED);
    lv_obj_set_style_bg_opa(r, LV_OPA_COVER, LV_STATE_PRESSED);
    lv_obj_set_style_border_color(r, C(COL_BORDER), 0);
    lv_obj_set_style_border_opa(r, OPA_BORDER, 0);
    lv_obj_set_style_border_width(r, 1, 0);
    lv_obj_set_style_border_side(r, LV_BORDER_SIDE_BOTTOM, 0);
    if ((int)icon >= 0) ui_icon(r, icon, IS_24, C(icon_color));
    lv_obj_t *name = ui_label(r, F_BODY_L, COL_TEXT, text);
    ui_one_line(name);
    lv_obj_set_flex_grow(name, 1);
    if (cb) lv_obj_add_event_cb(r, cb, LV_EVENT_CLICKED, data);
    return r;
}

lv_obj_t *ui_list(lv_obj_t *parent)
{
    lv_obj_t *l = ui_card(parent, RADIUS_L);
    lv_obj_set_scrollable(l, true);
    lv_obj_set_scroll_elastic(l, true);
    lv_obj_set_scroll_momentum(l, true);
    lv_obj_set_event_bubble(l, false);
    lv_obj_set_scroll_dir(l, LV_DIR_VER);
    lv_obj_set_scrollbar_mode(l, LV_SCROLLBAR_MODE_OFF);
    lv_obj_set_width(l, LV_PCT(100));
    lv_obj_set_flex_grow(l, 1);
    lv_obj_set_flex_flow(l, LV_FLEX_FLOW_COLUMN);
    return l;
}

// ---------------------------------------------------------------- motion

void ui_set_x(void *obj, int32_t v) { lv_obj_set_x(obj, v); }
void ui_set_opa(void *obj, int32_t v) { lv_obj_set_style_opa(obj, (lv_opa_t)v, 0); }
static void set_translate_y(void *obj, int32_t v) { lv_obj_set_style_translate_y(obj, v, 0); }

void ui_anim(void *var, ui_anim_cb_t exec, int32_t from, int32_t to, uint32_t ms, uint32_t delay, lv_anim_completed_cb_t done)
{
    lv_anim_delete(var, (lv_anim_exec_xcb_t)exec);
    lv_anim_t a;
    lv_anim_init(&a);
    lv_anim_set_var(&a, var);
    lv_anim_set_exec_cb(&a, (lv_anim_exec_xcb_t)exec);
    lv_anim_set_values(&a, from, to);
    lv_anim_set_duration(&a, ms);
    lv_anim_set_delay(&a, delay);
    lv_anim_set_path_cb(&a, lv_anim_path_custom_bezier3);
    lv_anim_set_bezier3_param(&a, LV_BEZIER_VAL_FLOAT(0.2), LV_BEZIER_VAL_FLOAT(0.8), LV_BEZIER_VAL_FLOAT(0.2), LV_BEZIER_VAL_FLOAT(1));
    if (done) lv_anim_set_completed_cb(&a, done);
    if (delay) exec(var, from);
    lv_anim_start(&a);
}

void ui_enter(lv_obj_t *obj, uint32_t ms, int dy)
{
    ui_anim(obj, ui_set_opa, 0, 255, ms, 0, NULL);
    if (dy) ui_anim(obj, set_translate_y, dy, 0, ms, 0, NULL);
}

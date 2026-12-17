// The board's own screen: see ui.h. This part holds it together: the top bar, what JavaScript sends, the pages
// turning by themselves, and the screen's settings.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include "cJSON.h"
#include "display.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "net.h"
#include "nvs.h"
#include "setup.h"
#include "ui.h"
#include "ui_internal.h"

static const char *TAG = "ui";

#define PSRAM (MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT)
// After a touch the pages stay put this long at least (someone's reading them).
#define TOUCH_PAUSE_MS 30000

ui_card_t *g_cards;
int g_n_cards;
ui_hub_t g_hub;
ui_prefs_t g_prefs = {.view = VIEW_FOCUS, .rotate = 20, .range = RANGE_AUTO};
const uint8_t UI_ROTATE[UI_ROTATE_COUNT] = {0, 10, 20, 30, 60};

static ui_card_t *s_next;
static int s_next_n;
static bool s_pending, s_dash_shown;
static volatile uint32_t s_serial;
static int64_t s_turned_us;

static struct {
    lv_obj_t *dash, *top, *name, *clock, *status, *wifi, *bt, *demo, *view_btn, *view_icon, *area, *dots, *blind;
} T;

static const icon_t VIEW_ICONS[VIEW_COUNT] = {IC_TV, IC_GRID, IC_ROWS};

// ---------------------------------------------------------------- settings

static void prefs_load(void)
{
    nvs_handle_t h;
    if (nvs_open("display", NVS_READONLY, &h) != ESP_OK) return;
    uint8_t v;
    if (nvs_get_u8(h, "view", &v) == ESP_OK && v < VIEW_COUNT) g_prefs.view = v;
    if (nvs_get_u8(h, "rotate", &v) == ESP_OK)
        for (int i = 0; i < UI_ROTATE_COUNT; i++)
            if (UI_ROTATE[i] == v) g_prefs.rotate = v;
    if (nvs_get_u8(h, "range", &v) == ESP_OK && v < RANGE_COUNT) g_prefs.range = v;
    if (nvs_get_u8(h, "demo", &v) == ESP_OK) g_prefs.demo = v != 0;
    if (nvs_get_u8(h, "palette", &v) == ESP_OK && v < UI_PALETTE_COUNT) g_prefs.palette = v;
    if (nvs_get_u8(h, "light", &v) == ESP_OK) g_prefs.light = v != 0;
    nvs_close(h);
}

static void prefs_save(void)
{
    nvs_handle_t h;
    if (nvs_open("display", NVS_READWRITE, &h) != ESP_OK) return;
    nvs_set_u8(h, "view", g_prefs.view);
    nvs_set_u8(h, "rotate", g_prefs.rotate);
    nvs_set_u8(h, "range", g_prefs.range);
    nvs_set_u8(h, "demo", g_prefs.demo);
    nvs_set_u8(h, "palette", g_prefs.palette);
    nvs_set_u8(h, "light", g_prefs.light);
    nvs_commit(h);
    nvs_close(h);
}

void ui_prefs_set(const ui_prefs_t *p)
{
    bool view = p->view != g_prefs.view, range = p->range != g_prefs.range, demo = p->demo != g_prefs.demo;
    if (!view && !range && !demo && p->rotate == g_prefs.rotate) return;
    g_prefs = *p;
    prefs_save();
    // The charts cover another time, or other devices: JavaScript sends them again straight away.
    if (range || demo) s_serial++;
    if (view) views_reset(true);
    if (view || demo) ui_topbar_refresh();
    s_turned_us = esp_timer_get_time();
}

void ui_set_view(ui_view_t v)
{
    ui_prefs_t p = g_prefs;
    p.view = v;
    ui_prefs_set(&p);
}

void ui_prefs_json(char *out, size_t len)
{
    static const char *const VIEWS[] = {"focus", "grid", "list"};
    static const char *const RANGES[] = {"auto", "24h", "7d"};
    ui_prefs_t p = g_prefs;
    snprintf(out, len, "{\"view\":\"%s\",\"rotate\":%d,\"range\":\"%s\",\"serial\":%lu,\"demo\":%s}", VIEWS[p.view % VIEW_COUNT],
             p.rotate, RANGES[p.range % RANGE_COUNT], (unsigned long)s_serial, p.demo ? "true" : "false");
}

uint32_t ui_idle_ms(void) { return (uint32_t)((esp_timer_get_time() - display_touched_us()) / 1000); }

// ---------------------------------------------------------------- the top bar

static void open_sheet(lv_event_t *e) { sheet_open(); }
static void open_views(lv_event_t *e) { viewmenu_open(T.view_btn); }

void ui_topbar_refresh(void)
{
    ui_icon_set(T.view_icon, VIEW_ICONS[g_prefs.view % VIEW_COUNT], IS_24);
    ui_label_text(T.name, g_hub.name[0] ? g_hub.name : "BrewHooker");
    // In demo mode it says so, where the hub's Wi-Fi and Bluetooth are (they're in the sheet still).
    ui_hide(T.status, g_prefs.demo);
    ui_hide(T.demo, !g_prefs.demo);
}

static void build_topbar(void)
{
    T.top = ui_box(T.dash);
    lv_obj_set_size(T.top, UI_W, UI_TOP);
    lv_obj_set_style_pad_hor(T.top, UI_PAD, 0);
    lv_obj_set_style_pad_column(T.top, 10, 0);
    lv_obj_set_flex_flow(T.top, LV_FLEX_FLOW_ROW);
    lv_obj_set_flex_align(T.top, LV_FLEX_ALIGN_START, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    lv_obj_t *logo = lv_image_create(T.top);
    lv_image_set_src(logo, ui_logo(40));
    T.name = ui_label(T.top, F_NAME_M, COL_VIOLET_LIGHT, "BrewHooker");
    ui_one_line(T.name);
    lv_obj_set_flex_grow(T.name, 1);
    T.clock = ui_label(T.top, F_NAME, COL_MUTED, "");
    T.status = ui_box(T.top);
    lv_obj_set_flex_flow(T.status, LV_FLEX_FLOW_ROW);
    lv_obj_set_style_pad_column(T.status, 6, 0);
    lv_obj_set_style_pad_hor(T.status, 4, 0);
    T.wifi = ui_icon(T.status, IC_WIFI, IS_20, C(COL_MUTED));
    T.bt = ui_icon(T.status, IC_BLUETOOTH, IS_20, C(COL_MUTED));
    T.demo = ui_label(T.top, F_SMALL, COL_ON_ACCENT, "Demo");
    lv_obj_set_style_radius(T.demo, LV_RADIUS_CIRCLE, 0);
    ui_accent(T.demo);
    lv_obj_set_style_pad_hor(T.demo, 10, 0);
    lv_obj_set_style_pad_ver(T.demo, 4, 0);
    T.view_btn = ui_icon_button(T.top, IC_TV, open_views, NULL);
    T.view_icon = lv_obj_get_child(T.view_btn, 0);
    ui_icon_button(T.top, IC_SLIDERS, open_sheet, NULL);
}

static void every_second(lv_timer_t *t)
{
    time_t now = time(NULL);
    struct tm tm;
    localtime_r(&now, &tm);
    char hhmm[8] = "";
    // Not until the clock's been set from the network.
    if (tm.tm_year >= 120) strftime(hhmm, sizeof(hhmm), "%H:%M", &tm);
    ui_label_text(T.clock, hhmm);
    bool on = net_wifi_connected();
    ui_icon_set(T.wifi, on ? IC_WIFI : IC_WIFI_OFF, IS_20);
    lv_obj_set_style_image_recolor(T.wifi, C(on ? COL_MUTED : COL_WARNING), 0);
    lv_obj_set_style_image_recolor(T.bt, C(g_hub.known && g_hub.ble_on ? COL_MUTED : COL_FAINT), 0);
    lv_obj_set_style_image_opa(T.bt, g_hub.known && g_hub.ble_on ? LV_OPA_COVER : LV_OPA_50, 0);
    wifi_poll();
    wizard_poll();
    sheet_refresh();
}

// ---------------------------------------------------------------- the dashboard

static void build_dashboard(void)
{
    memset(&T, 0, sizeof(T));
    T.dash = ui_box(lv_screen_active());
    lv_obj_set_size(T.dash, UI_W, UI_H);
    ui_backdrop(T.dash, 0, 0);
    build_topbar();
    T.area = ui_box(T.dash);
    lv_obj_set_pos(T.area, 0, UI_TOP);
    lv_obj_set_size(T.area, UI_W, UI_H - UI_TOP - UI_DOTS);
    T.dots = ui_box(T.dash);
    lv_obj_set_pos(T.dots, 0, UI_H - UI_DOTS);
    lv_obj_set_size(T.dots, UI_W, UI_DOTS);
    views_create(T.area, T.dots);
    // Opaque, over the dashboard while something covers it (ui_cover_dashboard).
    T.blind = ui_box(T.dash);
    lv_obj_set_style_bg_color(T.blind, C(COL_BG), 0);
    lv_obj_set_style_bg_opa(T.blind, LV_OPA_COVER, 0);
    lv_obj_set_hidden(T.blind, true);
}

void ui_cover_dashboard(int32_t y)
{
    if (!T.blind || (y < 0 && lv_obj_is_hidden(T.blind))) return;
    // Nothing on the screen changes: the cover is over it.
    lv_display_t *d = lv_display_get_default();
    lv_display_enable_invalidation(d, false);
    if (y >= 0) {
        lv_obj_set_pos(T.blind, 0, y);
        lv_obj_set_size(T.blind, UI_W, UI_H - y);
        lv_obj_move_foreground(T.blind);
    }
    lv_obj_set_hidden(T.blind, y < 0);
    lv_display_enable_invalidation(d, true);
}

void ui_show_dashboard(void)
{
    lv_obj_t *from = wifi_leave();
    lv_obj_t *step = wizard_leave();
    if (!from) from = step;
    if (!s_dash_shown) {
        s_dash_shown = true;
        views_reset(false);
    }
    ui_slide_views(T.dash, from, true, NULL);
    s_turned_us = esp_timer_get_time();
}

lv_obj_t *ui_dashboard_view(void) { return T.dash; }

bool ui_dashboard_covered(void)
{
    return lv_obj_is_hidden(T.dash) || detail_is_open() || sheet_is_open() || viewmenu_is_open() || display_composing();
}

/** Turns the page when it's time, and takes in what JavaScript sent once the pages are still. */
static void apply(void);

static void tick(lv_timer_t *t)
{
    if (s_pending && !views_busy()) apply();
    int64_t now = esp_timer_get_time();
    bool still = ui_dashboard_covered();
    if (still || !g_prefs.rotate || views_pages() < 2 || views_busy()) {
        if (still) s_turned_us = now;
        return;
    }
    uint32_t every = g_prefs.rotate * 1000u;
    if (ui_idle_ms() < (every > TOUCH_PAUSE_MS ? every : TOUCH_PAUSE_MS)) return;
    if ((now - s_turned_us) / 1000 < every) return;
    s_turned_us = now;
    views_next();
}

static void build(void)
{
    build_dashboard();
    sheet_create();
    wifi_create();
    wizard_create();
    ui_topbar_refresh();
    every_second(NULL);
}

void ui_start(void)
{
    prefs_load();
    g_cards = heap_caps_calloc(UI_MAX_CARDS, sizeof(ui_card_t), PSRAM);
    s_next = heap_caps_calloc(UI_MAX_CARDS, sizeof(ui_card_t), PSRAM);
    ui_theme_init();
    lv_obj_set_scrollable(lv_screen_active(), false);
    build();
    lv_timer_create(every_second, 1000, NULL);
    lv_timer_create(tick, 100, NULL);
    s_turned_us = esp_timer_get_time();
    // New, or reset: its set-up first.
    if (setup_needed()) {
        ui_hide(T.dash, true);
        wizard_open();
    } else {
        s_dash_shown = true;
        views_reset(true);
    }
}

// ---------------------------------------------------------------- the theme

static lv_timer_t *s_restyle;

/**
 * Everything built again in the theme (each object holds its own colours), from the sheet where it was picked: the
 * screen fades from how it was.
 */
static void restyle(lv_timer_t *t)
{
    s_restyle = NULL;
    bool sheet = sheet_is_open();
    int32_t scroll = sheet_scroll();
    bool fade = ui_fade_grab();
    lv_anim_delete_all();
    display_set_composer(NULL, NULL);
    ui_shot_forget();
    lv_obj_clean(lv_layer_top());
    lv_obj_clean(lv_screen_active());
    ui_theme_apply();
    build();
    if (s_dash_shown) views_reset(false);
    else ui_hide(T.dash, true);
    if (sheet) sheet_show(scroll);
    if (fade) ui_fade_in(360);
}

void ui_set_theme(uint8_t palette, bool light)
{
    if (palette == g_prefs.palette && light == g_prefs.light) return;
    g_prefs.palette = palette;
    g_prefs.light = light;
    prefs_save();
    // Once the control's shown what was picked (and not from inside its own event: it's about to go).
    if (s_restyle) lv_timer_reset(s_restyle);
    else {
        s_restyle = lv_timer_create(restyle, 220, NULL);
        lv_timer_set_repeat_count(s_restyle, 1);
    }
}

// ---------------------------------------------------------------- what JavaScript sends

static void copy_str(char *out, size_t len, const cJSON *o, const char *key)
{
    const cJSON *v = cJSON_GetObjectItemCaseSensitive(o, key);
    snprintf(out, len, "%s", cJSON_IsString(v) ? v->valuestring : "");
}

static bool get_bool(const cJSON *o, const char *key) { return cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(o, key)); }

static int copy_series(int16_t *out, const cJSON *arr)
{
    int n = 0;
    const cJSON *v;
    cJSON_ArrayForEach(v, arr)
    {
        if (n == UI_CHART_POINTS) break;
        out[n++] = cJSON_IsNumber(v) ? (int16_t)v->valueint : CHART_GAP;
    }
    return n;
}

static uint32_t hash(uint32_t h, const void *data, size_t len)
{
    const uint8_t *p = data;
    for (size_t i = 0; i < len; i++) h = (h ^ p[i]) * 16777619u;
    return h;
}

static void parse_card(ui_card_t *k, const cJSON *c)
{
    memset(k, 0, sizeof(*k));
    copy_str(k->id, sizeof(k->id), c, "id");
    copy_str(k->name, sizeof(k->name), c, "name");
    copy_str(k->head, sizeof(k->head), c, "head");
    copy_str(k->day, sizeof(k->day), c, "day");
    copy_str(k->big, sizeof(k->big), c, "big");
    copy_str(k->tail, sizeof(k->tail), c, "tail");
    copy_str(k->unit, sizeof(k->unit), c, "unit");
    copy_str(k->second, sizeof(k->second), c, "second");
    copy_str(k->warn, sizeof(k->warn), c, "warn");
    copy_str(k->seen, sizeof(k->seen), c, "seen");
    copy_str(k->range, sizeof(k->range), c, "range");
    char color[8];
    copy_str(color, sizeof(color), c, "color");
    k->color = color[0] == '#' ? strtoul(color + 1, NULL, 16) : COL_VIOLET2;
    char kind[16];
    copy_str(kind, sizeof(kind), c, "kind");
    k->kind = !strcmp(kind, "thermometer") ? KIND_THERMOMETER : !strcmp(kind, "keg") ? KIND_KEG : KIND_GRAVITY;
    k->online = get_bool(c, "online");
    const cJSON *s;
    cJSON_ArrayForEach(s, cJSON_GetObjectItemCaseSensitive(c, "stats"))
    {
        if (k->n_stats == UI_MAX_STATS) break;
        ui_stat_t *st = &k->stats[k->n_stats++];
        copy_str(st->label, sizeof(st->label), s, "l");
        copy_str(st->value, sizeof(st->value), s, "v");
        copy_str(st->small, sizeof(st->small), s, "s");
        st->low = get_bool(s, "low");
        st->dot = cJSON_HasObjectItem(s, "on");
        st->dot_on = get_bool(s, "on");
    }
    const cJSON *chart = cJSON_GetObjectItemCaseSensitive(c, "chart");
    k->n_main = copy_series(k->chart_main, cJSON_GetObjectItemCaseSensitive(chart, "main"));
    k->n_second = copy_series(k->chart_second, cJSON_GetObjectItemCaseSensitive(chart, "second"));
    uint32_t h = hash(2166136261u, k->chart_main, k->n_main * sizeof(int16_t));
    h = hash(h, &k->n_main, sizeof(k->n_main));
    k->chart_hash = hash(h, k->chart_second, k->n_second * sizeof(int16_t)) | 1;
    // Zeroed above, so the same card is the same bytes.
    k->hash = hash(2166136261u, k, sizeof(*k)) | 1;
}

static void apply(void)
{
    // The first devices fade in, as a new view does.
    static bool had;
    bool first = !had && s_next_n > 0;
    had = had || s_next_n > 0;
    s_pending = false;
    bool same = s_next_n == g_n_cards;
    for (int i = 0; same && i < s_next_n; i++) same = !strcmp(s_next[i].id, g_cards[i].id);
    ui_card_t *was = g_cards;
    g_cards = s_next;
    s_next = was;
    g_n_cards = s_next_n;
    if (same && s_dash_shown) views_refresh();
    else if (s_dash_shown) views_reset(first);
    ui_topbar_refresh();
}

void ui_update(const char *json)
{
    cJSON *root = cJSON_Parse(json);
    if (!root || !g_cards || !s_next) {
        ESP_LOGW(TAG, "couldn't read what to show");
        cJSON_Delete(root);
        return;
    }
    const cJSON *hub = cJSON_GetObjectItemCaseSensitive(root, "hub");
    if (cJSON_IsObject(hub)) {
        copy_str(g_hub.name, sizeof(g_hub.name), hub, "name");
        copy_str(g_hub.url, sizeof(g_hub.url), hub, "url");
        copy_str(g_hub.ip, sizeof(g_hub.ip), hub, "ip");
        copy_str(g_hub.ble, sizeof(g_hub.ble), hub, "ble");
        copy_str(g_hub.version, sizeof(g_hub.version), hub, "version");
        g_hub.ble_on = get_bool(hub, "bleOn");
        const cJSON *n = cJSON_GetObjectItemCaseSensitive(hub, "devices");
        g_hub.devices = cJSON_IsNumber(n) ? n->valueint : 0;
        g_hub.known = true;
    }
    // Into the spare list: the pages may be moving, so it's swapped in once they stop.
    int count = 0;
    const cJSON *c;
    cJSON_ArrayForEach(c, cJSON_GetObjectItemCaseSensitive(root, "cards"))
    {
        if (count == UI_MAX_CARDS) break;
        parse_card(&s_next[count++], c);
    }
    cJSON_Delete(root);
    s_next_n = count;
    s_pending = true;
    if (!views_busy()) apply();
}

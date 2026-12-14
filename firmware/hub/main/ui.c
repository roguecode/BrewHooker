// The board's own screen: see ui.h.
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "cJSON.h"
#include "display.h"
#include "esp_lvgl_port.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "lvgl.h"
#include "net.h"
#include "ui.h"

#define BG lv_color_hex(0x0f1419)
#define CARD lv_color_hex(0x1a222b)
#define TEXT lv_color_hex(0xe8eef3)
#define MUTED lv_color_hex(0x8a9aa8)
#define WARN lv_color_hex(0xf59e0b)
#define GOOD lv_color_hex(0x34d399)
#define TEMP lv_color_hex(0xfb923c)

#define MAX_CARDS 16
#define MAX_STATS 4
#define CHART_POINTS 96
#define ROTATE_MS 10000

typedef struct {
    char name[48], head[80], big[16], tail[16], unit[8], temp[24], warn[64], color[8];
    bool online;
    int n_stats;
    char stat_label[MAX_STATS][16], stat_value[MAX_STATS][32];
    int n_main, n_second;
    float main[CHART_POINTS], second[CHART_POINTS];
} card_t;

static struct {
    char name[48], url[80], ip[20], ble[64], version[24];
    int pills;
    bool known;
} s_hub;

static card_t *s_cards;
static int s_n_cards, s_page;

// Views and what's in them.
static lv_obj_t *s_tv, *s_hubv, *s_wifi, *s_pass;
static lv_obj_t *s_top_name, *s_top_wifi, *s_top_bt;
static lv_obj_t *s_card, *s_c_bar, *s_c_name, *s_c_head, *s_c_big, *s_c_tail, *s_c_unit, *s_c_second, *s_c_warn, *s_c_chart,
    *s_c_dots, *s_empty, *s_empty_url;
static lv_chart_series_t *s_ser_main, *s_ser_second;
static lv_obj_t *s_c_stat_label[MAX_STATS], *s_c_stat_value[MAX_STATS];
static lv_obj_t *s_h_qr, *s_h_url, *s_h_rows, *s_h_slider;
static lv_obj_t *s_w_title, *s_w_list, *s_w_status, *s_w_back;
static lv_obj_t *s_p_title, *s_p_ssid, *s_p_pass, *s_p_status, *s_p_kb, *s_p_connect;
static lv_timer_t *s_rotate;
static char s_join_ssid[33];
static bool s_first_run;

// ---------------------------------------------------------------- helpers

static lv_obj_t *label(lv_obj_t *parent, const lv_font_t *font, lv_color_t color, const char *text)
{
    lv_obj_t *l = lv_label_create(parent);
    lv_obj_set_style_text_font(l, font, 0);
    lv_obj_set_style_text_color(l, color, 0);
    lv_label_set_text(l, text);
    return l;
}

static lv_obj_t *view(void)
{
    lv_obj_t *v = lv_obj_create(lv_screen_active());
    lv_obj_remove_style_all(v);
    lv_obj_set_size(v, LV_PCT(100), LV_PCT(100));
    lv_obj_set_style_bg_color(v, BG, 0);
    lv_obj_set_style_bg_opa(v, LV_OPA_COVER, 0);
    lv_obj_set_style_pad_all(v, 16, 0);
    lv_obj_set_flex_flow(v, LV_FLEX_FLOW_COLUMN);
    lv_obj_set_style_pad_row(v, 10, 0);
    lv_obj_set_scroll_dir(v, LV_DIR_VER);
    lv_obj_add_flag(v, LV_OBJ_FLAG_HIDDEN);
    return v;
}

static lv_obj_t *button(lv_obj_t *parent, const char *text, lv_event_cb_t cb, void *data)
{
    lv_obj_t *b = lv_button_create(parent);
    lv_obj_set_style_bg_color(b, CARD, 0);
    lv_obj_set_style_border_color(b, MUTED, 0);
    lv_obj_set_style_border_width(b, 1, 0);
    lv_obj_set_style_shadow_width(b, 0, 0);
    lv_obj_set_style_pad_hor(b, 18, 0);
    lv_obj_set_style_pad_ver(b, 12, 0);
    lv_obj_t *l = label(b, &lv_font_montserrat_20, TEXT, text);
    lv_obj_center(l);
    lv_obj_add_event_cb(b, cb, LV_EVENT_CLICKED, data);
    return b;
}

static lv_obj_t *row(lv_obj_t *parent)
{
    lv_obj_t *r = lv_obj_create(parent);
    lv_obj_remove_style_all(r);
    lv_obj_set_width(r, LV_PCT(100));
    lv_obj_set_height(r, LV_SIZE_CONTENT);
    lv_obj_set_flex_flow(r, LV_FLEX_FLOW_ROW);
    lv_obj_set_flex_align(r, LV_FLEX_ALIGN_SPACE_BETWEEN, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    return r;
}

static lv_color_t color_of(const char *hex)
{
    return hex[0] == '#' ? lv_color_hex(strtoul(hex + 1, NULL, 16)) : lv_color_hex(0xa78bfa);
}

static void show(lv_obj_t *v)
{
    lv_obj_t *all[] = {s_tv, s_hubv, s_wifi, s_pass};
    for (size_t i = 0; i < sizeof(all) / sizeof(all[0]); i++) {
        if (all[i] == v) lv_obj_remove_flag(all[i], LV_OBJ_FLAG_HIDDEN);
        else lv_obj_add_flag(all[i], LV_OBJ_FLAG_HIDDEN);
    }
}

// ---------------------------------------------------------------- TV

static void draw_card(void)
{
    if (!s_n_cards) {
        lv_obj_add_flag(s_card, LV_OBJ_FLAG_HIDDEN);
        lv_obj_remove_flag(s_empty, LV_OBJ_FLAG_HIDDEN);
        lv_label_set_text_fmt(s_empty_url, "Add one in the app:\n%s", s_hub.url[0] ? s_hub.url : "(once the hub's on Wi-Fi)");
        lv_label_set_text(s_c_dots, "");
        return;
    }
    lv_obj_add_flag(s_empty, LV_OBJ_FLAG_HIDDEN);
    lv_obj_remove_flag(s_card, LV_OBJ_FLAG_HIDDEN);
    if (s_page >= s_n_cards) s_page = 0;
    const card_t *c = &s_cards[s_page];
    lv_color_t color = color_of(c->color);
    lv_obj_set_style_bg_color(s_c_bar, color, 0);
    lv_label_set_text(s_c_name, c->name);
    lv_label_set_text(s_c_head, c->head);
    lv_label_set_text(s_c_big, c->big);
    lv_label_set_text(s_c_tail, c->tail);
    lv_label_set_text(s_c_unit, c->unit);
    lv_label_set_text(s_c_second, c->temp);
    lv_label_set_text(s_c_warn, c->warn);
    if (c->warn[0]) lv_obj_remove_flag(s_c_warn, LV_OBJ_FLAG_HIDDEN);
    else lv_obj_add_flag(s_c_warn, LV_OBJ_FLAG_HIDDEN);
    for (int i = 0; i < MAX_STATS; i++) {
        bool on = i < c->n_stats;
        lv_label_set_text(s_c_stat_label[i], on ? c->stat_label[i] : "");
        lv_label_set_text(s_c_stat_value[i], on ? c->stat_value[i] : "");
    }
    // The chart: the reading (the card's colour) and the temperature behind it, each on its own scale.
    lv_chart_set_series_color(s_c_chart, s_ser_main, color);
    struct {
        lv_chart_series_t *ser;
        lv_chart_axis_t axis;
        const float *v;
        int n;
    } lines[2] = {{s_ser_main, LV_CHART_AXIS_PRIMARY_Y, c->main, c->n_main}, {s_ser_second, LV_CHART_AXIS_SECONDARY_Y, c->second, c->n_second}};
    for (int l = 0; l < 2; l++) {
        float lo = 1e9f, hi = -1e9f;
        for (int i = 0; i < lines[l].n; i++) {
            if (lines[l].v[i] != lines[l].v[i]) continue;  // NaN: nothing then
            if (lines[l].v[i] < lo) lo = lines[l].v[i];
            if (lines[l].v[i] > hi) hi = lines[l].v[i];
        }
        if (lo > hi) lo = hi = 0;
        float pad = (hi - lo) * 0.1f + 0.0005f;
        lo -= pad;
        hi += pad;
        lv_chart_set_axis_range(s_c_chart, lines[l].axis, 0, 1000);
        for (int i = 0; i < CHART_POINTS; i++) {
            float v = i < lines[l].n ? lines[l].v[i] : NAN;
            int32_t y = v != v ? LV_CHART_POINT_NONE : (int32_t)((v - lo) / (hi - lo) * 1000.0f);
            lv_chart_set_series_value_by_id(s_c_chart, lines[l].ser, i, y);
        }
    }
    lv_chart_refresh(s_c_chart);
    if (s_n_cards > 1) lv_label_set_text_fmt(s_c_dots, "%d / %d", s_page + 1, s_n_cards);
    else lv_label_set_text(s_c_dots, "");
}

static void rotate(lv_timer_t *t)
{
    if (s_n_cards > 1) {
        s_page = (s_page + 1) % s_n_cards;
        draw_card();
    }
}

static void on_gesture(lv_event_t *e)
{
    lv_dir_t dir = lv_indev_get_gesture_dir(lv_indev_active());
    if (!s_n_cards || (dir != LV_DIR_LEFT && dir != LV_DIR_RIGHT)) return;
    s_page = (s_page + (dir == LV_DIR_LEFT ? 1 : s_n_cards - 1)) % s_n_cards;
    draw_card();
    lv_timer_reset(s_rotate);
}

static void open_hub(lv_event_t *e);

static void build_tv(void)
{
    s_tv = view();
    lv_obj_add_event_cb(s_tv, on_gesture, LV_EVENT_GESTURE, NULL);
    lv_obj_remove_flag(s_tv, LV_OBJ_FLAG_SCROLLABLE);
    // Objects pass gestures to their parent by default: the swipes stop here.
    lv_obj_remove_flag(s_tv, LV_OBJ_FLAG_GESTURE_BUBBLE);

    lv_obj_t *top = row(s_tv);
    s_top_name = label(top, &lv_font_montserrat_20, MUTED, "RaptHooker");
    lv_obj_t *icons = row(top);
    lv_obj_set_width(icons, LV_SIZE_CONTENT);
    lv_obj_set_style_pad_column(icons, 14, 0);
    s_top_wifi = label(icons, &lv_font_montserrat_20, MUTED, LV_SYMBOL_WIFI);
    s_top_bt = label(icons, &lv_font_montserrat_20, MUTED, LV_SYMBOL_BLUETOOTH);
    lv_obj_t *gear = button(icons, LV_SYMBOL_SETTINGS, open_hub, NULL);
    lv_obj_set_style_pad_all(gear, 10, 0);

    s_card = lv_obj_create(s_tv);
    lv_obj_set_size(s_card, LV_PCT(100), LV_PCT(100));
    lv_obj_set_flex_grow(s_card, 1);
    lv_obj_set_style_bg_color(s_card, CARD, 0);
    lv_obj_set_style_border_width(s_card, 0, 0);
    lv_obj_set_style_radius(s_card, 16, 0);
    lv_obj_set_style_pad_all(s_card, 18, 0);
    lv_obj_set_flex_flow(s_card, LV_FLEX_FLOW_COLUMN);
    lv_obj_set_style_pad_row(s_card, 8, 0);
    lv_obj_remove_flag(s_card, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_add_flag(s_card, LV_OBJ_FLAG_EVENT_BUBBLE | LV_OBJ_FLAG_GESTURE_BUBBLE);

    s_c_bar = lv_obj_create(s_card);
    lv_obj_remove_style_all(s_c_bar);
    lv_obj_set_size(s_c_bar, 64, 6);
    lv_obj_set_style_radius(s_c_bar, 3, 0);
    lv_obj_set_style_bg_opa(s_c_bar, LV_OPA_COVER, 0);
    s_c_name = label(s_card, &lv_font_montserrat_28, TEXT, "");
    lv_label_set_long_mode(s_c_name, LV_LABEL_LONG_DOT);
    lv_obj_set_width(s_c_name, LV_PCT(100));
    s_c_head = label(s_card, &lv_font_montserrat_20, MUTED, "");
    lv_label_set_long_mode(s_c_head, LV_LABEL_LONG_DOT);
    lv_obj_set_width(s_c_head, LV_PCT(100));

    lv_obj_t *reading = row(s_card);
    lv_obj_set_flex_align(reading, LV_FLEX_ALIGN_START, LV_FLEX_ALIGN_END, LV_FLEX_ALIGN_END);
    lv_obj_set_style_pad_column(reading, 0, 0);
    s_c_big = label(reading, &lv_font_montserrat_48, TEXT, "");
    s_c_tail = label(reading, &lv_font_montserrat_28, TEXT, "");
    s_c_unit = label(reading, &lv_font_montserrat_20, MUTED, "");
    lv_obj_set_style_pad_left(s_c_unit, 10, 0);
    s_c_second = label(s_card, &lv_font_montserrat_28, TEMP, "");
    s_c_warn = label(s_card, &lv_font_montserrat_20, WARN, "");

    s_c_chart = lv_chart_create(s_card);
    lv_obj_set_width(s_c_chart, LV_PCT(100));
    lv_obj_set_flex_grow(s_c_chart, 1);
    lv_obj_set_style_bg_opa(s_c_chart, LV_OPA_TRANSP, 0);
    lv_obj_set_style_border_width(s_c_chart, 0, 0);
    lv_obj_set_style_line_color(s_c_chart, lv_color_hex(0x2a3540), LV_PART_MAIN);
    lv_obj_set_style_size(s_c_chart, 0, 0, LV_PART_INDICATOR);
    lv_obj_set_style_line_width(s_c_chart, 3, LV_PART_ITEMS);
    lv_chart_set_type(s_c_chart, LV_CHART_TYPE_LINE);
    lv_chart_set_point_count(s_c_chart, CHART_POINTS);
    lv_chart_set_div_line_count(s_c_chart, 4, 0);
    s_ser_second = lv_chart_add_series(s_c_chart, lv_color_hex(0x7c4a2a), LV_CHART_AXIS_SECONDARY_Y);
    s_ser_main = lv_chart_add_series(s_c_chart, lv_color_hex(0xa78bfa), LV_CHART_AXIS_PRIMARY_Y);
    lv_obj_add_flag(s_c_chart, LV_OBJ_FLAG_GESTURE_BUBBLE);
    lv_obj_remove_flag(s_c_chart, LV_OBJ_FLAG_SCROLLABLE | LV_OBJ_FLAG_CLICKABLE);
    label(s_card, &lv_font_montserrat_14, MUTED, "Last 48 hours");

    lv_obj_t *stats = lv_obj_create(s_card);
    lv_obj_remove_style_all(stats);
    lv_obj_set_size(stats, LV_PCT(100), LV_SIZE_CONTENT);
    lv_obj_set_flex_flow(stats, LV_FLEX_FLOW_ROW_WRAP);
    lv_obj_set_style_pad_row(stats, 10, 0);
    for (int i = 0; i < MAX_STATS; i++) {
        lv_obj_t *cell = lv_obj_create(stats);
        lv_obj_remove_style_all(cell);
        lv_obj_set_size(cell, LV_PCT(50), LV_SIZE_CONTENT);
        lv_obj_set_flex_flow(cell, LV_FLEX_FLOW_COLUMN);
        s_c_stat_label[i] = label(cell, &lv_font_montserrat_14, MUTED, "");
        s_c_stat_value[i] = label(cell, &lv_font_montserrat_20, TEXT, "");
    }
    s_c_dots = label(s_tv, &lv_font_montserrat_14, MUTED, "");
    lv_obj_set_width(s_c_dots, LV_PCT(100));
    lv_obj_set_style_text_align(s_c_dots, LV_TEXT_ALIGN_CENTER, 0);

    s_empty = lv_obj_create(s_tv);
    lv_obj_remove_style_all(s_empty);
    lv_obj_set_size(s_empty, LV_PCT(100), LV_PCT(80));
    lv_obj_set_flex_flow(s_empty, LV_FLEX_FLOW_COLUMN);
    lv_obj_set_flex_align(s_empty, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    label(s_empty, &lv_font_montserrat_28, TEXT, "No pills yet");
    s_empty_url = label(s_empty, &lv_font_montserrat_20, MUTED, "");
    lv_obj_set_style_text_align(s_empty_url, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_add_flag(s_empty, LV_OBJ_FLAG_HIDDEN);

    s_rotate = lv_timer_create(rotate, ROTATE_MS, NULL);
    draw_card();
}

// ---------------------------------------------------------------- Hub

static void open_wifi(lv_event_t *e);
static void open_tv(lv_event_t *e) { show(s_tv); }

static void on_brightness(lv_event_t *e) { display_set_brightness(lv_slider_get_value(lv_event_get_target(e))); }
static void on_brightness_done(lv_event_t *e) { display_save_brightness(); }

static void add_row(const char *name, const char *value)
{
    lv_obj_t *r = row(s_h_rows);
    label(r, &lv_font_montserrat_20, MUTED, name);
    lv_obj_t *v = label(r, &lv_font_montserrat_20, TEXT, value);
    lv_label_set_long_mode(v, LV_LABEL_LONG_DOT);
    lv_obj_set_style_max_width(v, 300, 0);
}

static void draw_hub(void)
{
    const char *url = s_hub.url[0] ? s_hub.url : "";
    lv_qrcode_update(s_h_qr, url, strlen(url));
    lv_label_set_text(s_h_url, url[0] ? url : "Not on Wi-Fi yet");
    lv_obj_clean(s_h_rows);
    char ssid[33], text[64];
    net_ssid(ssid, sizeof(ssid));
    if (net_connected()) snprintf(text, sizeof(text), "%s (%d dBm)", ssid, net_rssi());
    else snprintf(text, sizeof(text), "%s", ssid[0] ? "Not connected" : "None saved");
    add_row("Wi-Fi", text);
    add_row("Address", s_hub.ip[0] ? s_hub.ip : "-");
    add_row("Bluetooth", s_hub.known ? s_hub.ble : "-");
    snprintf(text, sizeof(text), "%d", s_hub.pills);
    add_row("Pills", s_hub.known ? text : "-");
    add_row("Version", s_hub.known ? s_hub.version : "-");
    lv_slider_set_value(s_h_slider, display_brightness(), LV_ANIM_OFF);
}

static void open_hub(lv_event_t *e)
{
    draw_hub();
    show(s_hubv);
}

static void build_hub(void)
{
    s_hubv = view();
    lv_obj_set_flex_align(s_hubv, LV_FLEX_ALIGN_START, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_START);
    lv_obj_t *top = row(s_hubv);
    label(top, &lv_font_montserrat_28, TEXT, "Hub");
    button(top, LV_SYMBOL_LEFT " TV", open_tv, NULL);
    s_h_qr = lv_qrcode_create(s_hubv);
    lv_qrcode_set_size(s_h_qr, 200);
    lv_qrcode_set_dark_color(s_h_qr, lv_color_hex(0x000000));
    lv_qrcode_set_light_color(s_h_qr, lv_color_hex(0xffffff));
    lv_obj_set_style_border_color(s_h_qr, lv_color_hex(0xffffff), 0);
    lv_obj_set_style_border_width(s_h_qr, 8, 0);
    s_h_url = label(s_hubv, &lv_font_montserrat_20, TEXT, "");
    lv_obj_set_width(s_h_url, LV_PCT(100));
    lv_obj_set_style_text_align(s_h_url, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_t *hint = label(s_hubv, &lv_font_montserrat_14, MUTED, "Open the app on a phone or computer: scan the code, or type the address.");
    lv_obj_set_width(hint, LV_PCT(100));
    lv_obj_set_style_text_align(hint, LV_TEXT_ALIGN_CENTER, 0);
    s_h_rows = lv_obj_create(s_hubv);
    lv_obj_remove_style_all(s_h_rows);
    lv_obj_set_size(s_h_rows, LV_PCT(100), LV_SIZE_CONTENT);
    lv_obj_set_flex_flow(s_h_rows, LV_FLEX_FLOW_COLUMN);
    lv_obj_set_style_pad_row(s_h_rows, 8, 0);
    lv_obj_t *b = row(s_hubv);
    label(b, &lv_font_montserrat_20, MUTED, "Brightness");
    s_h_slider = lv_slider_create(b);
    lv_obj_set_width(s_h_slider, 280);
    lv_slider_set_range(s_h_slider, 5, 100);
    lv_obj_add_event_cb(s_h_slider, on_brightness, LV_EVENT_VALUE_CHANGED, NULL);
    lv_obj_add_event_cb(s_h_slider, on_brightness_done, LV_EVENT_RELEASED, NULL);
    button(s_hubv, LV_SYMBOL_WIFI " Change Wi-Fi", open_wifi, NULL);
}

// ---------------------------------------------------------------- Wi-Fi

static void open_password(const char *ssid);

static void on_network(lv_event_t *e)
{
    const char *ssid = lv_event_get_user_data(e);
    open_password(ssid);
}

static void on_other(lv_event_t *e) { open_password(NULL); }

static net_ap_t s_aps[24];
static char s_ap_names[24][33];
static volatile bool s_scanning;

static void scan_task(void *arg)
{
    int n = net_scan(s_aps, 24);
    lvgl_port_lock(0);
    lv_obj_clean(s_w_list);
    if (n <= 0) {
        lv_label_set_text(s_w_status, n < 0 ? "Couldn't look for networks. Try again." : "No networks found. Try again, or type one.");
    } else {
        lv_label_set_text(s_w_status, "");
        for (int i = 0; i < n; i++) {
            strlcpy(s_ap_names[i], s_aps[i].ssid, sizeof(s_ap_names[i]));
            char text[64];
            const char *bars = s_aps[i].rssi > -60 ? "strong" : s_aps[i].rssi > -72 ? "good" : "weak";
            snprintf(text, sizeof(text), "%.32s  (%s)", s_ap_names[i], bars);
            lv_obj_t *b = lv_list_add_button(s_w_list, LV_SYMBOL_WIFI, text);
            lv_obj_set_style_text_font(b, &lv_font_montserrat_20, 0);
            lv_obj_set_style_text_color(b, TEXT, 0);
            lv_obj_set_style_bg_color(b, CARD, 0);
            lv_obj_set_style_bg_color(b, lv_color_hex(0x2a3540), LV_STATE_PRESSED);
            lv_obj_set_style_border_color(b, lv_color_hex(0x2a3540), 0);
            lv_obj_set_style_pad_ver(b, 14, 0);
            lv_obj_add_event_cb(b, on_network, LV_EVENT_CLICKED, s_ap_names[i]);
        }
    }
    s_scanning = false;
    lvgl_port_unlock();
    vTaskDelete(NULL);
}

static void scan(lv_event_t *e)
{
    if (s_scanning) return;
    s_scanning = true;
    lv_label_set_text(s_w_status, "Looking for networks...");
    lv_obj_clean(s_w_list);
    if (xTaskCreate(scan_task, "ui-scan", 4096, NULL, 3, NULL) != pdPASS) {
        s_scanning = false;
        lv_label_set_text(s_w_status, "Couldn't look for networks. Try again.");
    }
}

static void open_wifi(lv_event_t *e)
{
    lv_label_set_text(s_w_title, s_first_run ? "Welcome to RaptHooker.\nChoose your Wi-Fi." : "Choose a Wi-Fi network");
    if (net_is_configured()) lv_obj_remove_flag(s_w_back, LV_OBJ_FLAG_HIDDEN);
    else lv_obj_add_flag(s_w_back, LV_OBJ_FLAG_HIDDEN);
    show(s_wifi);
    scan(NULL);
}

static void wifi_back(lv_event_t *e)
{
    if (net_is_configured()) show(s_tv);
}

static void build_wifi(void)
{
    s_wifi = view();
    lv_obj_t *top = row(s_wifi);
    s_w_title = label(top, &lv_font_montserrat_28, TEXT, "");
    s_w_back = button(top, LV_SYMBOL_LEFT, wifi_back, NULL);
    s_w_status = label(s_wifi, &lv_font_montserrat_20, MUTED, "");
    s_w_list = lv_list_create(s_wifi);
    lv_obj_set_size(s_w_list, LV_PCT(100), LV_PCT(100));
    lv_obj_set_flex_grow(s_w_list, 1);
    lv_obj_set_style_bg_color(s_w_list, CARD, 0);
    lv_obj_set_style_border_width(s_w_list, 0, 0);
    lv_obj_t *r = row(s_wifi);
    button(r, LV_SYMBOL_REFRESH " Look again", scan, NULL);
    button(r, LV_SYMBOL_KEYBOARD " Type a name", on_other, NULL);
}

// Joining: on its own task (the C6 takes a moment), then waiting up to 25 s to be on the network.
static char s_join_pass[65];
static volatile int s_join_state;  // 0 idle, 1 joining, 2 joined, 3 failed

static void join_task(void *arg)
{
    s_join_state = 1;
    bool ok = net_try_wifi(s_join_ssid, s_join_pass, 25000) == ESP_OK;
    memset(s_join_pass, 0, sizeof(s_join_pass));
    s_join_state = ok ? 2 : 3;
    vTaskDelete(NULL);
}

static void join_watch(lv_timer_t *t)
{
    if (s_join_state == 2) {
        s_join_state = 0;
        s_first_run = false;
        lv_timer_delete(t);
        lv_label_set_text(s_p_status, "");
        lv_obj_remove_state(s_p_connect, LV_STATE_DISABLED);
        show(s_tv);
    } else if (s_join_state == 3) {
        s_join_state = 0;
        lv_timer_delete(t);
        lv_label_set_text_fmt(s_p_status, "Couldn't join %s. Check the password and try again.", s_join_ssid);
        lv_obj_remove_state(s_p_connect, LV_STATE_DISABLED);
    }
}

static void connect(lv_event_t *e)
{
    const char *ssid = lv_textarea_get_text(s_p_ssid);
    if (!ssid[0] || s_join_state == 1) return;
    snprintf(s_join_ssid, sizeof(s_join_ssid), "%s", ssid);
    snprintf(s_join_pass, sizeof(s_join_pass), "%s", lv_textarea_get_text(s_p_pass));
    lv_label_set_text_fmt(s_p_status, "Joining %s...", s_join_ssid);
    lv_obj_add_state(s_p_connect, LV_STATE_DISABLED);
    s_join_state = 1;
    if (xTaskCreate(join_task, "ui-join", 4096, NULL, 3, NULL) != pdPASS) s_join_state = 3;
    lv_timer_create(join_watch, 300, NULL);
}

static void on_field(lv_event_t *e) { lv_keyboard_set_textarea(s_p_kb, lv_event_get_target(e)); }

static void open_password(const char *ssid)
{
    lv_textarea_set_text(s_p_ssid, ssid ? ssid : "");
    lv_textarea_set_text(s_p_pass, "");
    lv_label_set_text(s_p_title, ssid ? ssid : "Another network");
    lv_label_set_text(s_p_status, "");
    if (ssid) lv_obj_add_flag(s_p_ssid, LV_OBJ_FLAG_HIDDEN);
    else lv_obj_remove_flag(s_p_ssid, LV_OBJ_FLAG_HIDDEN);
    lv_keyboard_set_textarea(s_p_kb, ssid ? s_p_pass : s_p_ssid);
    show(s_pass);
}

static void pass_back(lv_event_t *e) { open_wifi(NULL); }

static void field_style(lv_obj_t *ta)
{
    lv_obj_set_width(ta, LV_PCT(100));
    lv_obj_set_style_text_font(ta, &lv_font_montserrat_20, 0);
    lv_obj_set_style_bg_color(ta, CARD, 0);
    lv_obj_set_style_text_color(ta, TEXT, 0);
    lv_obj_set_style_border_color(ta, lv_color_hex(0x2a3540), 0);
    lv_obj_set_style_border_color(ta, GOOD, LV_STATE_FOCUSED);
    lv_obj_set_style_text_color(ta, MUTED, LV_PART_TEXTAREA_PLACEHOLDER);
    lv_obj_add_event_cb(ta, on_field, LV_EVENT_FOCUSED, NULL);
}

static void show_password(lv_event_t *e)
{
    bool hidden = lv_textarea_get_password_mode(s_p_pass);
    lv_textarea_set_password_mode(s_p_pass, !hidden);
    lv_label_set_text(lv_obj_get_child(lv_event_get_target(e), 0), hidden ? "Hide" : "Show");
}

static void build_password(void)
{
    s_pass = view();
    lv_obj_t *top = row(s_pass);
    s_p_title = label(top, &lv_font_montserrat_28, TEXT, "");
    lv_label_set_long_mode(s_p_title, LV_LABEL_LONG_DOT);
    lv_obj_set_width(s_p_title, 340);
    button(top, LV_SYMBOL_LEFT, pass_back, NULL);
    s_p_ssid = lv_textarea_create(s_pass);
    lv_textarea_set_one_line(s_p_ssid, true);
    lv_textarea_set_placeholder_text(s_p_ssid, "Network name");
    lv_textarea_set_max_length(s_p_ssid, 32);
    field_style(s_p_ssid);
    s_p_pass = lv_textarea_create(s_pass);
    lv_textarea_set_one_line(s_p_pass, true);
    lv_textarea_set_password_mode(s_p_pass, true);
    lv_textarea_set_placeholder_text(s_p_pass, "Password (none for an open network)");
    lv_textarea_set_max_length(s_p_pass, 63);
    field_style(s_p_pass);
    lv_obj_t *r = row(s_pass);
    s_p_connect = button(r, "Join", connect, NULL);
    button(r, "Show", show_password, NULL);
    s_p_status = label(s_pass, &lv_font_montserrat_20, MUTED, "");
    lv_label_set_long_mode(s_p_status, LV_LABEL_LONG_WRAP);
    lv_obj_set_width(s_p_status, LV_PCT(100));
    // At the bottom, big enough for fingers.
    s_p_kb = lv_keyboard_create(s_pass);
    lv_obj_add_flag(s_p_kb, LV_OBJ_FLAG_FLOATING);
    lv_obj_set_size(s_p_kb, LV_PCT(100), 380);
    lv_obj_align(s_p_kb, LV_ALIGN_BOTTOM_MID, 0, 0);
    lv_obj_set_style_text_font(s_p_kb, &lv_font_montserrat_20, 0);
    lv_obj_set_style_bg_color(s_p_kb, BG, 0);
    lv_obj_set_style_border_width(s_p_kb, 0, 0);
    lv_obj_set_style_pad_all(s_p_kb, 0, 0);
    lv_obj_set_style_pad_gap(s_p_kb, 6, 0);
    lv_obj_set_style_bg_color(s_p_kb, lv_color_hex(0x2a3540), LV_PART_ITEMS);
    lv_obj_set_style_bg_color(s_p_kb, lv_color_hex(0x3a4756), LV_PART_ITEMS | LV_STATE_CHECKED);
    lv_obj_set_style_bg_color(s_p_kb, lv_color_hex(0x55677d), LV_PART_ITEMS | LV_STATE_PRESSED);
    lv_obj_set_style_text_color(s_p_kb, TEXT, LV_PART_ITEMS);
    lv_obj_set_style_text_color(s_p_kb, TEXT, LV_PART_ITEMS | LV_STATE_CHECKED);
    lv_obj_set_style_border_width(s_p_kb, 0, LV_PART_ITEMS);
    lv_obj_set_style_shadow_width(s_p_kb, 0, LV_PART_ITEMS);
    lv_obj_add_event_cb(s_p_kb, connect, LV_EVENT_READY, NULL);
}

// ---------------------------------------------------------------- start and updates

static void status_icons(lv_timer_t *t)
{
    lv_obj_set_style_text_color(s_top_wifi, net_connected() ? GOOD : WARN, 0);
    bool listening = s_hub.known && !strcmp(s_hub.ble, "Listening");
    lv_obj_set_style_text_color(s_top_bt, listening ? GOOD : MUTED, 0);
    // On a network some other way (the console): the set-up is done.
    if (s_first_run && net_connected() && s_join_state == 0) {
        s_first_run = false;
        if (!lv_obj_has_flag(s_wifi, LV_OBJ_FLAG_HIDDEN) || !lv_obj_has_flag(s_pass, LV_OBJ_FLAG_HIDDEN)) show(s_tv);
    }
}

void ui_start(void)
{
    lv_obj_set_style_bg_color(lv_screen_active(), BG, 0);
    s_cards = calloc(MAX_CARDS, sizeof(card_t));
    build_tv();
    build_hub();
    build_wifi();
    build_password();
    lv_timer_create(status_icons, 2000, NULL);
    s_first_run = !net_is_configured();
    if (s_first_run) open_wifi(NULL);
    else show(s_tv);
}

static void copy_str(char *out, size_t len, const cJSON *o, const char *key)
{
    const cJSON *v = cJSON_GetObjectItemCaseSensitive(o, key);
    snprintf(out, len, "%s", cJSON_IsString(v) ? v->valuestring : "");
}

static int copy_series(float *out, const cJSON *arr)
{
    int n = 0;
    const cJSON *v;
    cJSON_ArrayForEach(v, arr)
    {
        if (n == CHART_POINTS) break;
        out[n++] = cJSON_IsNumber(v) ? (float)v->valuedouble : NAN;
    }
    return n;
}

void ui_update(const char *json)
{
    cJSON *root = cJSON_Parse(json);
    if (!root || !s_cards) {
        cJSON_Delete(root);
        return;
    }
    const cJSON *hub = cJSON_GetObjectItemCaseSensitive(root, "hub");
    if (cJSON_IsObject(hub)) {
        copy_str(s_hub.name, sizeof(s_hub.name), hub, "name");
        copy_str(s_hub.url, sizeof(s_hub.url), hub, "url");
        copy_str(s_hub.ip, sizeof(s_hub.ip), hub, "ip");
        copy_str(s_hub.ble, sizeof(s_hub.ble), hub, "ble");
        copy_str(s_hub.version, sizeof(s_hub.version), hub, "version");
        const cJSON *n = cJSON_GetObjectItemCaseSensitive(hub, "pills");
        s_hub.pills = cJSON_IsNumber(n) ? n->valueint : 0;
        s_hub.known = true;
        lv_label_set_text(s_top_name, s_hub.name[0] ? s_hub.name : "RaptHooker");
    }
    const cJSON *cards = cJSON_GetObjectItemCaseSensitive(root, "cards");
    int count = 0;
    const cJSON *c;
    cJSON_ArrayForEach(c, cards)
    {
        if (count == MAX_CARDS) break;
        card_t *k = &s_cards[count++];
        memset(k, 0, sizeof(*k));
        copy_str(k->name, sizeof(k->name), c, "name");
        copy_str(k->head, sizeof(k->head), c, "head");
        copy_str(k->big, sizeof(k->big), c, "big");
        copy_str(k->tail, sizeof(k->tail), c, "tail");
        copy_str(k->unit, sizeof(k->unit), c, "unit");
        copy_str(k->temp, sizeof(k->temp), c, "second");
        copy_str(k->warn, sizeof(k->warn), c, "warn");
        copy_str(k->color, sizeof(k->color), c, "color");
        k->online = cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(c, "online"));
        const cJSON *st;
        cJSON_ArrayForEach(st, cJSON_GetObjectItemCaseSensitive(c, "stats"))
        {
            if (k->n_stats == MAX_STATS) break;
            const cJSON *l = cJSON_GetArrayItem(st, 0), *v = cJSON_GetArrayItem(st, 1);
            snprintf(k->stat_label[k->n_stats], sizeof(k->stat_label[0]), "%s", cJSON_IsString(l) ? l->valuestring : "");
            snprintf(k->stat_value[k->n_stats], sizeof(k->stat_value[0]), "%s", cJSON_IsString(v) ? v->valuestring : "");
            k->n_stats++;
        }
        const cJSON *chart = cJSON_GetObjectItemCaseSensitive(c, "chart");
        k->n_main = copy_series(k->main, cJSON_GetObjectItemCaseSensitive(chart, "main"));
        k->n_second = copy_series(k->second, cJSON_GetObjectItemCaseSensitive(chart, "second"));
    }
    cJSON_Delete(root);
    // A card that has gone (removed, archived) mustn't leave the page past the end.
    s_n_cards = count;
    if (s_page >= s_n_cards) s_page = 0;
    draw_card();
    if (!lv_obj_has_flag(s_hubv, LV_OBJ_FLAG_HIDDEN)) draw_hub();
}

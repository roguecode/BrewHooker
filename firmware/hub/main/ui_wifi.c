// Wi-Fi set-up on the screen: on the first start it welcomes and lists the networks; later the sheet's "Change Wi-Fi"
// does. A network is picked (or a name typed), then its password, and the hub joins it: the dashboard follows. Steps
// slide in from the right and back, as a phone's do.
#include <stdio.h>
#include <string.h>
#include "esp_lvgl_port.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "net.h"
#include "ui_internal.h"

#define MAX_APS 24

static struct {
    lv_obj_t *list_view, *welcome, *header, *status, *spinner, *list;
    lv_obj_t *pass_view, *title, *ssid, *pass, *eye, *join, *join_label, *result, *kb;
    bool first_run, open;
    char join_ssid[33], join_pass[65];
    volatile int join_state;  // 0 idle, 1 joining, 2 joined, 3 failed
    volatile bool scanning;
    net_ap_t aps[MAX_APS];
    char names[MAX_APS][33];
} W;

static lv_obj_t *view(void)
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

/** One step slides in from the right (or back from the left) over the other, as pictures of both. */
static void slide(lv_obj_t *in, lv_obj_t *out, bool forward) { ui_slide_views(in, out, forward, NULL); }

// ---------------------------------------------------------------- the networks

static void open_password(const char *ssid);

static void on_network(lv_event_t *e) { open_password(lv_event_get_user_data(e)); }
static void on_other(lv_event_t *e) { open_password(NULL); }

static void set_status(const char *text, bool busy)
{
    lv_label_set_text(W.status, text);
    ui_hide(W.spinner, !busy);
}

static void add_network(int i)
{
    const net_ap_t *ap = &W.aps[i];
    lv_obj_t *r = ui_box(W.list);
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
    uint32_t strength = ap->rssi > -60 ? COL_SUCCESS : ap->rssi > -72 ? COL_VIOLET2 : COL_WARNING;
    ui_icon(r, IC_WIFI, IS_24, C(strength));
    lv_obj_t *name = ui_label(r, F_BODY_L, COL_TEXT, W.names[i]);
    ui_one_line(name);
    lv_obj_set_flex_grow(name, 1);
    if (ap->secure) ui_icon(r, IC_LOCK, IS_20, C(COL_FAINT));
    ui_icon(r, IC_RIGHT, IS_20, C(COL_FAINT));
    lv_obj_add_event_cb(r, on_network, LV_EVENT_CLICKED, W.names[i]);
}

static void scan_task(void *arg)
{
    int n = net_scan(W.aps, MAX_APS);
    lvgl_port_lock(0);
    lv_obj_clean(W.list);
    if (n <= 0) {
        set_status(n < 0 ? "Couldn't look for networks. Try again." : "No networks found. Look again, or type one.", false);
    } else {
        set_status("", false);
        for (int i = 0; i < n; i++) {
            snprintf(W.names[i], sizeof(W.names[i]), "%s", W.aps[i].ssid);
            add_network(i);
        }
    }
    W.scanning = false;
    lvgl_port_unlock();
    vTaskDelete(NULL);
}

static void scan(lv_event_t *e)
{
    if (W.scanning) return;
    W.scanning = true;
    set_status("Looking for networks...", true);
    lv_obj_clean(W.list);
    if (xTaskCreate(scan_task, "ui-scan", 4096, NULL, 3, NULL) != pdPASS) {
        W.scanning = false;
        set_status("Couldn't look for networks. Try again.", false);
    }
}

static void back_to_dashboard(lv_event_t *e)
{
    if (net_is_configured()) ui_show_dashboard();
}

// ---------------------------------------------------------------- joining one

static void join_task(void *arg)
{
    bool ok = net_try_wifi(W.join_ssid, W.join_pass, 25000) == ESP_OK;
    memset(W.join_pass, 0, sizeof(W.join_pass));
    W.join_state = ok ? 2 : 3;
    vTaskDelete(NULL);
}

static void joining(bool busy)
{
    if (busy) lv_obj_add_state(W.join, LV_STATE_DISABLED);
    else lv_obj_remove_state(W.join, LV_STATE_DISABLED);
    lv_label_set_text(W.join_label, busy ? "Joining..." : "Join");
}

static void join_watch(lv_timer_t *t)
{
    if (W.join_state == 2) {
        W.join_state = 0;
        W.first_run = false;
        lv_timer_delete(t);
        joining(false);
        lv_label_set_text(W.result, "");
        ui_show_dashboard();
    } else if (W.join_state == 3) {
        W.join_state = 0;
        lv_timer_delete(t);
        joining(false);
        lv_obj_set_style_text_color(W.result, C(COL_DANGER), 0);
        lv_label_set_text_fmt(W.result, "Couldn't join %s. Check the password and try again.", W.join_ssid);
    }
}

static void join(lv_event_t *e)
{
    const char *ssid = lv_textarea_get_text(W.ssid);
    if (!ssid[0] || W.join_state == 1) return;
    snprintf(W.join_ssid, sizeof(W.join_ssid), "%s", ssid);
    snprintf(W.join_pass, sizeof(W.join_pass), "%s", lv_textarea_get_text(W.pass));
    lv_obj_set_style_text_color(W.result, C(COL_MUTED), 0);
    lv_label_set_text(W.result, "");
    joining(true);
    W.join_state = 1;
    if (xTaskCreate(join_task, "ui-join", 4096, NULL, 3, NULL) != pdPASS) W.join_state = 3;
    lv_timer_create(join_watch, 200, NULL);
}

static void on_field(lv_event_t *e) { lv_keyboard_set_textarea(W.kb, lv_event_get_target_obj(e)); }

static void open_password(const char *ssid)
{
    lv_textarea_set_text(W.ssid, ssid ? ssid : "");
    lv_textarea_set_text(W.pass, "");
    lv_textarea_set_password_mode(W.pass, true);
    ui_icon_set(W.eye, IC_EYE, IS_24);
    lv_label_set_text(W.title, ssid ? ssid : "Other network");
    lv_label_set_text(W.result, "");
    ui_hide(W.ssid, ssid != NULL);
    lv_keyboard_set_textarea(W.kb, ssid ? W.pass : W.ssid);
    slide(W.pass_view, W.list_view, true);
}

static void pass_back(lv_event_t *e)
{
    if (W.join_state == 1) return;
    slide(W.list_view, W.pass_view, false);
}

static void toggle_eye(lv_event_t *e)
{
    bool hidden_now = lv_textarea_get_password_mode(W.pass);
    lv_textarea_set_password_mode(W.pass, !hidden_now);
    ui_icon_set(W.eye, hidden_now ? IC_EYE_OFF : IC_EYE, IS_24);
}

static lv_obj_t *field(lv_obj_t *parent, const char *placeholder, int max)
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
    lv_obj_add_event_cb(ta, on_field, LV_EVENT_FOCUSED, NULL);
    return ta;
}

static lv_obj_t *header(lv_obj_t *parent, lv_event_cb_t back, const char *text, lv_obj_t **title)
{
    lv_obj_t *h = ui_box(parent);
    lv_obj_set_width(h, LV_PCT(100));
    lv_obj_set_flex_flow(h, LV_FLEX_FLOW_ROW);
    lv_obj_set_flex_align(h, LV_FLEX_ALIGN_START, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    lv_obj_set_style_pad_column(h, 14, 0);
    lv_obj_set_style_pad_ver(h, 6, 0);
    ui_icon_button(h, IC_LEFT, back, NULL);
    lv_obj_t *t = ui_label(h, F_TITLE, COL_TEXT, text);
    ui_one_line(t);
    lv_obj_set_flex_grow(t, 1);
    if (title) *title = t;
    return h;
}

void wifi_create(void)
{
    // The networks.
    W.list_view = view();
    W.welcome = ui_box(W.list_view);
    lv_obj_set_width(W.welcome, LV_PCT(100));
    lv_obj_set_flex_flow(W.welcome, LV_FLEX_FLOW_COLUMN);
    lv_obj_set_flex_align(W.welcome, LV_FLEX_ALIGN_START, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    lv_obj_set_style_pad_top(W.welcome, 28, 0);
    lv_obj_set_style_pad_row(W.welcome, 10, 0);
    lv_obj_t *logo = lv_image_create(W.welcome);
    lv_image_set_src(logo, ui_logo(96));
    ui_label(W.welcome, F_TITLE, COL_TEXT, "Welcome to RaptHooker");
    lv_obj_t *hi = ui_label(W.welcome, F_BODY, COL_MUTED, "Pick the Wi-Fi network this hub should join.");
    lv_obj_set_style_text_align(hi, LV_TEXT_ALIGN_CENTER, 0);
    W.header = header(W.list_view, back_to_dashboard, "Wi-Fi", NULL);
    lv_obj_t *st = ui_box(W.list_view);
    lv_obj_set_width(st, LV_PCT(100));
    lv_obj_set_flex_flow(st, LV_FLEX_FLOW_ROW);
    lv_obj_set_flex_align(st, LV_FLEX_ALIGN_START, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    lv_obj_set_style_pad_column(st, 10, 0);
    lv_obj_set_style_pad_hor(st, 6, 0);
    W.spinner = lv_spinner_create(st);
    lv_obj_set_size(W.spinner, 22, 22);
    lv_spinner_set_anim_params(W.spinner, 900, 220);
    lv_obj_set_style_arc_width(W.spinner, 3, 0);
    lv_obj_set_style_arc_color(W.spinner, C(COL_SURFACE3), 0);
    lv_obj_set_style_arc_width(W.spinner, 3, LV_PART_INDICATOR);
    lv_obj_set_style_arc_color(W.spinner, C(COL_VIOLET2), LV_PART_INDICATOR);
    W.status = ui_label(st, F_BODY, COL_MUTED, "");
    lv_obj_set_flex_grow(W.status, 1);
    W.list = ui_card(W.list_view, RADIUS_L);
    lv_obj_set_scrollable(W.list, true);
    lv_obj_set_scroll_elastic(W.list, true);
    lv_obj_set_scroll_momentum(W.list, true);
    lv_obj_set_event_bubble(W.list, false);
    lv_obj_set_scroll_dir(W.list, LV_DIR_VER);
    lv_obj_set_scrollbar_mode(W.list, LV_SCROLLBAR_MODE_OFF);
    lv_obj_set_width(W.list, LV_PCT(100));
    lv_obj_set_flex_grow(W.list, 1);
    lv_obj_set_flex_flow(W.list, LV_FLEX_FLOW_COLUMN);
    lv_obj_t *btns = ui_box(W.list_view);
    lv_obj_set_width(btns, LV_PCT(100));
    lv_obj_set_flex_flow(btns, LV_FLEX_FLOW_ROW);
    lv_obj_set_style_pad_column(btns, 10, 0);
    lv_obj_t *again = ui_button(btns, IC_REFRESH, "Look again", false, scan, NULL);
    lv_obj_set_flex_grow(again, 1);
    lv_obj_t *other = ui_button(btns, IC_KEY, "Type a name", false, on_other, NULL);
    lv_obj_set_flex_grow(other, 1);

    // Its password.
    W.pass_view = view();
    header(W.pass_view, pass_back, "", &W.title);
    W.ssid = field(W.pass_view, "Network name", 32);
    lv_obj_t *pr = ui_box(W.pass_view);
    lv_obj_set_width(pr, LV_PCT(100));
    W.pass = field(pr, "Password (blank if open)", 63);
    lv_textarea_set_password_mode(W.pass, true);
    lv_obj_set_style_pad_right(W.pass, 60, 0);
    lv_obj_t *eye = ui_box(pr);
    lv_obj_set_clickable(eye, true);
    lv_obj_set_event_bubble(eye, false);
    lv_obj_set_size(eye, 52, 52);
    lv_obj_align(eye, LV_ALIGN_RIGHT_MID, 0, 0);
    lv_obj_add_event_cb(eye, toggle_eye, LV_EVENT_CLICKED, NULL);
    W.eye = ui_icon(eye, IC_EYE, IS_24, C(COL_MUTED));
    lv_obj_center(W.eye);
    W.join = ui_button(W.pass_view, -1, "Join", true, join, NULL);
    lv_obj_set_width(W.join, LV_PCT(100));
    W.join_label = lv_obj_get_child(W.join, 0);
    W.result = ui_label(W.pass_view, F_BODY, COL_MUTED, "");
    lv_obj_set_width(W.result, LV_PCT(100));
    W.kb = lv_keyboard_create(W.pass_view);
    lv_obj_set_floating(W.kb, true);
    lv_obj_set_size(W.kb, UI_W, 340);
    lv_obj_align(W.kb, LV_ALIGN_BOTTOM_MID, 0, UI_PAD);
    lv_obj_set_style_text_font(W.kb, ui_font(F_BODY_L), 0);
    lv_obj_set_style_bg_color(W.kb, C(COL_SURFACE_SOLID), 0);
    lv_obj_set_style_bg_opa(W.kb, LV_OPA_COVER, 0);
    lv_obj_set_style_border_width(W.kb, 0, 0);
    lv_obj_set_style_radius(W.kb, 0, 0);
    lv_obj_set_style_pad_all(W.kb, 6, 0);
    lv_obj_set_style_pad_gap(W.kb, 6, 0);
    lv_obj_set_style_radius(W.kb, 10, LV_PART_ITEMS);
    lv_obj_set_style_bg_color(W.kb, C(0x29245c), LV_PART_ITEMS);
    lv_obj_set_style_bg_opa(W.kb, LV_OPA_COVER, LV_PART_ITEMS);
    lv_obj_set_style_bg_color(W.kb, C(0x1f1b47), LV_PART_ITEMS | LV_STATE_CHECKED);
    lv_obj_set_style_bg_color(W.kb, C(COL_VIOLET), LV_PART_ITEMS | LV_STATE_PRESSED);
    lv_obj_set_style_text_color(W.kb, C(COL_TEXT), LV_PART_ITEMS);
    lv_obj_set_style_text_color(W.kb, C(COL_TEXT), LV_PART_ITEMS | LV_STATE_CHECKED);
    lv_obj_set_style_border_width(W.kb, 0, LV_PART_ITEMS);
    lv_obj_set_style_shadow_width(W.kb, 0, LV_PART_ITEMS);
    lv_obj_add_event_cb(W.kb, join, LV_EVENT_READY, NULL);
}

void wifi_open(bool first_run)
{
    W.first_run = first_run;
    W.open = true;
    ui_hide(W.welcome, !first_run);
    ui_hide(W.header, first_run);
    ui_hide(W.pass_view, true);
    scan(NULL);
    if (first_run) {
        ui_hide(W.list_view, false);
        ui_enter(W.list_view, 400, 20);
    } else {
        slide(W.list_view, ui_dashboard_view(), true);
    }
}

lv_obj_t *wifi_leave(void)
{
    if (!W.open) return NULL;
    W.open = false;
    return lv_obj_is_hidden(W.pass_view) ? W.list_view : W.pass_view;
}

void wifi_poll(void)
{
    if (W.open && W.first_run && net_connected() && W.join_state == 0) {
        W.first_run = false;
        ui_show_dashboard();
    }
}

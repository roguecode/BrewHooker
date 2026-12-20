// The hub's own sheet, from the top bar's button: how to open the app (a QR code), its status, the screen's settings,
// the Wi-Fi and, held down, the factory reset. It slides up over the dashboard, and down again with the button, a tap
// above it or a swipe down, as a picture of itself (ui_shot.c). Also the view menu, from the top bar's other button.
#include <stdio.h>
#include <string.h>
#include "display.h"
#include "esp_timer.h"
#include "factory_reset.h"
#include "net.h"
#include "ui_internal.h"

#define SHEET_TOP 48

static struct {
    lv_obj_t *root, *catcher, *dim, *panel, *body, *qr, *url, *ip, *view, *rotate, *range, *slider, *demo, *theme;
    lv_obj_t *wifi, *address, *ble, *devices, *version;
    ui_shot_t shot;
    char qr_text[80];
    bool open, closing, moving;
    int32_t start_y, last_y, y, press_y;
    int64_t last_us;
    float vel;
} S;

static const char *const VIEW_NAMES[] = {"One", "Grid", "List"};
static const char *const ROTATE_NAMES[] = {"Off", "10 s", "20 s", "30 s", "60 s"};
static const char *const RANGE_NAMES[] = {"Auto", "24 h", "7 days"};
static const char *const THEME_NAMES[] = {"Dark", "Light"};

static void shot_y(void *var, int32_t v)
{
    S.y = v;
    ui_rise_move(v);
}

/** The picture in place of the sheet, to move it. Drawn now: what the sheet shows changes every second. */
static void as_picture(void)
{
    ui_cover_dashboard(-1);
    ui_hide(S.dim, true);
    ui_shot_take(&S.shot, S.panel);
    ui_quietly(lv_obj_set_hidden, S.panel, true);
    ui_rise_begin(&S.shot, S.y);
}

/** Both frame buffers have the sheet where it stopped: the sheet itself again, without LVGL drawing it. */
static void settled(void)
{
    if (S.moving || S.closing) return;
    ui_rise_end();
    // Changed while it moved: drawn afresh.
    if (S.shot.fresh) ui_quietly(lv_obj_set_hidden, S.panel, false);
    else lv_obj_set_hidden(S.panel, false);
    // Only the strip above the sheet is dimmed: dimming the whole screen while the sheet moves would mean drawing the
    // dashboard under it every frame.
    ui_hide(S.dim, false);
    ui_anim(S.dim, ui_set_opa, 0, 255, 160, 0, NULL);
    // Below its rounded corners.
    ui_cover_dashboard(SHEET_TOP + 28);
}

static void still(lv_anim_t *a) { ui_settle(settled); }

static void closed(lv_anim_t *a)
{
    ui_rise_end();
    ui_quietly(lv_obj_set_hidden, S.root, true);
    S.open = S.closing = false;
}

void sheet_close(void)
{
    if (!S.open || S.closing) return;
    S.closing = true;
    if (!S.moving) as_picture();
    ui_anim(&S, shot_y, S.y, UI_H, 300, 0, closed);
}

/** Put away at once (for the Wi-Fi set-up, which slides in over the whole screen). */
static void hide_now(void)
{
    lv_anim_delete(&S, shot_y);
    ui_cover_dashboard(-1);
    ui_rise_end();
    ui_quietly(lv_obj_set_hidden, S.root, true);
    S.open = S.closing = false;
}

static void close_clicked(lv_event_t *e) { sheet_close(); }

// Taps above the sheet put it away; one on it as it's still rising (its picture) doesn't.
static void catcher_pressed(lv_event_t *e)
{
    lv_point_t p;
    lv_indev_get_point(lv_indev_active(), &p);
    S.press_y = p.y;
}

static void catcher_clicked(lv_event_t *e)
{
    if (S.press_y < S.y) sheet_close();
}

static void drag(lv_event_t *e)
{
    lv_event_code_t code = lv_event_get_code(e);
    lv_point_t p;
    lv_indev_get_point(lv_indev_active(), &p);
    int64_t now = esp_timer_get_time();
    if (code == LV_EVENT_PRESSED) {
        S.moving = false;
        S.start_y = S.last_y = p.y;
        S.last_us = now;
        S.vel = 0;
    } else if (code == LV_EVENT_PRESSING && !S.closing) {
        int32_t dy = p.y - S.start_y;
        if (!S.moving) {
            if (dy < 8 && dy > -8) return;
            S.moving = true;
            S.start_y = p.y;
            dy = 0;
            as_picture();
        }
        shot_y(NULL, SHEET_TOP + (dy > 0 ? dy : dy / 4));
        float dt = (now - S.last_us) / 1000.0f;
        if (dt > 0.5f) {
            S.vel = S.vel * 0.3f + (p.y - S.last_y) / dt * 0.7f;
            S.last_y = p.y;
            S.last_us = now;
        }
    } else if ((code == LV_EVENT_RELEASED || code == LV_EVENT_PRESS_LOST) && S.moving) {
        if (now - S.last_us > 90000) S.vel = 0;
        if (S.y > SHEET_TOP + 120 || S.vel > 0.5f) sheet_close();
        else ui_anim(&S, shot_y, S.y, SHEET_TOP, 240, 0, still);
        S.moving = false;
    }
}

static void on_view(lv_event_t *e) { ui_set_view((ui_view_t)ui_segmented_get(lv_event_get_current_target_obj(e))); }

static void on_rotate(lv_event_t *e)
{
    ui_prefs_t p = g_prefs;
    p.rotate = UI_ROTATE[ui_segmented_get(lv_event_get_current_target_obj(e))];
    ui_prefs_set(&p);
}

static void on_range(lv_event_t *e)
{
    ui_prefs_t p = g_prefs;
    p.range = (uint8_t)ui_segmented_get(lv_event_get_current_target_obj(e));
    ui_prefs_set(&p);
}

static void on_brightness(lv_event_t *e) { display_set_brightness(lv_slider_get_value(lv_event_get_target_obj(e))); }
static void on_brightness_done(lv_event_t *e) { display_save_brightness(); }

static void on_theme(lv_event_t *e) { ui_set_theme(g_prefs.palette, ui_segmented_get(lv_event_get_current_target_obj(e)) == 1); }
static void on_palette(lv_event_t *e) { ui_set_theme((uint8_t)(intptr_t)lv_event_get_user_data(e), g_prefs.light); }

/** The web's palettes, each a round swatch of its colours with its name under it: the one in use ringed. */
static void palettes(lv_obj_t *parent)
{
    lv_obj_t *row = ui_box(parent);
    lv_obj_set_width(row, LV_PCT(100));
    lv_obj_set_flex_flow(row, LV_FLEX_FLOW_ROW);
    lv_obj_set_flex_align(row, LV_FLEX_ALIGN_SPACE_BETWEEN, LV_FLEX_ALIGN_START, LV_FLEX_ALIGN_START);
    lv_obj_set_style_pad_ver(row, 6, 0);
    for (int i = 0; i < UI_PALETTE_COUNT; i++) {
        const ui_palette_t *p = &UI_PALETTES[i][0];
        bool on = i == g_prefs.palette;
        lv_obj_t *it = ui_box(row);
        lv_obj_set_width(it, 64);
        lv_obj_set_clickable(it, true);
        lv_obj_set_event_bubble(it, false);
        lv_obj_set_flex_flow(it, LV_FLEX_FLOW_COLUMN);
        lv_obj_set_flex_align(it, LV_FLEX_ALIGN_START, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
        lv_obj_set_style_pad_top(it, 6, 0);
        lv_obj_set_style_pad_row(it, 8, 0);
        lv_obj_t *dot = ui_box(it);
        lv_obj_set_size(dot, 40, 40);
        lv_obj_set_style_radius(dot, LV_RADIUS_CIRCLE, 0);
        lv_obj_set_style_bg_opa(dot, LV_OPA_COVER, 0);
        lv_obj_set_style_bg_color(dot, C(p->swatch[1]), 0);
        lv_obj_set_style_bg_grad_color(dot, C(p->swatch[2]), 0);
        lv_obj_set_style_bg_grad_dir(dot, LV_GRAD_DIR_VER, 0);
        lv_obj_set_style_outline_color(dot, C(COL_TEXT), 0);
        lv_obj_set_style_outline_width(dot, on ? 3 : 0, 0);
        lv_obj_set_style_outline_pad(dot, 3, 0);
        ui_label(it, F_SMALL, on ? COL_TEXT : COL_MUTED, UI_PALETTE_NAMES[i]);
        lv_obj_add_event_cb(it, on_palette, LV_EVENT_CLICKED, (void *)(intptr_t)i);
    }
}

static void change_wifi(lv_event_t *e)
{
    hide_now();
    wifi_open(false);
}

static void phone_access(lv_event_t *e)
{
    hide_now();
    wizard_phone_access();
}

/** Demo mode on or off: put away, to show what it does. */
static void toggle_demo(lv_event_t *e)
{
    ui_prefs_t p = g_prefs;
    p.demo = !p.demo;
    ui_prefs_set(&p);
    sheet_close();
}

// ---------------------------------------------------------------- the factory reset: held for 3 seconds

#define HOLD_MS 3000

static lv_obj_t *section(lv_obj_t *parent, const char *title);

static struct {
    lv_obj_t *button, *fill, *label;
    bool done;
} R;

static void fill_width(void *obj, int32_t v) { lv_obj_set_width(obj, v); }

static void cancel_hold(void)
{
    lv_anim_delete(R.fill, fill_width);
    ui_label_text(R.label, "Hold to reset");
    ui_anim(R.fill, fill_width, lv_obj_get_width(R.fill), 0, 220, 0, NULL);
}

static void reset_now(lv_anim_t *a)
{
    // Only while it's still held: a scroll that began on the button takes the press off it without letting go.
    if (!lv_obj_has_state(R.button, LV_STATE_PRESSED)) {
        cancel_hold();
        return;
    }
    R.done = true;
    ui_label_text(R.label, "Resetting\xe2\x80\xa6");
    lv_obj_t *cover = ui_box(lv_layer_top());
    lv_obj_set_size(cover, UI_W, UI_H);
    lv_obj_set_style_bg_color(cover, C(COL_BG), 0);
    lv_obj_set_style_bg_opa(cover, LV_OPA_COVER, 0);
    lv_obj_set_clickable(cover, true);
    lv_obj_set_flex_flow(cover, LV_FLEX_FLOW_COLUMN);
    lv_obj_set_flex_align(cover, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    lv_obj_set_style_pad_row(cover, 12, 0);
    ui_label(cover, F_NAME_M, COL_TEXT, "Resetting to factory settings");
    ui_label(cover, F_BODY, COL_MUTED, "The hub starts as new in a moment.");
    if (factory_reset_request() != ESP_OK) {
        ui_label(cover, F_BODY, COL_DANGER, "That didn't work. Restart the hub and try again.");
        R.done = false;
    }
}

static void hold(lv_event_t *e)
{
    if (R.done) return;
    lv_event_code_t code = lv_event_get_code(e);
    lv_anim_delete(R.fill, fill_width);
    if (code == LV_EVENT_PRESSED) {
        ui_label_text(R.label, "Keep holding\xe2\x80\xa6");
        lv_anim_t a;
        lv_anim_init(&a);
        lv_anim_set_var(&a, R.fill);
        lv_anim_set_exec_cb(&a, fill_width);
        lv_anim_set_values(&a, lv_obj_get_width(R.fill), lv_obj_get_width(R.button));
        lv_anim_set_duration(&a, HOLD_MS);
        lv_anim_set_path_cb(&a, lv_anim_path_linear);
        lv_anim_set_completed_cb(&a, reset_now);
        lv_anim_start(&a);
    } else {
        // Let go (or scrolled away) too soon: nothing happens.
        cancel_hold();
    }
}

/** The sheet scrolling from a press on the button: no reset. */
static void scrolled(lv_event_t *e)
{
    if (!R.done && R.fill && lv_anim_get(R.fill, fill_width)) cancel_hold();
}

static void danger_zone(lv_obj_t *parent)
{
    lv_obj_t *c = section(parent, "DANGER ZONE");
    lv_obj_set_style_border_color(c, C(COL_DANGER), 0);
    ui_label(c, F_BODY, COL_TEXT, "Reset to factory settings");
    lv_obj_t *what = ui_label(c, F_SMALL, COL_MUTED,
                              "Deletes everything on the microSD card (devices, brews, readings, settings and backups) and the Wi-Fi. "
                              "The hub then starts as new, with its set-up. Hold the button for 3 seconds.");
    lv_obj_set_width(what, LV_PCT(100));
    R.button = ui_button(c, IC_ALERT, NULL, false, NULL, NULL);
    lv_obj_set_width(R.button, LV_PCT(100));
    lv_obj_set_style_border_color(R.button, C(COL_DANGER), 0);
    // Behind the icon and the words, filling up while it's held: rounded as the button, so it needn't be clipped.
    R.fill = ui_box(R.button);
    lv_obj_set_ignore_layout(R.fill, true);
    lv_obj_move_to_index(R.fill, 0);
    lv_obj_set_size(R.fill, 0, LV_PCT(100));
    lv_obj_set_style_radius(R.fill, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_bg_color(R.fill, C(COL_DANGER), 0);
    lv_obj_set_style_bg_opa(R.fill, LV_OPA_50, 0);
    R.label = ui_label(R.button, F_BODY, COL_DANGER, "Hold to reset");
    lv_obj_add_event_cb(R.button, hold, LV_EVENT_PRESSED, NULL);
    lv_obj_add_event_cb(R.button, hold, LV_EVENT_RELEASED, NULL);
    lv_obj_add_event_cb(R.button, hold, LV_EVENT_PRESS_LOST, NULL);
    lv_obj_add_event_cb(parent, scrolled, LV_EVENT_SCROLL_BEGIN, NULL);
}

static lv_obj_t *section(lv_obj_t *parent, const char *title)
{
    if (title) {
        lv_obj_t *t = ui_label(parent, F_CAPS, COL_FAINT, title);
        lv_obj_set_style_text_letter_space(t, 1, 0);
        lv_obj_set_style_pad_left(t, 6, 0);
        lv_obj_set_style_margin_top(t, 6, 0);
    }
    lv_obj_t *c = ui_card(parent, RADIUS_L);
    lv_obj_set_size(c, LV_PCT(100), LV_SIZE_CONTENT);
    lv_obj_set_style_pad_all(c, 16, 0);
    lv_obj_set_style_pad_row(c, 12, 0);
    lv_obj_set_flex_flow(c, LV_FLEX_FLOW_COLUMN);
    return c;
}

static lv_obj_t *status_row(lv_obj_t *parent, icon_t icon, const char *name)
{
    lv_obj_t *r = ui_box(parent);
    lv_obj_set_width(r, LV_PCT(100));
    lv_obj_set_flex_flow(r, LV_FLEX_FLOW_ROW);
    lv_obj_set_flex_align(r, LV_FLEX_ALIGN_START, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    lv_obj_set_style_pad_column(r, 12, 0);
    ui_icon(r, icon, IS_20, C(COL_VIOLET2));
    ui_label(r, F_BODY, COL_MUTED, name);
    lv_obj_t *v = ui_label(r, F_BODY, COL_TEXT, "");
    lv_obj_set_flex_grow(v, 1);
    ui_one_line(v);
    lv_obj_set_style_text_align(v, LV_TEXT_ALIGN_RIGHT, 0);
    return v;
}

static lv_obj_t *setting(lv_obj_t *parent, const char *name)
{
    lv_obj_t *l = ui_label(parent, F_SMALL, COL_MUTED, name);
    lv_obj_set_style_margin_bottom(l, -4, 0);
    return l;
}

static void menu_forget(void);

void sheet_create(void)
{
    // Built again (in another theme): what it was made of went with the rest.
    if (S.shot.buf) lv_draw_buf_destroy(S.shot.buf);
    memset(&S, 0, sizeof(S));
    memset(&R, 0, sizeof(R));
    menu_forget();
    S.root = ui_box(lv_layer_top());
    lv_obj_set_size(S.root, UI_W, UI_H);
    // Taps outside the sheet put it away.
    S.catcher = ui_box(S.root);
    lv_obj_set_size(S.catcher, UI_W, UI_H);
    lv_obj_set_clickable(S.catcher, true);
    lv_obj_set_event_bubble(S.catcher, false);
    lv_obj_add_event_cb(S.catcher, catcher_pressed, LV_EVENT_PRESSED, NULL);
    lv_obj_add_event_cb(S.catcher, catcher_clicked, LV_EVENT_CLICKED, NULL);
    S.dim = ui_box(S.root);
    lv_obj_set_size(S.dim, UI_W, SHEET_TOP + 40);
    lv_obj_set_style_bg_color(S.dim, C(COL_BACKDROP), 0);
    lv_obj_set_style_bg_opa(S.dim, OPA_BACKDROP, 0);

    // Taller than the screen, so its bottom is off it (and dragging it up a little shows more of it). See-through
    // itself: its rounded top is a cap of its own and the rest is the body and a foot, all solid, so the body
    // scrolling is drawn alone (LVGL draws everything on the top layer, whatever covers it).
    S.panel = ui_box(S.root);
    lv_obj_set_pos(S.panel, 0, SHEET_TOP);
    lv_obj_set_size(S.panel, UI_W, UI_H - SHEET_TOP + 40);
    lv_obj_set_flex_flow(S.panel, LV_FLEX_FLOW_COLUMN);
    // Presses anywhere on the sheet are the sheet's (not the catcher's behind it, which closes it).
    lv_obj_set_clickable(S.panel, true);
    lv_obj_set_event_bubble(S.panel, false);
    lv_obj_t *cap = ui_box(S.panel);
    lv_obj_set_ignore_layout(cap, true);
    lv_obj_set_size(cap, UI_W, 76 + 28);
    lv_obj_set_style_bg_color(cap, C(COL_SURFACE_SOLID), 0);
    lv_obj_set_style_bg_opa(cap, LV_OPA_COVER, 0);
    lv_obj_set_style_radius(cap, 28, 0);
    lv_obj_set_style_border_color(cap, C(COL_BORDER), 0);
    lv_obj_set_style_border_opa(cap, OPA_BORDER_STRONG, 0);
    lv_obj_set_style_border_width(cap, 1, 0);
    lv_obj_set_style_border_side(cap, LV_BORDER_SIDE_TOP, 0);
    lv_obj_t *foot = ui_box(S.panel);
    lv_obj_set_ignore_layout(foot, true);
    lv_obj_set_pos(foot, 0, UI_H - SHEET_TOP);
    lv_obj_set_size(foot, UI_W, 40);
    lv_obj_set_style_bg_color(foot, C(COL_SURFACE_SOLID), 0);
    lv_obj_set_style_bg_opa(foot, LV_OPA_COVER, 0);

    lv_obj_t *head = ui_box(S.panel);
    lv_obj_set_clickable(head, true);
    lv_obj_set_event_bubble(head, false);
    lv_obj_set_size(head, UI_W, 76);
    lv_obj_set_style_pad_hor(head, 22, 0);
    lv_obj_set_style_pad_top(head, 14, 0);
    lv_obj_set_flex_flow(head, LV_FLEX_FLOW_ROW);
    lv_obj_set_flex_align(head, LV_FLEX_ALIGN_SPACE_BETWEEN, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    lv_obj_add_event_cb(head, drag, LV_EVENT_PRESSED, NULL);
    lv_obj_add_event_cb(head, drag, LV_EVENT_PRESSING, NULL);
    lv_obj_add_event_cb(head, drag, LV_EVENT_RELEASED, NULL);
    lv_obj_add_event_cb(head, drag, LV_EVENT_PRESS_LOST, NULL);
    lv_obj_t *handle = ui_box(head);
    lv_obj_set_ignore_layout(handle, true);
    lv_obj_set_size(handle, 44, 5);
    lv_obj_set_style_radius(handle, 3, 0);
    lv_obj_set_style_bg_color(handle, C(COL_SURFACE3), 0);
    lv_obj_set_style_bg_opa(handle, LV_OPA_COVER, 0);
    lv_obj_align(handle, LV_ALIGN_TOP_MID, 0, -6);
    lv_obj_t *title = ui_box(head);
    lv_obj_set_flex_flow(title, LV_FLEX_FLOW_ROW);
    lv_obj_set_flex_align(title, LV_FLEX_ALIGN_START, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    lv_obj_set_style_pad_column(title, 12, 0);
    lv_obj_t *logo = lv_image_create(title);
    lv_image_set_src(logo, ui_logo(40));
    ui_label(title, F_TITLE, COL_TEXT, "This hub");
    ui_icon_button(head, IC_X, close_clicked, NULL);

    S.body = ui_box(S.panel);
    // Solid and square, so a frame of it scrolling starts here: LVGL draws neither the panel nor what's under it.
    lv_obj_set_style_bg_color(S.body, C(COL_SURFACE_SOLID), 0);
    lv_obj_set_style_bg_opa(S.body, LV_OPA_COVER, 0);
    lv_obj_set_clickable(S.body, true);
    lv_obj_set_scrollable(S.body, true);
    lv_obj_set_scroll_elastic(S.body, true);
    lv_obj_set_scroll_momentum(S.body, true);
    lv_obj_set_event_bubble(S.body, false);
    lv_obj_set_scroll_dir(S.body, LV_DIR_VER);
    lv_obj_set_scrollbar_mode(S.body, LV_SCROLLBAR_MODE_OFF);
    lv_obj_set_size(S.body, UI_W, UI_H - SHEET_TOP - 76);
    lv_obj_set_flex_flow(S.body, LV_FLEX_FLOW_COLUMN);
    lv_obj_set_style_pad_hor(S.body, UI_PAD, 0);
    lv_obj_set_style_pad_bottom(S.body, 28, 0);
    lv_obj_set_style_pad_row(S.body, 10, 0);

    // How to open the app.
    lv_obj_t *open = section(S.body, NULL);
    lv_obj_set_flex_flow(open, LV_FLEX_FLOW_ROW);
    lv_obj_set_flex_align(open, LV_FLEX_ALIGN_START, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    lv_obj_set_style_pad_column(open, 16, 0);
    lv_obj_t *qr_card = ui_box(open);
    lv_obj_set_style_bg_color(qr_card, lv_color_white(), 0);
    lv_obj_set_style_bg_opa(qr_card, LV_OPA_COVER, 0);
    lv_obj_set_style_radius(qr_card, RADIUS, 0);
    lv_obj_set_style_pad_all(qr_card, 8, 0);
    S.qr = lv_qrcode_create(qr_card);
    lv_qrcode_set_size(S.qr, 128);
    lv_qrcode_set_dark_color(S.qr, C(COL_QR));
    lv_qrcode_set_light_color(S.qr, lv_color_white());
    lv_obj_t *col = ui_box(open);
    lv_obj_set_flex_grow(col, 1);
    lv_obj_set_flex_flow(col, LV_FLEX_FLOW_COLUMN);
    lv_obj_set_style_pad_row(col, 4, 0);
    ui_label(col, F_NAME, COL_TEXT, "Open BrewHooker");
    S.url = ui_label(col, F_BODY, COL_VIOLET_LIGHT, "");
    lv_obj_set_width(S.url, LV_PCT(100));
    S.ip = ui_label(col, F_SMALL, COL_MUTED, "");
    lv_obj_t *hint = ui_label(col, F_SMALL, COL_FAINT, "Scan the code with a phone, or type the address in a browser.");
    lv_obj_set_width(hint, LV_PCT(100));

    lv_obj_t *status = section(S.body, "STATUS");
    S.wifi = status_row(status, IC_WIFI, "Wi-Fi");
    S.address = status_row(status, IC_INFO, "Address");
    S.ble = status_row(status, IC_BLUETOOTH, "Bluetooth");
    S.devices = status_row(status, IC_ACTIVITY, "Devices");
    S.version = status_row(status, IC_CPU, "Version");

    lv_obj_t *screen = section(S.body, "THIS SCREEN");
    setting(screen, "Show");
    S.view = ui_segmented(screen, VIEW_NAMES, VIEW_COUNT, g_prefs.view, on_view);
    setting(screen, "Next page every");
    int rot = 0;
    for (int i = 0; i < UI_ROTATE_COUNT; i++)
        if (UI_ROTATE[i] == g_prefs.rotate) rot = i;
    S.rotate = ui_segmented(screen, ROTATE_NAMES, UI_ROTATE_COUNT, rot, on_rotate);
    setting(screen, "Charts show");
    S.range = ui_segmented(screen, RANGE_NAMES, RANGE_COUNT, g_prefs.range, on_range);
    lv_obj_t *hint2 = ui_label(screen, F_SMALL, COL_FAINT, "Auto: since the brew started, or the last day.");
    lv_obj_set_width(hint2, LV_PCT(100));
    setting(screen, "Brightness");
    lv_obj_t *b = ui_box(screen);
    lv_obj_set_width(b, LV_PCT(100));
    lv_obj_set_flex_flow(b, LV_FLEX_FLOW_ROW);
    lv_obj_set_flex_align(b, LV_FLEX_ALIGN_START, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    lv_obj_set_style_pad_column(b, 14, 0);
    lv_obj_set_style_pad_ver(b, 8, 0);
    ui_icon(b, IC_SUN, IS_20, C(COL_MUTED));
    S.slider = lv_slider_create(b);
    lv_obj_set_flex_grow(S.slider, 1);
    lv_obj_set_height(S.slider, 8);
    lv_slider_set_range(S.slider, 5, 100);
    lv_obj_set_style_bg_color(S.slider, C(COL_SURFACE3), 0);
    lv_obj_set_style_bg_opa(S.slider, LV_OPA_COVER, 0);
    // The web's sliders: accent-color: var(--violet).
    lv_obj_set_style_bg_color(S.slider, C(COL_VIOLET), LV_PART_INDICATOR);
    lv_obj_set_style_bg_color(S.slider, lv_color_white(), LV_PART_KNOB);
    lv_obj_set_style_border_color(S.slider, C(COL_BORDER), LV_PART_KNOB);
    lv_obj_set_style_border_opa(S.slider, OPA_BORDER_STRONG, LV_PART_KNOB);
    lv_obj_set_style_border_width(S.slider, g_pal->light ? 1 : 0, LV_PART_KNOB);
    lv_obj_set_style_pad_all(S.slider, 8, LV_PART_KNOB);
    lv_obj_set_style_shadow_width(S.slider, 0, LV_PART_KNOB);
    lv_obj_set_ext_click_area(S.slider, 16);
    lv_obj_add_event_cb(S.slider, on_brightness, LV_EVENT_VALUE_CHANGED, NULL);
    lv_obj_add_event_cb(S.slider, on_brightness_done, LV_EVENT_RELEASED, NULL);
    setting(screen, "Theme");
    S.theme = ui_segmented(screen, THEME_NAMES, 2, g_prefs.light, on_theme);
    setting(screen, "Colours");
    palettes(screen);

    lv_obj_t *wifi = ui_button(S.body, IC_WIFI, "Change Wi-Fi", false, change_wifi, NULL);
    lv_obj_set_width(wifi, LV_PCT(100));
    lv_obj_set_style_margin_top(wifi, 8, 0);

    lv_obj_t *demo = ui_button(S.body, IC_BEER, "", false, toggle_demo, NULL);
    lv_obj_set_width(demo, LV_PCT(100));
    S.demo = lv_obj_get_child(demo, 1);
    lv_obj_t *hint3 = ui_label(S.body, F_SMALL, COL_FAINT, "Made-up brews, to show the screen off. Your own devices keep recording.");
    lv_obj_set_width(hint3, LV_PCT(100));
    lv_obj_set_style_pad_hor(hint3, 6, 0);
    lv_obj_t *phone = ui_button(S.body, IC_KEY, "Phone access", false, phone_access, NULL);
    lv_obj_set_width(phone, LV_PCT(100));
    lv_obj_set_style_margin_top(phone, 8, 0);
    lv_obj_t *hint4 = ui_label(S.body, F_SMALL, COL_FAINT,
                               "The hub's own Wi-Fi, to change its Wi-Fi, put firmware on it or take its logs from a phone.");
    lv_obj_set_width(hint4, LV_PCT(100));
    lv_obj_set_style_pad_hor(hint4, 6, 0);
    danger_zone(S.body);
    ui_flatten(S.body, C(COL_SURFACE_SOLID));
    ui_hide(S.root, true);
}

void sheet_refresh(void)
{
    if (!S.open) return;
    const char *url = g_hub.url;
    bool changed = false;
    if (strcmp(url, S.qr_text)) {
        snprintf(S.qr_text, sizeof(S.qr_text), "%s", url);
        if (url[0]) lv_qrcode_update(S.qr, url, strlen(url));
        ui_hide(lv_obj_get_parent(S.qr), !url[0]);
        changed = true;
    }
    changed |= ui_label_text(S.url, url[0] ? url : "Not on Wi-Fi yet");
    char text[80], ssid[33];
    // The name's address in the QR code; the numbers too, for a phone that doesn't do .local names.
    if (g_hub.ip[0] && !strstr(url, g_hub.ip)) snprintf(text, sizeof(text), "or http://%s", g_hub.ip);
    else text[0] = 0;
    changed |= ui_label_text(S.ip, text);
    net_ssid(ssid, sizeof(ssid));
    if (net_wifi_connected()) {
        int rssi = net_rssi();
        snprintf(text, sizeof(text), "%s \xc2\xb7 %s", ssid, rssi >= -60 ? "strong" : rssi >= -72 ? "good" : "weak");
    } else snprintf(text, sizeof(text), "%s", ssid[0] ? "Not connected" : "None yet");
    changed |= ui_label_text(S.wifi, text);
    changed |= ui_label_text(S.address, g_hub.ip[0] ? g_hub.ip : "\xe2\x80\x93");
    changed |= ui_label_text(S.ble, g_hub.known ? g_hub.ble : "\xe2\x80\x93");
    snprintf(text, sizeof(text), "%d", g_hub.devices);
    changed |= ui_label_text(S.devices, g_hub.known ? text : "\xe2\x80\x93");
    changed |= ui_label_text(S.version, g_hub.known ? g_hub.version : "\xe2\x80\x93");
    // Its picture's out of date if it's moving.
    if (changed && lv_obj_is_hidden(S.panel)) ui_shot_stale(&S.shot);
}

/** What it shows and the settings as they are. */
static void fill(void)
{
    sheet_refresh();
    int rot = 0;
    for (int i = 0; i < UI_ROTATE_COUNT; i++)
        if (UI_ROTATE[i] == g_prefs.rotate) rot = i;
    ui_segmented_set(S.view, g_prefs.view);
    ui_segmented_set(S.rotate, rot);
    ui_segmented_set(S.range, g_prefs.range);
    ui_segmented_set(S.theme, g_prefs.light);
    lv_slider_set_value(S.slider, display_brightness(), LV_ANIM_OFF);
    ui_label_text(S.demo, g_prefs.demo ? "Leave demo mode" : "Show demo data");
}

void sheet_open(void)
{
    if (S.open && !S.closing) return;
    pager_stop();
    lv_anim_delete(&S, shot_y);
    S.open = true;
    S.closing = false;
    // Filled hidden, so LVGL doesn't draw it before its picture rises.
    ui_quietly(lv_obj_set_hidden, S.panel, true);
    ui_quietly(lv_obj_set_hidden, S.dim, true);
    ui_quietly(lv_obj_set_hidden, S.root, false);
    fill();
    lv_obj_scroll_to_y(S.body, 0, LV_ANIM_OFF);
    S.y = UI_H;
    as_picture();
    ui_anim(&S, shot_y, UI_H, SHEET_TOP, 380, 0, still);
}

void sheet_show(int32_t scroll)
{
    S.open = true;
    S.closing = false;
    S.y = SHEET_TOP;
    ui_hide(S.root, false);
    fill();
    lv_obj_update_layout(S.body);
    lv_obj_scroll_to_y(S.body, scroll, LV_ANIM_OFF);
    ui_cover_dashboard(SHEET_TOP + 28);
}

int32_t sheet_scroll(void) { return S.open && S.body ? lv_obj_get_scroll_y(S.body) : 0; }

bool sheet_is_open(void) { return S.open; }

// ---------------------------------------------------------------- the view menu

static struct {
    lv_obj_t *root, *card, *item[VIEW_COUNT], *check[VIEW_COUNT];
    bool open;
} M;

static const struct {
    icon_t icon;
    const char *name, *hint;
} VIEWS[VIEW_COUNT] = {
    {IC_TV, "One at a time", "Big, a device to a page"},
    {IC_GRID, "Grid", "As many as fit"},
    {IC_ROWS, "List", "All of them, scrolling"},
};

// It comes and goes at once: fading it would mean drawing the cards under it again every frame.
static void menu_close(void)
{
    if (!M.open) return;
    ui_hide(M.root, true);
    M.open = false;
}

static void menu_outside(lv_event_t *e) { menu_close(); }

static void menu_forget(void) { memset(&M, 0, sizeof(M)); }

static void menu_pick(lv_event_t *e)
{
    // Closed first: the pages fade in only when nothing covers them.
    menu_close();
    ui_set_view((ui_view_t)(intptr_t)lv_event_get_user_data(e));
}

static void menu_build(void)
{
    M.root = ui_box(lv_layer_top());
    lv_obj_set_size(M.root, UI_W, UI_H);
    lv_obj_set_clickable(M.root, true);
    lv_obj_set_event_bubble(M.root, false);
    lv_obj_add_event_cb(M.root, menu_outside, LV_EVENT_CLICKED, NULL);
    M.card = ui_box(M.root);
    lv_obj_set_clickable(M.card, true);
    lv_obj_set_event_bubble(M.card, false);
    lv_obj_set_width(M.card, 290);
    lv_obj_set_style_bg_color(M.card, C(COL_SURFACE_SOLID), 0);
    lv_obj_set_style_bg_opa(M.card, LV_OPA_COVER, 0);
    lv_obj_set_style_border_color(M.card, C(COL_BORDER), 0);
    lv_obj_set_style_border_opa(M.card, LV_OPA_50, 0);
    lv_obj_set_style_border_width(M.card, 1, 0);
    lv_obj_set_style_radius(M.card, RADIUS_L, 0);
    lv_obj_set_style_pad_all(M.card, 8, 0);
    lv_obj_set_style_pad_row(M.card, 4, 0);
    lv_obj_set_flex_flow(M.card, LV_FLEX_FLOW_COLUMN);
    lv_obj_set_clickable(M.card, true);
    lv_obj_set_event_bubble(M.card, false);
    for (int i = 0; i < VIEW_COUNT; i++) {
        lv_obj_t *it = M.item[i] = ui_box(M.card);
        lv_obj_set_clickable(it, true);
        lv_obj_set_event_bubble(it, false);
        lv_obj_set_width(it, LV_PCT(100));
        lv_obj_set_style_pad_all(it, 12, 0);
        lv_obj_set_style_pad_column(it, 14, 0);
        lv_obj_set_style_radius(it, RADIUS, 0);
        lv_obj_set_style_bg_color(it, C(COL_SURFACE2), 0);
        lv_obj_set_style_bg_color(it, C(COL_SURFACE3), LV_STATE_PRESSED);
        lv_obj_set_flex_flow(it, LV_FLEX_FLOW_ROW);
        lv_obj_set_flex_align(it, LV_FLEX_ALIGN_START, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
        ui_icon(it, VIEWS[i].icon, IS_24, C(COL_VIOLET2));
        lv_obj_t *t = ui_box(it);
        lv_obj_set_flex_grow(t, 1);
        lv_obj_set_flex_flow(t, LV_FLEX_FLOW_COLUMN);
        ui_label(t, F_BODY, COL_TEXT, VIEWS[i].name);
        ui_label(t, F_SMALL, COL_FAINT, VIEWS[i].hint);
        M.check[i] = ui_icon(it, IC_CHECK, IS_20, C(COL_SUCCESS));
        lv_obj_add_event_cb(it, menu_pick, LV_EVENT_CLICKED, (void *)(intptr_t)i);
    }
}

void viewmenu_open(lv_obj_t *anchor)
{
    pager_stop();
    if (!M.root) menu_build();
    for (int i = 0; i < VIEW_COUNT; i++) {
        lv_obj_set_style_bg_opa(M.item[i], i == g_prefs.view ? OPA_SURFACE2 : LV_OPA_TRANSP, 0);
        ui_hide(M.check[i], i != g_prefs.view);
    }
    lv_area_t a;
    lv_obj_get_coords(anchor, &a);
    lv_obj_update_layout(M.card);
    lv_obj_set_pos(M.card, UI_W - UI_PAD - lv_obj_get_width(M.card), a.y2 + 10);
    M.open = true;
    ui_hide(M.root, false);
}

bool viewmenu_is_open(void) { return M.open; }

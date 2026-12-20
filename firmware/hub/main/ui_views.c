// The dashboard's views: Focus (a device to a page), Grid (as many as fit, a page at a time) and List (all of them,
// scrolling). With no devices, how to add one. Tapping a tile or a row slides that device's card up over the rest.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "esp_heap_caps.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "storage.h"
#include "ui_internal.h"

#define GRID_MAX 6
#define GAP 12

typedef struct {
    ui_view_t view;
    int per, cols, rows;
    lv_obj_t *slot, *page;  // page: the slot's one child, what its picture is of
    cardw_t *cw[GRID_MAX];
    lv_obj_t *list;
    rowv_t *row[UI_MAX_CARDS];
    int n_rows;
} slotc_t;

static struct {
    lv_obj_t *area, *dots, *empty, *empty_title, *empty_qr, *empty_url, *empty_hint, *empty_restart;
    int w, h;
    ui_view_t view;
    int per, cols, rows, pages;
    int kept;  // built again: 1 + the device that was first on screen
    char empty_text[80];
} V;

// ---------------------------------------------------------------- layout

/** The web's kioskLayout: as many tiles as fit at a readable size, spread evenly over the pages, the biggest grid. */
static void grid_layout(int n)
{
    const int min_w = 200, min_h = 196;
    int W = V.w - 2 * UI_PAD, H = V.h - 8;
    int max_c = (W + GAP) / (min_w + GAP), max_r = (H + GAP) / (min_h + GAP);
    max_c = max_c < 1 ? 1 : max_c;
    max_r = max_r < 1 ? 1 : max_r;
    int cap = max_c * max_r;
    n = n < 1 ? 1 : n;
    V.pages = (n + cap - 1) / cap;
    V.per = (n + V.pages - 1) / V.pages;
    float best = -1e9f;
    V.cols = 1;
    V.rows = V.per;
    for (int c = 1; c <= V.per && c <= max_c; c++) {
        int r = (V.per + c - 1) / c;
        if (r > max_r) continue;
        float w = (W - GAP * (c - 1)) / (float)c, h = (H - GAP * (r - 1)) / (float)r;
        float score = (w < h ? w : h) - (c * r - V.per) * 0.5f;
        if (score > best) {
            best = score;
            V.cols = c;
            V.rows = r;
        }
    }
}

static void layout(void)
{
    V.view = (ui_view_t)g_prefs.view;
    if (V.view == VIEW_GRID) grid_layout(g_n_cards);
    else if (V.view == VIEW_FOCUS) {
        V.per = V.cols = V.rows = 1;
        V.pages = g_n_cards;
    } else {
        V.per = g_n_cards;
        V.cols = V.rows = 1;
        V.pages = 1;
    }
}

// ---------------------------------------------------------------- a page

/** A page's gone (and its cards or rows with it): so is what's kept about it. */
static void page_deleted(lv_event_t *e)
{
    slotc_t *s = lv_event_get_user_data(e);
    if (lv_obj_get_user_data(s->slot) == s) lv_obj_set_user_data(s->slot, NULL);
    free(s);
}

static void slotc_free(lv_obj_t *slot)
{
    slotc_t *s = lv_obj_get_user_data(slot);
    if (s) lv_obj_delete(s->page);
}

static slotc_t *slotc_build(lv_obj_t *slot)
{
    slotc_free(slot);
    slotc_t *s = heap_caps_calloc(1, sizeof(*s), MALLOC_CAP_SPIRAM);
    if (!s) return NULL;
    s->slot = slot;
    s->view = V.view;
    s->per = V.per;
    s->cols = V.cols;
    s->rows = V.rows;
    int W = V.w - 2 * UI_PAD, H = V.h - 8;
    if (V.view == VIEW_LIST) {
        s->page = s->list = ui_box(slot);
        lv_obj_set_scrollable(s->list, true);
        lv_obj_set_scroll_elastic(s->list, true);
        lv_obj_set_scroll_momentum(s->list, true);
        lv_obj_set_scroll_dir(s->list, LV_DIR_VER);
        lv_obj_set_scrollbar_mode(s->list, LV_SCROLLBAR_MODE_OFF);
        lv_obj_set_size(s->list, V.w, V.h);
        lv_obj_set_flex_flow(s->list, LV_FLEX_FLOW_COLUMN);
        lv_obj_set_style_pad_hor(s->list, UI_PAD, 0);
        lv_obj_set_style_pad_ver(s->list, 4, 0);
        lv_obj_set_style_pad_row(s->list, 10, 0);
        // After the padding: it's placed by it.
        ui_backdrop(s->list, 0, lv_obj_get_y(V.area));
    } else {
        s->page = ui_box(slot);
        lv_obj_set_pos(s->page, UI_PAD, 4);
        lv_obj_set_size(s->page, W, H);
        ui_backdrop(s->page, UI_PAD, lv_obj_get_y(V.area) + 4);
        if (V.view == VIEW_FOCUS) {
            s->cw[0] = cardw_create(s->page, W, H, CARD_FOCUS);
        } else {
            int tw = (W - GAP * (V.cols - 1)) / V.cols, th = (H - GAP * (V.rows - 1)) / V.rows;
            for (int i = 0; i < V.per && i < GRID_MAX; i++) {
                s->cw[i] = cardw_create(s->page, tw, th, CARD_TILE);
                lv_obj_set_pos(cardw_obj(s->cw[i]), (i % V.cols) * (tw + GAP), (i / V.cols) * (th + GAP));
            }
        }
    }
    lv_obj_set_user_data(slot, s);
    lv_obj_add_event_cb(s->page, page_deleted, LV_EVENT_DELETE, s);
    return s;
}

static bool fill(lv_obj_t *slot, int page, bool rebuild)
{
    slotc_t *s = lv_obj_get_user_data(slot);
    bool changed = rebuild;
    if (!s || s->view != V.view || s->per != V.per || s->cols != V.cols || s->rows != V.rows) {
        s = slotc_build(slot);
        changed = true;
    }
    if (!s) return true;
    if (V.view == VIEW_LIST) {
        if (s->n_rows != g_n_cards) {
            for (int i = 0; i < s->n_rows; i++) rowv_delete(s->row[i]);
            s->n_rows = 0;
            for (int i = 0; i < g_n_cards; i++) s->row[s->n_rows++] = rowv_create(s->list, V.w - 2 * UI_PAD);
            changed = true;
        }
        for (int i = 0; i < s->n_rows; i++) changed |= rowv_fill(s->row[i], i);
        if (rebuild) lv_obj_scroll_to_y(s->list, 0, LV_ANIM_OFF);
        return changed;
    }
    for (int i = 0; i < s->per && i < GRID_MAX; i++) changed |= cardw_fill(s->cw[i], page * s->per + i);
    return changed;
}

// ---------------------------------------------------------------- with no devices

static void restart_clicked(lv_event_t *e) { esp_restart(); }

static void empty_build(lv_obj_t *parent)
{
    V.empty = ui_box(parent);
    lv_obj_set_size(V.empty, V.w, V.h);
    lv_obj_set_flex_flow(V.empty, LV_FLEX_FLOW_COLUMN);
    lv_obj_set_flex_align(V.empty, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    lv_obj_set_style_pad_hor(V.empty, 36, 0);
    lv_obj_set_style_pad_row(V.empty, 12, 0);
    lv_obj_t *logo = lv_image_create(V.empty);
    lv_image_set_src(logo, ui_logo(96));
    V.empty_title = ui_label(V.empty, F_TITLE, COL_TEXT, "");
    V.empty_hint = ui_label(V.empty, F_BODY, COL_MUTED, "");
    lv_obj_set_width(V.empty_hint, LV_PCT(100));
    lv_obj_set_style_text_align(V.empty_hint, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_t *qr_card = ui_box(V.empty);
    lv_obj_set_style_bg_color(qr_card, lv_color_white(), 0);
    lv_obj_set_style_bg_opa(qr_card, LV_OPA_COVER, 0);
    lv_obj_set_style_radius(qr_card, RADIUS_L, 0);
    lv_obj_set_style_pad_all(qr_card, 14, 0);
    lv_obj_set_style_margin_top(qr_card, 10, 0);
    V.empty_qr = lv_qrcode_create(qr_card);
    lv_qrcode_set_size(V.empty_qr, 168);
    lv_qrcode_set_dark_color(V.empty_qr, C(COL_QR));
    lv_qrcode_set_light_color(V.empty_qr, lv_color_white());
    V.empty_url = ui_label(V.empty, F_BODY_L, COL_VIOLET_LIGHT, "");
    V.empty_restart = ui_button(V.empty, IC_REFRESH, "Restart", true, restart_clicked, NULL);
    lv_obj_set_style_margin_top(V.empty_restart, 10, 0);
    ui_hide(V.empty, true);
}

static void empty_fill(void)
{
    // The hub keeps everything on the card: without one it can't start (the card's looked for before the screen starts).
    bool card = storage_mounted();
    ui_hide(V.empty_restart, card);
    ui_hide(V.empty_url, !card);
    if (!card) {
        ui_label_text(V.empty_title, "No microSD card");
        ui_label_text(V.empty_hint, "The hub keeps its data on one. Put in a microSD card formatted as FAT32, then restart.");
        ui_hide(V.empty_hint, false);
        ui_hide(lv_obj_get_parent(V.empty_qr), true);
        return;
    }
    // Until the hub's first word (JavaScript starts a little after the screen), it's starting, not empty.
    ui_label_text(V.empty_title, g_hub.known ? "No devices yet" : "Starting...");
    ui_hide(V.empty_hint, !g_hub.known);
    const char *url = g_hub.known ? g_hub.url : "";
    if (strcmp(url, V.empty_text)) {
        snprintf(V.empty_text, sizeof(V.empty_text), "%s", url);
        if (url[0]) lv_qrcode_update(V.empty_qr, url, strlen(url));
        ui_hide(lv_obj_get_parent(V.empty_qr), !url[0]);
        ui_label_text(V.empty_url, url);
    }
    ui_label_text(V.empty_hint, url[0] ? "Scan the code or open the address on a phone or computer, and add your pills there."
                                       : "Once the hub is on Wi-Fi, add your pills in the app.");
    ui_hide(lv_obj_get_parent(V.empty_qr), !url[0]);
}

// ---------------------------------------------------------------- the dashboard

static void detail_forget(void);

void views_create(lv_obj_t *area, lv_obj_t *dots)
{
    // Built again (in another theme): what was there before has gone, but the device on screen stays on screen.
    int kept = V.area && V.view != VIEW_LIST ? 1 + pager_page() * V.per : 0;
    memset(&V, 0, sizeof(V));
    V.kept = kept;
    detail_forget();
    V.area = area;
    V.dots = dots;
    lv_obj_update_layout(area);
    V.w = lv_obj_get_width(area);
    V.h = lv_obj_get_height(area);
    pager_create(area, V.w, V.h, dots, fill);
    empty_build(area);
    layout();
}

void views_reset(bool animate)
{
    // The device on screen stays on screen.
    int first = V.kept ? V.kept - 1 : V.view == VIEW_LIST ? 0 : pager_page() * V.per;
    V.kept = 0;
    layout();
    int page = V.per > 0 ? first / V.per : 0;
    bool empty = g_n_cards == 0;
    ui_hide(V.empty, !empty);
    pager_reset(empty ? 0 : V.pages, page);
    if (empty) empty_fill();
    // Faded in as pictures, which would be drawn over whatever covers it.
    if (animate && !ui_dashboard_covered()) pager_enter();
}

void views_refresh(void)
{
    if (g_n_cards == 0) {
        empty_fill();
        return;
    }
    pager_refill();
    detail_refresh();
}

bool views_busy(void) { return pager_busy(); }
void views_next(void) { pager_go(1, true); }
int views_pages(void) { return pager_count(); }

// ---------------------------------------------------------------- a device's card over the dashboard

// The card's page rises over the dashboard and falls away again as a picture of itself; swiping it down moves the
// picture. Still, it's the page itself (live, and to tap).
static struct {
    lv_obj_t *root, *panel;
    cardw_t *cw;
    ui_shot_t shot;
    char id[24];
    bool open, closing, moving;
    int32_t start_y, y, last_y;
    int64_t last_us;
    float vel;
} D;

static void shot_y(void *var, int32_t v)
{
    D.y = v;
    ui_rise_move(v);
}

static void detail_forget(void)
{
    // Its objects have gone with the rest (its card's with them).
    if (D.shot.buf) lv_draw_buf_destroy(D.shot.buf);
    memset(&D, 0, sizeof(D));
}

/** The picture in place of the page, to move it (LVGL leaves the page be meanwhile). */
static void as_picture(void)
{
    ui_cover_dashboard(-1);
    if (!D.shot.fresh) ui_shot_step(&D.shot, D.panel, 0);
    ui_quietly(lv_obj_set_hidden, D.panel, true);
    ui_rise_begin(&D.shot, D.y);
}

/** Changed while it's open and still: its picture's drawn again a strip at a time, so closing it doesn't wait. */
static void redraw_picture(lv_timer_t *t)
{
    if (D.open && !D.closing && !D.moving && !D.shot.fresh && !lv_obj_is_hidden(D.panel)) ui_shot_step(&D.shot, D.panel, 120);
}

/** Both frame buffers have the page where it stopped: the page itself again, without LVGL drawing it. */
static void settled(void)
{
    if (D.moving || D.closing) return;
    ui_rise_end();
    // Filled again while it moved: drawn afresh.
    if (D.shot.fresh) ui_quietly(lv_obj_set_hidden, D.panel, false);
    else lv_obj_set_hidden(D.panel, false);
    ui_cover_dashboard(0);
}

static void still(lv_anim_t *a) { ui_settle(settled); }

static void closed(lv_anim_t *a)
{
    ui_rise_end();
    // LVGL has drawn the dashboard everywhere the page went from.
    ui_quietly(lv_obj_set_hidden, D.root, true);
    D.open = D.closing = false;
}

void detail_close(void)
{
    if (!D.open || D.closing) return;
    D.closing = true;
    as_picture();
    ui_anim(&D, shot_y, D.y, UI_H, 300, 0, closed);
}

static void back(lv_event_t *e) { detail_close(); }

// Swiping the card down puts it away.
static void drag(lv_event_t *e)
{
    lv_event_code_t code = lv_event_get_code(e);
    lv_point_t p;
    lv_indev_get_point(lv_indev_active(), &p);
    int64_t now = esp_timer_get_time();
    if (code == LV_EVENT_PRESSED) {
        D.moving = false;
        D.start_y = D.last_y = p.y;
        D.last_us = now;
        D.vel = 0;
    } else if (code == LV_EVENT_PRESSING && !D.closing) {
        int32_t dy = p.y - D.start_y;
        if (!D.moving) {
            if (dy < 10 && dy > -10) return;
            D.moving = true;
            D.start_y = p.y;
            dy = 0;
            as_picture();
        }
        shot_y(NULL, dy > 0 ? dy : dy / 4);
        float dt = (now - D.last_us) / 1000.0f;
        if (dt > 0.5f) {
            D.vel = D.vel * 0.3f + (p.y - D.last_y) / dt * 0.7f;
            D.last_y = p.y;
            D.last_us = now;
        }
    } else if ((code == LV_EVENT_RELEASED || code == LV_EVENT_PRESS_LOST) && D.moving) {
        D.moving = false;
        if (now - D.last_us > 90000) D.vel = 0;
        if (D.y > 140 || D.vel > 0.5f) detail_close();
        else ui_anim(&D, shot_y, D.y, 0, 260, 0, still);
    }
}

static void detail_build(void)
{
    D.root = ui_box(lv_layer_top());
    lv_obj_set_size(D.root, UI_W, UI_H);
    // Takes the taps while the page is a picture moving (the dashboard under it isn't to be touched).
    lv_obj_set_clickable(D.root, true);
    D.panel = ui_box(D.root);
    lv_obj_set_size(D.panel, UI_W, UI_H);
    lv_obj_set_clickable(D.panel, true);
    lv_obj_set_event_bubble(D.panel, false);
    // A page of its own over the dashboard, on the same glow.
    lv_obj_set_style_bg_color(D.panel, C(COL_BG), 0);
    lv_obj_set_style_bg_opa(D.panel, LV_OPA_COVER, 0);
    ui_backdrop(D.panel, 0, 0);
    lv_obj_add_event_cb(D.panel, drag, LV_EVENT_PRESSED, NULL);
    lv_obj_add_event_cb(D.panel, drag, LV_EVENT_PRESSING, NULL);
    lv_obj_add_event_cb(D.panel, drag, LV_EVENT_RELEASED, NULL);
    lv_obj_add_event_cb(D.panel, drag, LV_EVENT_PRESS_LOST, NULL);
    lv_obj_t *top = ui_box(D.panel);
    lv_obj_set_size(top, UI_W, UI_TOP);
    lv_obj_set_style_pad_hor(top, UI_PAD, 0);
    lv_obj_set_flex_flow(top, LV_FLEX_FLOW_ROW);
    lv_obj_set_flex_align(top, LV_FLEX_ALIGN_START, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    lv_obj_set_style_pad_column(top, 12, 0);
    ui_icon_button(top, IC_LEFT, back, NULL);
    ui_label(top, F_BODY, COL_MUTED, "All devices");
    // A handle, as on a phone's sheet: this pulls down.
    lv_obj_t *handle = ui_box(top);
    lv_obj_set_ignore_layout(handle, true);
    lv_obj_set_size(handle, 44, 5);
    lv_obj_set_style_radius(handle, 3, 0);
    lv_obj_set_style_bg_color(handle, C(COL_SURFACE3), 0);
    lv_obj_set_style_bg_opa(handle, LV_OPA_COVER, 0);
    lv_obj_align(handle, LV_ALIGN_TOP_MID, 0, 8);
    D.cw = cardw_create(D.panel, V.w - 2 * UI_PAD, UI_H - UI_TOP - UI_PAD, CARD_FOCUS);
    lv_obj_set_pos(cardw_obj(D.cw), UI_PAD, UI_TOP + 4);
    ui_hide(D.root, true);
    static lv_timer_t *redraw;
    if (!redraw) redraw = lv_timer_create(redraw_picture, 40, NULL);
}

void detail_open(int card)
{
    if (card < 0 || card >= g_n_cards || pager_busy() || (D.open && !D.closing)) return;
    if (!D.root) detail_build();
    lv_anim_delete(&D, shot_y);
    snprintf(D.id, sizeof(D.id), "%s", g_cards[card].id);
    // Filled hidden, so LVGL doesn't draw it before its picture rises.
    ui_quietly(lv_obj_set_hidden, D.panel, true);
    ui_quietly(lv_obj_set_hidden, D.root, false);
    cardw_fill(D.cw, card);
    ui_shot_stale(&D.shot);
    D.open = true;
    D.closing = false;
    D.y = UI_H;
    as_picture();
    ui_anim(&D, shot_y, UI_H, 0, 380, 0, still);
}

bool detail_is_open(void) { return D.open; }

void detail_refresh(void)
{
    if (!D.open || D.closing) return;
    for (int i = 0; i < g_n_cards; i++)
        if (!strcmp(g_cards[i].id, D.id)) {
            if (cardw_fill(D.cw, i)) ui_shot_stale(&D.shot);
            return;
        }
    detail_close();
}

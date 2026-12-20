// The pages the dashboard slides through: three slots (the page before, this one, the one after) that follow the
// finger, fly on with a flick and settle with the web's ease, round and round with no end. Each slot is filled again
// as it comes round. What moves is a picture of each page (ui_shot.c), drawn while the screen is still and copied
// into each frame by the PPA as the pages move (LVGL drawing them would take several frames' time): the pages
// themselves are back once they stop. The dots under the pages stretch towards the page that's coming, as they move.
#include <limits.h>
#include <math.h>
#include <stdlib.h>
#include <string.h>
#include "display.h"
#include "esp_timer.h"
#include "ui_internal.h"

#define SLOTS 3
#define LOCK_PX 10         // how far a finger goes before it's a swipe (or a scroll)
#define FLICK 0.35f        // px/ms: a flick turns the page however short it was
#define DOT 8
#define DOT_ON 26
#define STRIP_ROWS 120     // a picture's rows drawn between frames: a page's take a frame's time or so

static struct {
    lv_obj_t *area, *slot[SLOTS], *dots, *dot[UI_MAX_CARDS];
    int slot_page[SLOTS];
    ui_shot_t shot[SLOTS];
    lv_area_t rect[SLOTS];  // where each picture's page rests in its slot
    int w, h, count, page, target, n_dots, area_y;
    int32_t off, dy;
    uint8_t alpha;
    bool pressing, decided, horizontal, moved, animating, pictures;
    lv_point_t start;
    int32_t start_off, last_x;
    int64_t last_us;
    float vel;
    pager_fill_cb fill;
} P;

static inline int wrap(int p) { return P.count > 0 ? ((p % P.count) + P.count) % P.count : 0; }

static void dots_update(void)
{
    if (P.n_dots < 2 || P.w <= 0) return;
    float pos = P.page - (float)P.off / P.w;
    // The web's TV mode's dots: --surface-3 (over the background), and --violet-2 for the page on screen.
    lv_color_t off = lv_color_mix(C(COL_SURFACE3), C(COL_BG), OPA_SURFACE3);
    for (int i = 0; i < P.n_dots; i++) {
        float d = fabsf(i - pos);
        d = fminf(d, P.n_dots - d);
        float near = d < 1 ? 1 - d : 0;
        lv_obj_set_width(P.dot[i], DOT + (int)lroundf((DOT_ON - DOT) * near));
        lv_obj_set_style_bg_color(P.dot[i], lv_color_mix(C(COL_VIOLET2), off, (uint8_t)(near * 255)), 0);
    }
}

/** What the views put in a slot: one object, the page. */
static lv_obj_t *content(int k) { return P.slot_page[k] >= 0 ? lv_obj_get_child(P.slot[k], 0) : NULL; }

/**
 * Each frame while the pages move (display.c calls it as the frame is about to be shown): the pages' pictures where
 * they are now, and the background around them, so every pixel of the pages' area is copied once.
 */
static void compose(uint16_t *frame, void *arg)
{
    const void *bg = ui_background();
    int top = P.area_y, bottom = P.area_y + P.h;
    int y0 = INT_MAX, y1 = INT_MIN, n = 0;
    struct {
        int x0, x1;
    } cover[SLOTS];
    for (int k = 0; k < SLOTS; k++) {
        if (P.slot_page[k] < 0 || !P.shot[k].buf) continue;
        const lv_area_t *r = &P.rect[k];
        int x = (k - 1) * P.w + P.off + r->x1, y = top + r->y1 + P.dy, w = lv_area_get_width(r), h = lv_area_get_height(r);
        // Only within the pages' area (rising in, a page starts a little low).
        if (y + h > bottom) h = bottom - y;
        if (x >= UI_W || x + w <= 0 || h <= 0) continue;
        if (P.alpha < 255) display_blend(frame, bg, P.shot[k].buf, 0, 0, w, h, x, y, P.alpha);
        else display_copy(frame, P.shot[k].buf, 0, 0, w, h, x, y);
        cover[n].x0 = x < 0 ? 0 : x;
        cover[n].x1 = x + w > UI_W ? UI_W : x + w;
        n++;
        y0 = y < y0 ? y : y0;
        y1 = y + h > y1 ? y + h : y1;
    }
    if (!n) {
        display_copy(frame, bg, 0, top, UI_W, P.h, 0, top);
        return;
    }
    // The pages share their rows. Above and below them nothing moves (each frame buffer has it already), except when
    // they rise in; beside and between them, the background shows where they've moved from.
    if (P.dy && y0 > top) display_copy(frame, bg, 0, top, UI_W, y0 - top, 0, top);
    if (P.dy && y1 < bottom) display_copy(frame, bg, 0, y1, UI_W, bottom - y1, 0, y1);
    for (int i = 1; i < n; i++)
        for (int j = i; j > 0 && cover[j].x0 < cover[j - 1].x0; j--) {
            int a = cover[j].x0, b = cover[j].x1;
            cover[j] = cover[j - 1];
            cover[j - 1].x0 = a;
            cover[j - 1].x1 = b;
        }
    int x = 0;
    for (int i = 0; i < n; i++) {
        if (cover[i].x0 > x) display_copy(frame, bg, x, y0, cover[i].x0 - x, y1 - y0, x, y0);
        x = cover[i].x1 > x ? cover[i].x1 : x;
    }
    if (x < UI_W) display_copy(frame, bg, x, y0, UI_W - x, y1 - y0, x, y0);
}

static void place(void)
{
    if (P.pictures) {
        // LVGL leaves the pages where they are (compose draws them): it only needs to show a frame.
        lv_obj_invalidate(P.dots);
    } else {
        for (int k = 0; k < SLOTS; k++) lv_obj_set_x(P.slot[k], (k - 1) * P.w + P.off);
    }
    dots_update();
}

/**
 * Draws the slot's picture, the next `rows` of it (0: the rest): the page as it rests, over the background behind it
 * there. True once it's all drawn.
 */
static bool picture(int k, int32_t rows)
{
    lv_obj_t *c = content(k);
    if (!c) return false;
    if (P.shot[k].fresh) return true;
    // Two pages: the one before is the one after, so a picture of it is copied (a few ms, not most of a tenth).
    for (int j = 0; j < SLOTS; j++) {
        const lv_draw_buf_t *o = P.shot[j].buf;
        if (j == k || P.slot_page[j] != P.slot_page[k] || !P.shot[j].fresh || !o) continue;
        lv_draw_buf_t *b = P.shot[k].buf;
        if (b && b->header.w == o->header.w && b->header.h == o->header.h && b->data_size == o->data_size) {
            memcpy(b->data, o->data, o->data_size);
        } else {
            if (b) lv_draw_buf_destroy(b);
            P.shot[k].buf = b = lv_draw_buf_dup(o);
            if (!b) break;
        }
        P.shot[k] = (ui_shot_t){.buf = b, .ext = P.shot[j].ext, .fresh = true};
        P.rect[k] = P.rect[j];
        return true;
    }
    if (!P.shot[k].next) {
        lv_obj_update_layout(c);
        lv_obj_get_coords(c, &P.rect[k]);
        // Where it rests in its slot (the slot may be off to a side).
        lv_area_t slot;
        lv_obj_get_coords(P.slot[k], &slot);
        lv_area_move(&P.rect[k], -slot.x1, -slot.y1);
    }
    bool done = ui_shot_step(&P.shot[k], c, rows);
    if (done) lv_area_increase(&P.rect[k], P.shot[k].ext, P.shot[k].ext);
    return done;
}

/** The pictures in place of the pages, to move them. */
static void pictures_on(void)
{
    if (P.pictures) return;
    for (int k = 0; k < SLOTS; k++)
        if (content(k) && !P.shot[k].fresh) picture(k, 0);
    P.pictures = true;
    display_set_composer(compose, NULL);
    place();
}

/**
 * The pages themselves where the pictures were. `quiet`: both frame buffers have the pictures as they rest (ui_settle),
 * so LVGL needn't draw the pages again; otherwise it does, into both (the composed frames are nothing it knows of).
 */
static void pictures_off(bool quiet)
{
    if (!P.pictures) return;
    display_end_composer(compose);
    P.pictures = false;
    P.alpha = 255;
    P.dy = 0;
    lv_display_t *d = lv_display_get_default();
    if (quiet) lv_display_enable_invalidation(d, false);
    for (int k = 0; k < SLOTS; k++) lv_obj_set_x(P.slot[k], (k - 1) * P.w + P.off);
    // Moved now: LVGL would otherwise move them at its next refresh, and draw them again.
    if (quiet) lv_obj_update_layout(P.area);
    if (quiet) lv_display_enable_invalidation(d, true);
    else lv_obj_invalidate(P.area);
    dots_update();
}

/** Still again, once both frame buffers have the pages where they've stopped. */
static void settled(void)
{
    // A finger caught it meanwhile: it's moving again.
    if (P.pressing) return;
    P.animating = false;
    // A page filled again while it moved is drawn afresh.
    pictures_off(P.shot[1].fresh);
}

/**
 * While the screen is still, the pictures of pages that changed are drawn again, a strip at a time (the next page's
 * first): a whole page takes most of a tenth of a second, which a finger would feel.
 */
static void redraw_pictures(lv_timer_t *t)
{
    if (P.pressing || P.animating || P.pictures) return;
    static const int ORDER[SLOTS] = {2, 1, 0};
    for (int i = 0; i < SLOTS; i++) {
        int k = ORDER[i];
        if (content(k) && !P.shot[k].fresh) {
            picture(k, STRIP_ROWS);
            return;
        }
    }
}

/** A page scrolled (the List view): its picture is drawn again. */
static void on_scrolled(lv_event_t *e)
{
    lv_obj_t *o = lv_event_get_target_obj(e);
    for (; o && o != P.area; o = lv_obj_get_parent(o))
        for (int k = 0; k < SLOTS; k++)
            if (o == P.slot[k]) ui_shot_stale(&P.shot[k]);
}

static void fill(int k, int page, bool rebuild)
{
    bool moved = P.slot_page[k] != page;
    P.slot_page[k] = page;
    ui_hide(P.slot[k], page < 0);
    bool changed = page >= 0 && P.fill ? P.fill(P.slot[k], page, rebuild) : true;
    if (changed || moved || rebuild) ui_shot_stale(&P.shot[k]);
}

static void anim_exec(void *var, int32_t v)
{
    P.off = v;
    place();
}

/** The pages turned by `dir` (or settled back): the slots come round, the one that went furthest filled afresh. */
static void turned(void)
{
    int dir = P.target;
    P.target = 0;
    if (dir) {
        P.page = wrap(P.page + dir);
        lv_obj_t *s[SLOTS];
        int sp[SLOTS];
        ui_shot_t sh[SLOTS];
        lv_area_t r[SLOTS];
        for (int k = 0; k < SLOTS; k++) {
            s[k] = P.slot[(k + dir + SLOTS) % SLOTS];
            sp[k] = P.slot_page[(k + dir + SLOTS) % SLOTS];
            sh[k] = P.shot[(k + dir + SLOTS) % SLOTS];
            r[k] = P.rect[(k + dir + SLOTS) % SLOTS];
        }
        for (int k = 0; k < SLOTS; k++) {
            P.slot[k] = s[k];
            P.slot_page[k] = sp[k];
            P.shot[k] = sh[k];
            P.rect[k] = r[k];
        }
        P.off = 0;
        place();
        // The slot that went off the far side comes round for the page after the next.
        int k = dir > 0 ? SLOTS - 1 : 0;
        int page = wrap(P.page + dir);
        fill(k, page, P.slot_page[k] != page);
    } else {
        P.off = 0;
        place();
    }
}

static void anim_done(lv_anim_t *a)
{
    turned();
    // Still: the pages themselves again (live, and to tap), once both frames have them.
    ui_settle(settled);
}

void pager_stop(void)
{
    if (!P.animating && !P.pictures) return;
    lv_anim_delete(&P, NULL);
    if (P.target) P.off = -P.target * P.w;
    turned();
    P.animating = false;
    pictures_off(false);
}

/** Slides to the page in `dir` (0: back to this one), carrying on at the finger's speed. */
static void slide(int dir, float speed, bool slow)
{
    P.target = dir;
    int32_t to = -dir * P.w, dist = abs(to - P.off);
    uint32_t ms;
    // The ease starts at four times its average speed: that's the finger's.
    if (slow) ms = 640;
    else if (dir == 0) ms = dist * 1.1f < 160 ? 160 : dist * 1.1f > 320 ? 320 : (uint32_t)(dist * 1.1f);
    else {
        float v = speed < 1.2f ? 1.2f : speed;
        float t = 4 * dist / v;
        ms = t < 200 ? 200 : t > 440 ? 440 : (uint32_t)t;
    }
    if (dist == 0) {
        anim_done(NULL);
        return;
    }
    pictures_on();
    P.animating = true;
    ui_anim(&P, anim_exec, P.off, to, ms, 0, anim_done);
}

static int32_t rubber(int32_t dx)
{
    // Only one page: it gives a little, and less the further it's pulled.
    float f = dx / (float)P.w;
    return (int32_t)(P.w * 0.18f * (f / (fabsf(f) + 0.6f)));
}

static void on_touch(lv_event_t *e)
{
    lv_event_code_t code = lv_event_get_code(e);
    lv_indev_t *indev = lv_indev_active();
    if (!indev) return;
    lv_point_t p;
    lv_indev_get_point(indev, &p);
    int64_t now = esp_timer_get_time();
    if (code == LV_EVENT_PRESSED) {
        if (P.animating) {
            // Caught as it slides (or fades in, or settles): it stays where it is, under the finger.
            lv_anim_delete(&P, NULL);
            P.animating = false;
            P.target = 0;
            P.alpha = 255;
            P.dy = 0;
        }
        P.pressing = true;
        P.decided = P.horizontal = false;
        // Pressed before the page under the finger has settled (its slots still the last page's): not a tap.
        P.moved = P.pictures;
        P.start = p;
        P.start_off = P.off;
        P.last_us = now;
        P.last_x = p.x;
        P.vel = 0;
    } else if (code == LV_EVENT_PRESSING) {
        if (!P.pressing) return;
        int32_t dx = p.x - P.start.x, dy = p.y - P.start.y;
        if (!P.decided) {
            if (abs(dx) > LOCK_PX && abs(dx) > abs(dy)) {
                P.decided = P.horizontal = P.moved = true;
                P.start.x = p.x;
                P.start_off = P.off;
                lv_obj_t *pressed = lv_indev_get_active_obj();
                if (pressed) lv_obj_remove_state(pressed, LV_STATE_PRESSED);
                pictures_on();
            } else if (abs(dy) > LOCK_PX) {
                // Up or down: nothing scrolls, but it's no tap either.
                P.decided = P.moved = true;
            }
            return;
        }
        if (!P.horizontal) return;
        dx = p.x - P.start.x;
        P.off = P.count > 1 ? P.start_off + dx : rubber(P.start_off + dx);
        // One page either way: the slots hold no more.
        P.off = P.off < -P.w ? -P.w : P.off > P.w ? P.w : P.off;
        float dt = (now - P.last_us) / 1000.0f;
        if (dt > 0.5f) {
            P.vel = P.vel * 0.3f + (p.x - P.last_x) / dt * 0.7f;
            P.last_us = now;
            P.last_x = p.x;
        }
        place();
    } else if (code == LV_EVENT_RELEASED || code == LV_EVENT_PRESS_LOST) {
        if (!P.pressing) return;
        P.pressing = false;
        if (!P.horizontal) {
            // Caught mid-slide and let go: on to whichever page is nearer.
            if (P.off) slide(P.off < -P.w / 2 ? 1 : P.off > P.w / 2 ? -1 : 0, 0, false);
            else if (P.pictures) ui_settle(settled);
            return;
        }
        // The finger stopped before letting go: no flick.
        if (now - P.last_us > 90000) P.vel = 0;
        int dir = 0;
        if (P.count > 1) {
            if (P.vel < -FLICK || (P.off < -P.w / 4 && P.vel <= 0.2f)) dir = 1;
            else if (P.vel > FLICK || (P.off > P.w / 4 && P.vel >= -0.2f)) dir = -1;
        }
        slide(dir, fabsf(P.vel), false);
    }
}

void pager_create(lv_obj_t *parent, int w, int h, lv_obj_t *dots, pager_fill_cb fill_cb)
{
    // Built again (in another theme): the pages went with the rest.
    for (int k = 0; k < SLOTS; k++)
        if (P.shot[k].buf) lv_draw_buf_destroy(P.shot[k].buf);
    memset(&P, 0, sizeof(P));
    P.w = w;
    P.h = h;
    P.fill = fill_cb;
    P.dots = dots;
    lv_obj_update_layout(parent);
    P.area_y = lv_obj_get_y(parent);
    P.alpha = 255;
    P.area = ui_box(parent);
    lv_obj_set_clickable(P.area, true);
    lv_obj_set_event_bubble(P.area, false);
    lv_obj_set_size(P.area, w, h);
    for (int k = 0; k < SLOTS; k++) {
        P.slot[k] = ui_box(P.area);
        lv_obj_set_size(P.slot[k], w, h);
        P.slot_page[k] = -1;
    }
    lv_obj_add_event_cb(P.area, on_touch, LV_EVENT_PRESSED, NULL);
    lv_obj_add_event_cb(P.area, on_touch, LV_EVENT_PRESSING, NULL);
    lv_obj_add_event_cb(P.area, on_touch, LV_EVENT_RELEASED, NULL);
    lv_obj_add_event_cb(P.area, on_touch, LV_EVENT_PRESS_LOST, NULL);
    lv_obj_add_event_cb(P.area, on_scrolled, LV_EVENT_SCROLL_END, NULL);
    lv_obj_set_flex_flow(P.dots, LV_FLEX_FLOW_ROW);
    lv_obj_set_flex_align(P.dots, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    static lv_timer_t *redraw;
    if (!redraw) redraw = lv_timer_create(redraw_pictures, 40, NULL);
}

void pager_reset(int count, int page)
{
    lv_anim_delete(&P, anim_exec);
    pictures_off(false);
    P.animating = P.pressing = false;
    P.target = 0;
    P.count = count;
    P.page = wrap(page);
    P.off = 0;
    for (int k = 0; k < SLOTS; k++) fill(k, count <= 0 || (count == 1 && k != 1) ? -1 : wrap(P.page + k - 1), true);
    int dots = count > 1 ? (count > UI_MAX_CARDS ? UI_MAX_CARDS : count) : 0;
    if (dots != P.n_dots) {
        lv_obj_clean(P.dots);
        for (int i = 0; i < dots; i++) {
            P.dot[i] = ui_box(P.dots);
            lv_obj_set_size(P.dot[i], DOT, DOT);
            lv_obj_set_style_radius(P.dot[i], LV_RADIUS_CIRCLE, 0);
            lv_obj_set_style_bg_opa(P.dot[i], LV_OPA_COVER, 0);
        }
        P.n_dots = dots;
        lv_obj_set_style_pad_column(P.dots, dots > 16 ? 6 : 9, 0);
    }
    place();
}

void pager_refill(void)
{
    for (int k = 0; k < SLOTS; k++)
        if (P.slot_page[k] >= 0) fill(k, P.slot_page[k], false);
}

static void enter_exec(void *var, int32_t v)
{
    P.alpha = (uint8_t)(v * 255 / 1000);
    P.dy = 18 - 18 * v / 1000;
    lv_obj_invalidate(P.dots);
}

static void entered(lv_anim_t *a) { ui_settle(settled); }

void pager_enter(void)
{
    if (P.count <= 0 || P.pressing || P.animating || !content(1)) return;
    if (!P.shot[1].fresh) picture(1, 0);
    P.alpha = 0;
    P.dy = 18;
    P.animating = true;
    pictures_on();
    ui_anim(&P, enter_exec, 0, 1000, 380, 0, entered);
}

void pager_go(int dir, bool slow)
{
    if (P.count < 2 || P.pressing || P.animating) return;
    slide(dir, 0, slow);
}

int pager_page(void) { return P.page; }
int pager_count(void) { return P.count; }
bool pager_busy(void) { return P.pressing || P.animating; }
bool pager_dragged(void) { return P.moved; }

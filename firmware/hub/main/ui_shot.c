// Pictures of parts of the screen, moved instead of them: drawing a page of cards takes the P4 tens of milliseconds,
// and its PSRAM is slow enough that even LVGL copying a picture of one takes most of a frame. So while something moves,
// LVGL leaves it be and its picture is copied into each frame by the PPA, every pixel once (display_set_composer):
// pages sliding, pages and sheets rising and falling. Once it stops, it's the real thing again.
#include <string.h>
#include "display.h"
#include "lvgl_private.h"
#include "ui_internal.h"

// A see-through object: put over an area and invalidated, LVGL draws what's under it there again.
static lv_obj_t *s_inv;

void ui_quietly(void (*change)(lv_obj_t *obj, bool v), lv_obj_t *obj, bool v)
{
    lv_display_t *d = lv_display_get_default();
    lv_display_enable_invalidation(d, false);
    change(obj, v);
    lv_display_enable_invalidation(d, true);
}

void ui_invalidate(int32_t x, int32_t y, int32_t w, int32_t h)
{
    if (!s_inv) {
        s_inv = ui_box(lv_layer_top());
        lv_obj_set_clickable(s_inv, false);
    }
    if (w <= 0 || h <= 0) return;
    lv_obj_set_pos(s_inv, x, y);
    lv_obj_set_size(s_inv, w, h);
    lv_obj_invalidate(s_inv);
}

// Once something has stopped, two more frames as it is, so both frame buffers have it: then it can be the real thing
// again without LVGL drawing it (a whole page takes it most of a tenth of a second).
static struct {
    void (*done)(void);
} H;

static void hold_exec(void *var, int32_t v) { ui_invalidate(0, 0, 1, 1); }

static void hold_done(lv_anim_t *a)
{
    void (*done)(void) = H.done;
    H.done = NULL;
    if (done) done();
}

void ui_settle(void (*done)(void))
{
    // One at a time: one still settling is done now.
    if (H.done) {
        lv_anim_delete(&H, hold_exec);
        hold_done(NULL);
    }
    H.done = done;
    ui_anim(&H, hold_exec, 0, 100, 45, 0, hold_done);
}

lv_obj_t *ui_backdrop(lv_obj_t *parent, int32_t x, int32_t y)
{
    if (!ui_background()) return NULL;
    lv_obj_t *img = lv_image_create(parent);
    lv_image_set_src(img, ui_background());
    lv_obj_set_clickable(img, false);
    lv_obj_set_floating(img, true);
    lv_obj_move_to_index(img, 0);
    // Children are placed inside their parent's padding and border.
    int32_t inset_x = lv_obj_get_style_pad_left(parent, 0) + lv_obj_get_style_border_width(parent, 0);
    int32_t inset_y = lv_obj_get_style_pad_top(parent, 0) + lv_obj_get_style_border_width(parent, 0);
    lv_obj_set_pos(img, -x - inset_x, -y - inset_y);
    return img;
}

bool ui_shot_take(ui_shot_t *s, lv_obj_t *obj)
{
    lv_obj_update_layout(obj);
    // A hidden object draws nothing: shown for the moment it's drawn (without LVGL drawing the screen there again).
    bool hidden = lv_obj_is_hidden(obj);
    if (hidden) ui_quietly(lv_obj_set_hidden, obj, false);
    if (!s->buf) s->buf = lv_snapshot_create_draw_buf(obj, LV_COLOR_FORMAT_RGB565);
    // Opaque (it has a backdrop), so it's drawn straight as the screen's own pixels.
    lv_result_t r = s->buf ? lv_snapshot_take_to_draw_buf(obj, LV_COLOR_FORMAT_RGB565, s->buf) : LV_RESULT_INVALID;
    if (r != LV_RESULT_OK && s->buf) {
        // Its size changed since: a buffer for the new one.
        lv_draw_buf_destroy(s->buf);
        s->buf = lv_snapshot_create_draw_buf(obj, LV_COLOR_FORMAT_RGB565);
        r = s->buf ? lv_snapshot_take_to_draw_buf(obj, LV_COLOR_FORMAT_RGB565, s->buf) : LV_RESULT_INVALID;
    }
    if (hidden) ui_quietly(lv_obj_set_hidden, obj, true);
    if (r != LV_RESULT_OK) return false;
    s->ext = (s->buf->header.w - lv_obj_get_width(obj)) / 2;
    s->fresh = true;
    s->next = 0;
    return true;
}

/** Draws rows y0 to y1 (of the picture, not including y1) of `obj` into `buf`: as lv_snapshot does, clipped to them. */
static bool draw_rows(lv_obj_t *obj, lv_draw_buf_t *buf, int32_t ext, int32_t y0, int32_t y1)
{
    lv_area_t area, clip;
    lv_obj_get_coords(obj, &area);
    lv_area_increase(&area, ext, ext);
    clip = area;
    clip.y1 = area.y1 + y0;
    clip.y2 = area.y1 + y1 - 1;
    lv_layer_t layer;
    lv_layer_init(&layer);
    layer.draw_buf = buf;
    layer.display = lv_obj_get_display(obj);
    layer.buf_area = area;
    layer.color_format = LV_COLOR_FORMAT_RGB565;
    layer._clip_area = clip;
    layer.phy_clip_area = clip;
    lv_draw_unit_send_event(NULL, LV_EVENT_CHILD_CREATED, &layer);
    lv_display_t *d = layer.display, *was = lv_refr_get_disp_refreshing();
    lv_layer_t *head = d->layer_head;
    d->layer_head = &layer;
    lv_refr_set_disp_refreshing(d);
    lv_obj_redraw(&layer, obj);
    layer.all_tasks_added = true;
    // Without an OS each dispatch draws what it can; one that can't (no memory for a layer) would wait forever.
    bool ok = true;
    lv_draw_task_t *last = NULL;
    uint32_t since = lv_tick_get();
    while (layer.draw_task_head && ok) {
        lv_draw_dispatch();
        if (layer.draw_task_head != last) {
            last = layer.draw_task_head;
            since = lv_tick_get();
        } else if (lv_tick_elaps(since) > 500) {
            lv_draw_wait_for_finish();
            ok = false;
        }
    }
    d->layer_head = head;
    lv_refr_set_disp_refreshing(was);
    lv_draw_unit_send_event(NULL, LV_EVENT_SCREEN_LOAD_START, &layer);
    lv_draw_unit_send_event(NULL, LV_EVENT_CHILD_DELETED, &layer);
    return ok;
}

bool ui_shot_step(ui_shot_t *s, lv_obj_t *obj, int32_t rows)
{
    if (s->fresh) return true;
    lv_obj_update_layout(obj);
    int32_t ext = lv_obj_get_ext_draw_size(obj);
    if (s->next == 0) {
        if (s->buf && lv_snapshot_reshape_draw_buf(obj, s->buf) != LV_RESULT_OK) {
            lv_draw_buf_destroy(s->buf);
            s->buf = NULL;
        }
        if (!s->buf) s->buf = lv_snapshot_create_draw_buf(obj, LV_COLOR_FORMAT_RGB565);
        if (!s->buf) return false;
    }
    int32_t h = s->buf->header.h;
    if (s->buf->header.w != lv_obj_get_width(obj) + 2 * ext || h != lv_obj_get_height(obj) + 2 * ext) {
        // Its size changed since the first strip: from the top again.
        s->next = 0;
        return false;
    }
    int32_t end = rows <= 0 || s->next + rows > h ? h : s->next + rows;
    bool hidden = lv_obj_is_hidden(obj);
    if (hidden) ui_quietly(lv_obj_set_hidden, obj, false);
    bool ok = draw_rows(obj, s->buf, ext, s->next, end);
    if (hidden) ui_quietly(lv_obj_set_hidden, obj, true);
    s->next = ok ? end : 0;
    if (!ok || end < h) return false;
    s->next = 0;
    s->ext = ext;
    s->fresh = true;
    return true;
}

// ---------------------------------------------------------------- one full-screen view for another

static struct {
    ui_shot_t in, out;
    lv_obj_t *in_obj, *out_obj;
    int32_t in_x, out_x;
    bool forward;
    bool sliding;
    lv_anim_completed_cb_t done;
} V;

static void slide_compose(uint16_t *frame, void *arg)
{
    const void *bg = ui_background();
    // The one on top covers from its left edge; the other shows to its left.
    bool in_top = V.forward;
    const lv_draw_buf_t *top = in_top ? V.in.buf : V.out.buf, *under = in_top ? V.out.buf : V.in.buf;
    int32_t top_x = in_top ? V.in_x : V.out_x, under_x = in_top ? V.out_x : V.in_x;
    if (top_x > 0) {
        if (under) display_copy(frame, under, -under_x, 0, top_x, UI_H, 0, 0);
        else display_copy(frame, bg, 0, 0, top_x, UI_H, 0, 0);
    }
    if (top) display_copy(frame, top, 0, 0, UI_W - top_x, UI_H, top_x, 0);
}

static void slide_exec(void *var, int32_t v)
{
    // v: 0 to 1000 of the way. The new view comes the whole width; the old goes a quarter (and under it).
    V.in_x = (V.forward ? UI_W : -UI_W / 4) * (1000 - v) / 1000;
    V.out_x = (V.forward ? -UI_W / 4 : UI_W) * v / 1000;
    ui_invalidate(0, 0, 1, 1);
}

static void slide_finish(void)
{
    V.sliding = false;
    display_end_composer(slide_compose);
    // Both frame buffers show the new view: it's put back without LVGL drawing it.
    lv_display_t *d = lv_display_get_default();
    lv_display_enable_invalidation(d, false);
    lv_obj_set_x(V.in_obj, 0);
    if (V.out_obj) lv_obj_set_hidden(V.out_obj, true);
    lv_obj_set_hidden(V.in_obj, false);
    lv_display_enable_invalidation(d, true);
    // Drawn again anyway, in case it changed while it slid (a scan finishing): it looks the same, and it's rare.
    lv_obj_invalidate(V.in_obj);
    if (V.done) V.done(NULL);
}

static void slide_done(lv_anim_t *a) { ui_settle(slide_finish); }

void ui_slide_views(lv_obj_t *in, lv_obj_t *out, bool forward, lv_anim_completed_cb_t done)
{
    if (V.sliding) {
        // A second tap on the way: it's going there already.
        if (in == V.in_obj && !out) {
            if (done) done(NULL);
            return;
        }
        // Somewhere else: what that slide was leaving goes now, as its end would have done (this one replaces it).
        if (V.out_obj && V.out_obj != in && V.out_obj != out) lv_obj_set_hidden(V.out_obj, true);
        V.sliding = false;
    }
    V.in_obj = in;
    V.out_obj = out;
    V.forward = forward;
    V.done = done;
    lv_obj_set_x(in, 0);
    bool ok = ui_shot_take(&V.in, in) && (!out || ui_shot_take(&V.out, out));
    if (!ok) {
        lv_obj_set_x(in, 0);
        if (out) ui_hide(out, true);
        ui_hide(in, false);
        if (done) done(NULL);
        return;
    }
    if (!out) {
        if (V.out.buf) lv_draw_buf_destroy(V.out.buf);
        V.out.buf = NULL;
    }
    // LVGL leaves both be until it's over: the composer draws the whole screen.
    slide_exec(NULL, 0);
    display_set_composer(slide_compose, NULL);
    V.sliding = true;
    ui_anim(&V, slide_exec, 0, 1000, 360, 0, slide_done);
}

// ---------------------------------------------------------------- a full-width picture rising and falling

static struct {
    ui_shot_t *shot;
    int32_t y, prev;
} R;

static void rise_compose(uint16_t *frame, void *arg)
{
    if (R.shot && R.shot->buf) display_copy(frame, R.shot->buf, 0, 0, UI_W, R.shot->buf->header.h, 0, R.y);
}

void ui_rise_begin(ui_shot_t *s, int32_t y)
{
    R.shot = s;
    R.y = R.prev = y;
    display_set_composer(rise_compose, NULL);
    ui_invalidate(0, 0, 1, 1);
}

void ui_rise_move(int32_t y)
{
    // What it uncovers going down is drawn by LVGL (what's under it); going up, it covers more.
    if (y > R.prev) ui_invalidate(0, R.prev, UI_W, (y > UI_H ? UI_H : y) - R.prev);
    else ui_invalidate(0, 0, 1, 1);
    R.prev = R.y = y;
}

void ui_rise_end(void)
{
    display_end_composer(rise_compose);
    R.shot = NULL;
}

// ---------------------------------------------------------------- the whole screen fading into another (a theme)

static struct {
    lv_draw_buf_t *from, *to;
    bool took;
    uint8_t alpha;
} F;

static void fade_free(void)
{
    if (F.from) lv_draw_buf_destroy(F.from);
    if (F.to) lv_draw_buf_destroy(F.to);
    F.from = F.to = NULL;
}

bool ui_fade_grab(void)
{
    if (!F.from) F.from = lv_draw_buf_create(UI_W, UI_H, LV_COLOR_FORMAT_RGB565, 0);
    if (!F.to) F.to = lv_draw_buf_create(UI_W, UI_H, LV_COLOR_FORMAT_RGB565, 0);
    if (F.from && F.to && display_grab(F.from)) return true;
    fade_free();
    return false;
}

static void fade_compose(uint16_t *frame, void *arg)
{
    // The first frame after is LVGL's, of the whole screen: kept to fade to (each frame's drawn over).
    if (!F.took) {
        for (int y = 0; y < UI_H; y++) memcpy(F.to->data + y * F.to->header.stride, frame + y * UI_W, UI_W * 2);
        F.took = true;
    }
    display_blend(frame, F.to, F.from, 0, 0, UI_W, UI_H, 0, 0, F.alpha);
}

static void fade_exec(void *var, int32_t v)
{
    F.alpha = (uint8_t)v;
    ui_invalidate(0, 0, 1, 1);
}

static void fade_done(lv_anim_t *a)
{
    display_end_composer(fade_compose);
    fade_free();
    // LVGL draws it all again as it is now: the fade's frames were nothing it knew of.
    lv_obj_invalidate(lv_screen_active());
}

void ui_fade_in(uint32_t ms)
{
    if (!F.from || !F.to) return;
    F.took = false;
    F.alpha = 255;
    display_set_composer(fade_compose, NULL);
    // After LVGL's first frame of it all, which takes most of a fifth of a second.
    ui_anim(&F, fade_exec, 255, 0, ms, 180, fade_done);
}

// ---------------------------------------------------------------- everything built again

void ui_shot_forget(void)
{
    s_inv = NULL;
    H.done = NULL;
    R.shot = NULL;
    if (V.in.buf) lv_draw_buf_destroy(V.in.buf);
    if (V.out.buf) lv_draw_buf_destroy(V.out.buf);
    memset(&V, 0, sizeof(V));
}

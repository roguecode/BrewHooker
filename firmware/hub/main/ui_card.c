// A device on the screen, three ways: a card of its own (the Focus view, and a tapped device), a tile (the Grid view),
// and a row (the List view). Laid out as the web app's TV mode tile (pages/kiosk/Kiosk.tsx, kiosk.css). The big
// reading and the chart are drawn into images when they change, so sliding a page only copies them.
#include <ctype.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "esp_heap_caps.h"
#include "ui_internal.h"

#define STAT_COLS 2

struct cardw {
    card_size_t size;
    int w, h, card, pad;
    lv_obj_t *obj, *glow, *name, *sub, *read_row, *reading, *unit, *second, *warn_row, *warn, *chart_box, *chart, *caption,
        *stats, *foot, *dot, *seen;
    lv_span_t *sub_head, *sub_day;
    lv_obj_t *stat[UI_MAX_STATS], *stat_label[UI_MAX_STATS], *stat_value[UI_MAX_STATS], *stat_small[UI_MAX_STATS],
        *stat_dot[UI_MAX_STATS];
    lv_draw_buf_t *chart_buf, *read_buf;
    uint32_t chart_hash, chart_color, read_color, shown;  // shown: the hash of the card it shows
    char read_text[40];
};

struct rowv {
    int card;
    uint32_t shown;
    lv_obj_t *obj, *bar, *name, *sub, *dot, *seen, *big, *tail, *unit, *second;
};

static void tile_tapped(lv_event_t *e);
static void row_tapped(lv_event_t *e);

/** Its object's gone (deleted, or with the screen it was on): the rest of it goes too. */
static void cardw_deleted(lv_event_t *e)
{
    cardw_t *cw = lv_event_get_user_data(e);
    if (cw->chart_buf) lv_draw_buf_destroy(cw->chart_buf);
    if (cw->read_buf) lv_draw_buf_destroy(cw->read_buf);
    free(cw);
}

static void rowv_deleted(lv_event_t *e) { free(lv_event_get_user_data(e)); }

// ---------------------------------------------------------------- the big reading, in the web's gradient

/** The biggest reading font that leaves room for the unit (and a wide tile's temperature) beside it. */
static const lv_font_t *reading_font(cardw_t *cw, const ui_card_t *c, int32_t *ls_out)
{
    static const font_id_t FOCUS[] = {F_READ_L, F_READ_LS}, TILE[] = {F_READ_M, F_READ_MS, F_READ_S};
    const font_id_t *sizes = cw->size == CARD_FOCUS ? FOCUS : TILE;
    int n = cw->size == CARD_FOCUS ? 2 : 3;
    int32_t avail = cw->w - 2 * cw->pad - 2;  // 2: the border
    lv_point_t p;
    lv_text_get_size(&p, c->unit, lv_obj_get_style_text_font(cw->unit, 0), 0, 0, LV_COORD_MAX, LV_TEXT_FLAG_NONE);
    avail -= p.x + lv_obj_get_style_pad_column(cw->read_row, 0);
    if (lv_obj_get_parent(cw->second) == cw->read_row) {
        lv_text_get_size(&p, c->second, lv_obj_get_style_text_font(cw->second, 0), 0, 0, LV_COORD_MAX, LV_TEXT_FLAG_NONE);
        avail -= p.x + 2 * lv_obj_get_style_pad_column(cw->read_row, 0) + 8;
    }
    const lv_font_t *font = NULL;
    for (int i = 0; i < n; i++) {
        font = ui_font(sizes[i]);
        *ls_out = -(int32_t)lroundf(font->line_height * 0.037f);  // letter-spacing: -0.045em
        lv_point_t b, t = {0};
        lv_text_get_size(&b, c->big, font, *ls_out, 0, LV_COORD_MAX, LV_TEXT_FLAG_NONE);
        if (c->tail[0]) lv_text_get_size(&t, c->tail, font, *ls_out, 0, LV_COORD_MAX, LV_TEXT_FLAG_NONE);
        if (b.x + t.x + *ls_out + 4 <= avail) break;
    }
    return font;
}

/**
 * The reading (its last digits at 55%, as 1.0|45) in text colour shading into the device's (the web's
 * linear-gradient(135deg, text 10%, pill 120%)), cropped to the digits so the card has room for the rest.
 */
static void reading_draw(cardw_t *cw, const ui_card_t *c)
{
    int32_t ls;
    const lv_font_t *font = reading_font(cw, c, &ls);
    char text[40];
    snprintf(text, sizeof(text), "%p|%s|%s", (const void *)font, c->big, c->tail);
    if (cw->read_buf && !strcmp(text, cw->read_text) && cw->read_color == c->color) return;
    snprintf(cw->read_text, sizeof(cw->read_text), "%s", text);
    cw->read_color = c->color;
    lv_point_t sb = {0}, st = {0};
    lv_text_get_size(&sb, c->big, font, ls, 0, LV_COORD_MAX, LV_TEXT_FLAG_NONE);
    if (c->tail[0]) lv_text_get_size(&st, c->tail, font, ls, 0, LV_COORD_MAX, LV_TEXT_FLAG_NONE);
    lv_font_glyph_dsc_t g;
    int top = lv_font_get_glyph_dsc(font, &g, '0', 0) ? g.ofs_y + g.box_h : font->line_height - font->base_line;
    const int margin = 2;
    int w = sb.x + st.x + ls + 4, h = top + 2 * margin;
    if (w < 8) w = 8;
    if (!cw->read_buf || cw->read_buf->header.w != w || cw->read_buf->header.h != h) {
        // The canvas moves to the new buffer before the old one goes.
        lv_draw_buf_t *old = cw->read_buf, *buf = lv_draw_buf_create(w, h, LV_COLOR_FORMAT_ARGB8888, 0);
        if (!buf) {
            cw->read_text[0] = 0;
            return;
        }
        cw->read_buf = buf;
        lv_canvas_set_draw_buf(cw->reading, buf);
        if (old) lv_draw_buf_destroy(old);
    }
    lv_draw_buf_clear(cw->read_buf, NULL);
    lv_canvas_set_draw_buf(cw->reading, cw->read_buf);
    lv_layer_t layer;
    lv_canvas_init_layer(cw->reading, &layer);
    lv_draw_label_dsc_t d;
    lv_draw_label_dsc_init(&d);
    d.font = font;
    d.color = lv_color_white();
    d.letter_space = ls;
    // The digits' tops at `margin`: the line's baseline sits line_height - base_line down.
    int y = margin + top - (font->line_height - font->base_line);
    lv_area_t a = {0, y, sb.x + 2, y + font->line_height - 1};
    d.text = c->big;
    lv_draw_label(&layer, &d, &a);
    if (c->tail[0]) {
        a.x1 = sb.x + ls;
        a.x2 = a.x1 + st.x + 2;
        d.text = c->tail;
        d.opa = 140;
        lv_draw_label(&layer, &d, &a);
    }
    lv_canvas_finish_layer(cw->reading, &layer);
    lv_color_t from = C(COL_TEXT), to = C(c->color);
    float len = (w + h) * 0.7071f;
    for (int yy = 0; yy < h; yy++) {
        uint8_t *row = cw->read_buf->data + yy * cw->read_buf->header.stride;
        for (int x = 0; x < w; x++) {
            uint8_t *p = row + x * 4;
            if (!p[3]) continue;
            float pos = ((x - w / 2.0f) * 0.7071f + (yy - h / 2.0f) * 0.7071f) / len + 0.5f;
            float f = (pos - 0.1f) / 1.1f;
            f = f < 0 ? 0 : f > 1 ? 1 : f;
            p[0] = (uint8_t)(from.blue + (to.blue - from.blue) * f);
            p[1] = (uint8_t)(from.green + (to.green - from.green) * f);
            p[2] = (uint8_t)(from.red + (to.red - from.red) * f);
        }
    }
    lv_obj_invalidate(cw->reading);
    // The unit's baseline on the reading's: `margin` above the image's bottom (and a wide tile's temperature's).
    lv_obj_set_style_translate_y(cw->unit, lv_obj_get_style_text_font(cw->unit, 0)->base_line - margin, 0);
    if (lv_obj_get_parent(cw->second) == cw->read_row)
        lv_obj_set_style_translate_y(cw->second, lv_obj_get_style_text_font(cw->second, 0)->base_line - margin, 0);
}

static void chart_fill(cardw_t *cw, const ui_card_t *c)
{
    lv_obj_update_layout(cw->obj);
    int w = lv_obj_get_content_width(cw->chart_box), h = lv_obj_get_content_height(cw->chart_box);
    bool small = w < 40 || h < 22 || (c->n_main < 2 && c->n_second < 2);
    ui_hide(cw->chart, small);
    if (small) return;
    if (!cw->chart_buf || cw->chart_buf->header.w != w || cw->chart_buf->header.h != h) {
        lv_draw_buf_t *old = cw->chart_buf, *buf = lv_draw_buf_create(w, h, LV_COLOR_FORMAT_ARGB8888, 0);
        if (!buf) return;
        cw->chart_buf = buf;
        cw->chart_hash = 0;
        chart_draw(buf, c, C(c->color), cw->size == CARD_FOCUS ? 3.0f : 2.2f);
        cw->chart_hash = c->chart_hash;
        cw->chart_color = c->color;
        lv_canvas_set_draw_buf(cw->chart, buf);
        lv_obj_invalidate(cw->chart);
        if (old) lv_draw_buf_destroy(old);
        return;
    }
    if (cw->chart_hash == c->chart_hash && cw->chart_color == c->color) return;
    cw->chart_hash = c->chart_hash;
    cw->chart_color = c->color;
    chart_draw(cw->chart_buf, c, C(c->color), cw->size == CARD_FOCUS ? 3.0f : 2.2f);
    lv_canvas_set_draw_buf(cw->chart, cw->chart_buf);
    lv_obj_invalidate(cw->chart);
}

static void upper(char *out, size_t len, const char *in)
{
    size_t i = 0;
    for (; in[i] && i + 1 < len; i++) out[i] = (char)toupper((unsigned char)in[i]);
    out[i] = 0;
}

// ---------------------------------------------------------------- a card or a tile

static lv_obj_t *column(lv_obj_t *parent)
{
    lv_obj_t *o = ui_box(parent);
    lv_obj_set_flex_flow(o, LV_FLEX_FLOW_COLUMN);
    return o;
}

static lv_obj_t *row(lv_obj_t *parent)
{
    lv_obj_t *o = ui_box(parent);
    lv_obj_set_width(o, LV_PCT(100));
    lv_obj_set_flex_flow(o, LV_FLEX_FLOW_ROW);
    lv_obj_set_flex_align(o, LV_FLEX_ALIGN_START, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    return o;
}

static lv_obj_t *one_line(lv_obj_t *parent, font_id_t f, uint32_t color)
{
    lv_obj_t *l = ui_label(parent, f, color, "");
    lv_obj_set_width(l, LV_PCT(100));
    ui_one_line(l);
    return l;
}

cardw_t *cardw_create(lv_obj_t *parent, int w, int h, card_size_t size)
{
    cardw_t *cw = heap_caps_calloc(1, sizeof(*cw), MALLOC_CAP_SPIRAM);
    if (!cw) return NULL;
    bool focus = size == CARD_FOCUS;
    cw->size = size;
    cw->w = w;
    cw->h = h;
    cw->card = -1;
    cw->pad = focus ? 22 : 16;
    int radius = focus ? RADIUS_XL : RADIUS_L;
    cw->obj = ui_card(parent, radius);
    lv_obj_add_event_cb(cw->obj, cardw_deleted, LV_EVENT_DELETE, cw);
    lv_obj_set_size(cw->obj, w, h);
    lv_obj_set_style_pad_all(cw->obj, cw->pad, 0);
    lv_obj_set_style_pad_row(cw->obj, focus ? 6 : 2, 0);
    lv_obj_set_flex_flow(cw->obj, LV_FLEX_FLOW_COLUMN);
    lv_obj_set_user_data(cw->obj, cw);
    if (!focus) {
        lv_obj_set_clickable(cw->obj, true);
        lv_obj_set_style_bg_color(cw->obj, C(COL_SURFACE2), LV_STATE_PRESSED);
        lv_obj_add_event_cb(cw->obj, tile_tapped, LV_EVENT_CLICKED, NULL);
    }

    cw->glow = lv_image_create(cw->obj);
    lv_obj_set_ignore_layout(cw->glow, true);
    lv_obj_set_clickable(cw->glow, false);
    const void *glow = ui_glow(w, h, radius);
    if (glow) lv_image_set_src(cw->glow, glow);
    lv_obj_align(cw->glow, LV_ALIGN_TOP_RIGHT, cw->pad, -cw->pad);
    lv_obj_set_style_image_recolor_opa(cw->glow, LV_OPA_COVER, 0);

    cw->name = one_line(cw->obj, focus ? F_NAME_L : F_NAME, COL_TEXT);
    cw->sub = lv_spangroup_create(cw->obj);
    lv_obj_set_width(cw->sub, LV_PCT(100));
    lv_spangroup_set_max_lines(cw->sub, 1);
    lv_spangroup_set_overflow(cw->sub, LV_SPAN_OVERFLOW_ELLIPSIS);
    lv_obj_set_style_text_font(cw->sub, ui_font(focus ? F_BODY : F_SMALL), 0);
    lv_obj_set_style_text_color(cw->sub, C(COL_MUTED), 0);
    cw->sub_head = lv_spangroup_add_span(cw->sub);
    cw->sub_day = lv_spangroup_add_span(cw->sub);
    lv_style_set_text_color(lv_span_get_style(cw->sub_day), C(COL_TEXT));

    cw->read_row = row(cw->obj);
    lv_obj_set_flex_align(cw->read_row, LV_FLEX_ALIGN_START, LV_FLEX_ALIGN_END, LV_FLEX_ALIGN_END);
    lv_obj_set_style_pad_top(cw->read_row, focus ? 10 : 4, 0);
    lv_obj_set_style_pad_column(cw->read_row, focus ? 10 : 6, 0);
    cw->reading = lv_canvas_create(cw->read_row);
    cw->unit = ui_label(cw->read_row, focus ? F_UNIT_L : F_UNIT_S, COL_MUTED, "");
    // A wide tile has the temperature beside the reading, leaving the chart more room.
    bool wide = !focus && w > h * 3 / 2;
    if (wide) {
        lv_obj_t *gap = ui_box(cw->read_row);
        lv_obj_set_flex_grow(gap, 1);
    }
    cw->second = ui_label(wide ? cw->read_row : cw->obj, focus ? F_TEMP_L : F_TEMP_S, COL_TEXT, "");
    lv_obj_set_style_text_letter_space(cw->second, focus ? -1 : 0, 0);

    cw->warn_row = row(cw->obj);
    lv_obj_set_style_pad_column(cw->warn_row, 8, 0);
    ui_icon(cw->warn_row, IC_ALERT, focus ? IS_20 : IS_16, C(COL_WARNING));
    cw->warn = ui_label(cw->warn_row, focus ? F_BODY : F_SMALL, COL_WARNING, "");
    ui_one_line(cw->warn);
    lv_obj_set_flex_grow(cw->warn, 1);

    cw->chart_box = ui_box(cw->obj);
    lv_obj_set_width(cw->chart_box, LV_PCT(100));
    lv_obj_set_flex_grow(cw->chart_box, 1);
    lv_obj_set_style_pad_ver(cw->chart_box, focus ? 8 : 4, 0);
    cw->chart = lv_canvas_create(cw->chart_box);

    if (focus) {
        cw->caption = ui_label(cw->obj, F_SMALL, COL_FAINT, "");
        cw->stats = ui_box(cw->obj);
        lv_obj_set_size(cw->stats, LV_PCT(100), LV_SIZE_CONTENT);
        lv_obj_set_flex_flow(cw->stats, LV_FLEX_FLOW_ROW_WRAP);
        lv_obj_set_style_pad_gap(cw->stats, 10, 0);
        lv_obj_set_style_pad_top(cw->stats, 6, 0);
        int chip_w = (w - 2 * cw->pad - 2 - 10 * (STAT_COLS - 1)) / STAT_COLS;  // 2: the card's border
        for (int i = 0; i < UI_MAX_STATS; i++) {
            lv_obj_t *s = cw->stat[i] = ui_box(cw->stats);
            lv_obj_set_width(s, chip_w);
            lv_obj_set_style_radius(s, RADIUS, 0);
            lv_obj_set_style_bg_color(s, C(COL_SURFACE2), 0);
            lv_obj_set_style_bg_opa(s, OPA_SURFACE2, 0);
            lv_obj_set_style_border_color(s, C(COL_BORDER), 0);
            lv_obj_set_style_border_opa(s, OPA_BORDER, 0);
            lv_obj_set_style_border_width(s, 1, 0);
            lv_obj_set_style_pad_hor(s, 14, 0);
            lv_obj_set_style_pad_ver(s, 10, 0);
            lv_obj_set_style_pad_row(s, 2, 0);
            lv_obj_set_flex_flow(s, LV_FLEX_FLOW_COLUMN);
            cw->stat_label[i] = ui_label(s, F_CAPS, COL_FAINT, "");
            lv_obj_set_style_text_letter_space(cw->stat_label[i], 1, 0);
            lv_obj_t *v = row(s);
            lv_obj_set_flex_align(v, LV_FLEX_ALIGN_START, LV_FLEX_ALIGN_END, LV_FLEX_ALIGN_CENTER);
            lv_obj_set_style_pad_column(v, 6, 0);
            cw->stat_dot[i] = ui_dot(v, false);
            lv_obj_set_style_translate_y(cw->stat_dot[i], -8, 0);
            cw->stat_value[i] = ui_label(v, F_STAT, COL_TEXT, "");
            ui_one_line(cw->stat_value[i]);
            lv_obj_set_style_max_width(cw->stat_value[i], chip_w - 28, 0);
            cw->stat_small[i] = ui_label(v, F_SMALL, COL_MUTED, "");
            ui_baseline(cw->stat_small[i], ui_font(F_STAT));
        }
    } else {
        cw->foot = row(cw->obj);
        lv_obj_set_style_pad_column(cw->foot, 8, 0);
        cw->dot = ui_dot(cw->foot, false);
        cw->seen = ui_label(cw->foot, F_SMALL, COL_MUTED, "");
        ui_one_line(cw->seen);
        lv_obj_set_flex_grow(cw->seen, 1);
    }
    return cw;
}

bool cardw_fill(cardw_t *cw, int card)
{
    if (!cw) return false;
    if (card < 0 || card >= g_n_cards) {
        bool was = !lv_obj_is_hidden(cw->obj);
        cw->card = -1;
        cw->shown = 0;
        ui_hide(cw->obj, true);
        return was;
    }
    const ui_card_t *c = &g_cards[card];
    bool same = cw->card == card && cw->shown == c->hash;
    cw->card = card;
    if (same) return false;
    cw->shown = c->hash;
    ui_hide(cw->obj, false);
    bool focus = cw->size == CARD_FOCUS;
    lv_obj_set_style_image_recolor(cw->glow, C(c->color), 0);
    // Not heard from lately: greyer, as the web's .kiosk-tile.offline.
    lv_obj_set_style_opa(cw->glow, c->online ? LV_OPA_COVER : LV_OPA_50, 0);
    ui_label_text(cw->name, c->name);
    lv_spangroup_set_span_text(cw->sub, cw->sub_head, c->head);
    char day[32];
    snprintf(day, sizeof(day), "%s%s", c->day[0] ? " \xc2\xb7 " : "", c->day);
    lv_spangroup_set_span_text(cw->sub, cw->sub_day, day);
    reading_draw(cw, c);
    ui_label_text(cw->unit, c->unit);
    ui_label_text(cw->second, c->second);
    ui_hide(cw->second, !c->second[0]);
    ui_label_text(cw->warn, c->warn);
    ui_hide(cw->warn_row, !c->warn[0]);
    if (focus) {
        ui_label_text(cw->caption, c->range);
        for (int i = 0; i < UI_MAX_STATS; i++) {
            bool on = i < c->n_stats;
            ui_hide(cw->stat[i], !on);
            if (!on) continue;
            const ui_stat_t *s = &c->stats[i];
            char label[24];
            upper(label, sizeof(label), s->label);
            ui_label_text(cw->stat_label[i], label);
            ui_label_text(cw->stat_value[i], s->value);
            lv_obj_set_style_text_color(cw->stat_value[i], C(s->low ? COL_DANGER : COL_TEXT), 0);
            ui_label_text(cw->stat_small[i], s->small);
            ui_hide(cw->stat_small[i], !s->small[0]);
            ui_hide(cw->stat_dot[i], !s->dot);
            ui_dot_set(cw->stat_dot[i], s->dot_on);
        }
    } else {
        ui_dot_set(cw->dot, c->online);
        ui_label_text(cw->seen, c->seen);
    }
    chart_fill(cw, c);
    return true;
}

void cardw_delete(cardw_t *cw)
{
    if (cw) lv_obj_delete(cw->obj);
}

lv_obj_t *cardw_obj(cardw_t *cw) { return cw ? cw->obj : NULL; }

// ---------------------------------------------------------------- a row

rowv_t *rowv_create(lv_obj_t *parent, int w)
{
    rowv_t *r = heap_caps_calloc(1, sizeof(*r), MALLOC_CAP_SPIRAM);
    if (!r) return NULL;
    r->card = -1;
    r->obj = ui_card(parent, RADIUS_L);
    lv_obj_add_event_cb(r->obj, rowv_deleted, LV_EVENT_DELETE, r);
    lv_obj_set_size(r->obj, w, 96);
    lv_obj_set_style_pad_hor(r->obj, 16, 0);
    lv_obj_set_style_pad_ver(r->obj, 12, 0);
    lv_obj_set_style_pad_column(r->obj, 14, 0);
    lv_obj_set_flex_flow(r->obj, LV_FLEX_FLOW_ROW);
    lv_obj_set_flex_align(r->obj, LV_FLEX_ALIGN_START, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    lv_obj_set_clickable(r->obj, true);
    lv_obj_set_style_bg_color(r->obj, C(COL_SURFACE2), LV_STATE_PRESSED);
    lv_obj_set_user_data(r->obj, r);
    lv_obj_add_event_cb(r->obj, row_tapped, LV_EVENT_CLICKED, NULL);

    r->bar = ui_box(r->obj);
    lv_obj_set_size(r->bar, 6, 64);
    lv_obj_set_style_radius(r->bar, 3, 0);
    lv_obj_set_style_bg_opa(r->bar, LV_OPA_COVER, 0);

    lv_obj_t *mid = column(r->obj);
    lv_obj_set_flex_grow(mid, 1);
    lv_obj_set_style_pad_row(mid, 2, 0);
    r->name = one_line(mid, F_NAME, COL_TEXT);
    r->sub = one_line(mid, F_SMALL, COL_MUTED);
    lv_obj_t *foot = row(mid);
    lv_obj_set_style_pad_column(foot, 6, 0);
    r->dot = ui_dot(foot, false);
    lv_obj_set_size(r->dot, 8, 8);
    r->seen = ui_label(foot, F_SMALL, COL_FAINT, "");

    lv_obj_t *right = column(r->obj);
    lv_obj_set_flex_align(right, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_END, LV_FLEX_ALIGN_END);
    lv_obj_t *reading = ui_box(right);
    lv_obj_set_flex_flow(reading, LV_FLEX_FLOW_ROW);
    lv_obj_set_flex_align(reading, LV_FLEX_ALIGN_END, LV_FLEX_ALIGN_END, LV_FLEX_ALIGN_END);
    r->big = ui_label(reading, F_READ_S, COL_TEXT, "");
    r->tail = ui_label(reading, F_READ_S, COL_TEXT, "");
    lv_obj_set_style_text_opa(r->tail, 140, 0);
    lv_obj_set_style_text_letter_space(r->big, -1, 0);
    lv_obj_set_style_text_letter_space(r->tail, -1, 0);
    r->unit = ui_label(reading, F_UNIT_S, COL_MUTED, "");
    lv_obj_set_style_pad_left(r->unit, 5, 0);
    ui_baseline(r->unit, ui_font(F_READ_S));
    r->second = ui_label(right, F_BODY, COL_MUTED, "");
    return r;
}

bool rowv_fill(rowv_t *r, int card)
{
    if (!r || card < 0 || card >= g_n_cards) return false;
    const ui_card_t *c = &g_cards[card];
    bool same = r->card == card && r->shown == c->hash;
    r->card = card;
    if (same) return false;
    r->shown = c->hash;
    lv_obj_set_style_bg_color(r->bar, C(c->color), 0);
    lv_obj_set_style_bg_opa(r->bar, c->online ? LV_OPA_COVER : LV_OPA_40, 0);
    ui_label_text(r->name, c->name);
    char sub[104];
    snprintf(sub, sizeof(sub), "%s%s%s", c->head, c->day[0] ? " \xc2\xb7 " : "", c->day);
    ui_label_text(r->sub, sub);
    ui_dot_set(r->dot, c->online);
    lv_obj_set_style_shadow_width(r->dot, 0, 0);
    ui_label_text(r->seen, c->seen);
    ui_label_text(r->big, c->big);
    ui_label_text(r->tail, c->tail);
    ui_label_text(r->unit, c->unit);
    ui_label_text(r->second, c->second);
    ui_hide(r->second, !c->second[0]);
    return true;
}

void rowv_delete(rowv_t *r)
{
    if (r) lv_obj_delete(r->obj);
}

static void tile_tapped(lv_event_t *e)
{
    // The end of a swipe between pages isn't a tap.
    cardw_t *cw = lv_obj_get_user_data(lv_event_get_current_target_obj(e));
    if (!pager_dragged() && cw && cw->card >= 0) detail_open(cw->card);
}

static void row_tapped(lv_event_t *e)
{
    rowv_t *r = lv_obj_get_user_data(lv_event_get_current_target_obj(e));
    if (!pager_dragged() && r && r->card >= 0) detail_open(r->card);
}

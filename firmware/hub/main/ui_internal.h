// The board's own screen, inside: what ui*.c share. What it shows is in ui.h.
#pragma once

#include <stdbool.h>
#include <stdint.h>
#include "lvgl.h"

#define UI_W 480
#define UI_H 800
#define UI_TOP 72   // the top bar
#define UI_DOTS 36  // the page dots, under the pages
#define UI_PAD 16

// ---------------------------------------------------------------- the web app's colours (src/web/app/styles.css)

/**
 * A palette of the web app's (app/theme.ts) in its dark or light version: its CSS variables, made into a table when
 * the firmware's built (js/ui-palettes.mjs). The screen's own setting picks one (g_prefs.palette and .light).
 */
typedef struct {
    bool light;
    uint32_t bg, surface, surface_solid, surface2, surface3, border, text, muted, faint, violet, violet2, violet_light;
    uint32_t accent_a, accent_b, pressed, on_accent, success, warning, danger, temp, backdrop;
    uint8_t opa_surface, opa_surface2, opa_surface3, opa_border, opa_border_strong, opa_backdrop;
    uint32_t glow[3];  // --bg-glow-1 to 3, the ambient glow behind everything
    float glow_a[3];
    uint32_t accent[4];  // --accent-strong's colours, and where each is (0 to 100)
    uint8_t accent_at[4];
    uint32_t swatch[3];  // the picker's
} ui_palette_t;

#define UI_PALETTE_COUNT 6
extern const ui_palette_t UI_PALETTES[UI_PALETTE_COUNT][2];  // dark, light
extern const char *const UI_PALETTE_NAMES[UI_PALETTE_COUNT];
/** The palette the screen's in. */
extern const ui_palette_t *g_pal;

#define COL_BG (g_pal->bg)
#define COL_SURFACE (g_pal->surface)  // --surface, at OPA_SURFACE
#define COL_SURFACE_SOLID (g_pal->surface_solid)
#define COL_SURFACE2 (g_pal->surface2)  // --surface-2, at OPA_SURFACE2
#define COL_SURFACE3 (g_pal->surface3)  // --surface-3, at OPA_SURFACE3
#define COL_BORDER (g_pal->border)      // --border and --border-strong, at OPA_BORDER(_STRONG)
#define COL_TEXT (g_pal->text)
#define COL_MUTED (g_pal->muted)
#define COL_FAINT (g_pal->faint)
#define COL_VIOLET (g_pal->violet)    // --violet: the palette's main colour, whatever its name
#define COL_VIOLET2 (g_pal->violet2)  // --violet-2: the same for text and lines
#define COL_VIOLET_LIGHT (g_pal->violet_light)
#define COL_ACCENT_A (g_pal->accent_a)  // --accent-strong, as two stops
#define COL_ACCENT_B (g_pal->accent_b)
#define COL_PRESSED (g_pal->pressed)      // a pressed accent button
#define COL_ON_ACCENT (g_pal->on_accent)  // text and icons on the accent
#define COL_SUCCESS (g_pal->success)
#define COL_WARNING (g_pal->warning)
#define COL_DANGER (g_pal->danger)
#define COL_TEMP (g_pal->temp)  // --series-temp
#define COL_BACKDROP (g_pal->backdrop)
#define COL_QR 0x08071c  // QR codes are dark on white whatever the theme, for cameras
#define OPA_SURFACE (g_pal->opa_surface)
#define OPA_SURFACE2 (g_pal->opa_surface2)
#define OPA_SURFACE3 (g_pal->opa_surface3)
#define OPA_BORDER (g_pal->opa_border)
#define OPA_BORDER_STRONG (g_pal->opa_border_strong)
#define OPA_BACKDROP (g_pal->opa_backdrop)
#define RADIUS_XL 26
#define RADIUS_L 20
#define RADIUS 14

#define C(hex) lv_color_hex(hex)

// ---------------------------------------------------------------- fonts: Inter, as the web app

typedef enum {
    F_CAPS,    // 12 bold: the labels over values
    F_SMALL,   // 14 semibold
    F_BODY,    // 17 semibold
    F_BODY_L,  // 20 semibold
    F_NAME,    // 20 bold
    F_NAME_M,  // 24 bold
    F_TITLE,   // 28 bold
    F_NAME_L,  // 30 bold
    F_STAT,    // 24 bold
    F_TEMP_S,  // 24 bold
    F_TEMP_L,  // 46 bold
    F_UNIT_S,  // 16 semibold
    F_UNIT_L,  // 26 semibold
    F_READ_S,   // 34 extra bold
    F_READ_MS,  // 44 extra bold: a tile's reading when 54 doesn't fit
    F_READ_M,   // 54 extra bold
    F_READ_LS,  // 88 extra bold: a card's reading when 112 doesn't fit
    F_READ_L,   // 112 extra bold
    F_COUNT
} font_id_t;

const lv_font_t *ui_font(font_id_t f);

// ---------------------------------------------------------------- icons: the web app's (js/ui-assets.mjs, same order)

typedef enum {
    IC_WIFI,
    IC_WIFI_OFF,
    IC_BLUETOOTH,
    IC_SLIDERS,
    IC_TV,
    IC_GRID,
    IC_ROWS,
    IC_CHECK,
    IC_X,
    IC_LEFT,
    IC_RIGHT,
    IC_REFRESH,
    IC_LOCK,
    IC_ALERT,
    IC_THERMO,
    IC_BATTERY,
    IC_CLOCK,
    IC_SUN,
    IC_INFO,
    IC_KEY,
    IC_EYE,
    IC_EYE_OFF,
    IC_ACTIVITY,
    IC_CPU,
    IC_BEER,
    IC_COUNT
} icon_t;

typedef enum { IS_16, IS_20, IS_24, IS_32, IS_COUNT } icon_size_t;

/** An icon, coloured (it's an alpha mask). */
lv_obj_t *ui_icon(lv_obj_t *parent, icon_t icon, icon_size_t size, lv_color_t color);
void ui_icon_set(lv_obj_t *img, icon_t icon, icon_size_t size);
/** The app's logo (src/web/public/icons/icon.svg): 40 or 96 pixels. */
const void *ui_logo(int size);
/** The ambient glow behind everything (the web's .ambient), full screen. */
const void *ui_background(void);

// ---------------------------------------------------------------- the theme's pieces (ui_theme.c)

void ui_theme_init(void);
/** Into the palette in g_prefs (the background drawn in it) and onto the screen: before anything's built in it. */
void ui_theme_apply(void);
/** A card's glow in its colour (the web's .kiosk-tile::before): an alpha mask for the card's top-right corner. */
const void *ui_glow(int w, int h, int radius);
/**
 * The accent (the web's --accent-strong, all its stops at 135deg) as a pill's background, whatever size `obj` takes:
 * drawn dithered, as RGB565 shows a smooth gradient's steps as bands.
 */
void ui_accent(lv_obj_t *obj);
/** A container with no style of its own. */
lv_obj_t *ui_box(lv_obj_t *parent);
lv_obj_t *ui_label(lv_obj_t *parent, font_id_t f, uint32_t color, const char *text);
/** A surface (the web's cards): translucent, with a faint violet edge. */
lv_obj_t *ui_card(lv_obj_t *parent, int radius);
/** A round button, like the web's .btn (primary: the accent gradient). */
lv_obj_t *ui_button(lv_obj_t *parent, int icon, const char *text, bool primary, lv_event_cb_t cb, void *data);
/** A 48 px round icon button. */
lv_obj_t *ui_icon_button(lv_obj_t *parent, icon_t icon, lv_event_cb_t cb, void *data);
/** The web's .segmented: one of `n` labels on; `cb` gets LV_EVENT_VALUE_CHANGED, ui_segmented_get says which. */
lv_obj_t *ui_segmented(lv_obj_t *parent, const char *const *labels, int n, int on, lv_event_cb_t cb);
int ui_segmented_get(lv_obj_t *seg);
void ui_segmented_set(lv_obj_t *seg, int on);
/** The web's .status-dot: green and glowing when on. */
lv_obj_t *ui_dot(lv_obj_t *parent, bool on);
void ui_dot_set(lv_obj_t *dot, bool on);
/** Lines a smaller label's baseline up with a bigger font's, when both sit at the bottom of a row. */
void ui_baseline(lv_obj_t *small, const lv_font_t *big);
void ui_hide(lv_obj_t *obj, bool hidden);
bool ui_label_text(lv_obj_t *label, const char *text);
/** One line, ending in "..." when it doesn't fit (a label only does that at a fixed height). */
void ui_one_line(lv_obj_t *label);
/**
 * Over a solid colour, see-through backgrounds (cards, buttons) are made solid in the colour they'd show: the same
 * look, which LVGL draws without blending each pixel (scrolling the sheet is drawn a frame at a time). Children too.
 */
void ui_flatten(lv_obj_t *obj, lv_color_t under);

/** A full-screen step (the Wi-Fi's, the set-up's): a column with the background, hidden until it slides in. */
lv_obj_t *ui_view(void);
/** A step's header: a back button (none when `back` is NULL) and its title. */
lv_obj_t *ui_header(lv_obj_t *parent, lv_event_cb_t back, const char *text, lv_obj_t **title);
/** A one-line text field, as the web's inputs; `kb` types into it once it's tapped. */
lv_obj_t *ui_field(lv_obj_t *parent, const char *placeholder, int max, lv_obj_t *kb);
/** The on-screen keyboard, over the bottom of `parent`; `ready` when its tick is pressed. */
lv_obj_t *ui_keyboard(lv_obj_t *parent, lv_event_cb_t ready);
/** A scrolling list in a card, taking the height left; rows with ui_list_row (icon -1 for none). */
lv_obj_t *ui_list(lv_obj_t *parent);
lv_obj_t *ui_list_row(lv_obj_t *list, icon_t icon, uint32_t icon_color, const char *text, lv_event_cb_t cb, void *data);

// ---------------------------------------------------------------- motion: the web's --ease, cubic-bezier(0.2, 0.8, 0.2, 1)

typedef void (*ui_anim_cb_t)(void *var, int32_t v);
void ui_anim(void *var, ui_anim_cb_t exec, int32_t from, int32_t to, uint32_t ms, uint32_t delay, lv_anim_completed_cb_t done);
void ui_set_x(void *obj, int32_t v);
void ui_set_opa(void *obj, int32_t v);
/** Fades in while rising `dy` pixels, as the web's TV mode does a new screen. */
void ui_enter(lv_obj_t *obj, uint32_t ms, int dy);

// ---------------------------------------------------------------- pictures of parts of the screen (ui_shot.c)

/** A picture of an object, to move instead of it (drawing it is slow; copying a picture of it isn't). */
typedef struct {
    lv_draw_buf_t *buf;
    int ext;
    bool fresh;    // drawn since the object last changed
    int32_t next;  // drawn a strip at a time (ui_shot_step): the rows drawn so far
} ui_shot_t;

/** The object changed: its picture must be drawn again (from the top). */
static inline void ui_shot_stale(ui_shot_t *s)
{
    s->fresh = false;
    s->next = 0;
}

/**
 * The screen's background as an object's own bottom layer, lined up with the screen when the object rests at (x, y):
 * the object is opaque, so pictures of it are quick to draw (and LVGL draws the background once, from there).
 */
lv_obj_t *ui_backdrop(lv_obj_t *parent, int32_t x, int32_t y);
/** Draws `obj` (opaque: with a backdrop) as it looks into the shot. */
bool ui_shot_take(ui_shot_t *s, lv_obj_t *obj);
/**
 * Draws the next `rows` of a picture of `obj` (0: the rest): a picture drawn while the screen is still, between its
 * frames, so it never waits for a whole one. True once it's all drawn (fresh).
 */
bool ui_shot_step(ui_shot_t *s, lv_obj_t *obj, int32_t rows);
/** One full-screen view slides in (from the right going forward), the other out, as pictures. */
void ui_slide_views(lv_obj_t *in, lv_obj_t *out, bool forward, lv_anim_completed_cb_t done);
/** A full-width picture (a page or a sheet over the dashboard) at `y`, moving: LVGL draws what it uncovers. */
void ui_rise_begin(ui_shot_t *s, int32_t y);
void ui_rise_move(int32_t y);
void ui_rise_end(void);
/** Changes an object (hides or shows it) without LVGL drawing its area again for it. */
void ui_quietly(void (*change)(lv_obj_t *obj, bool v), lv_obj_t *obj, bool v);
/** LVGL draws an area of the screen again (from what's there). */
void ui_invalidate(int32_t x, int32_t y, int32_t w, int32_t h);
/** A couple more frames of what's being composed, so both frame buffers have it, then `done` (quietly swaps in the
 * real thing). */
void ui_settle(void (*done)(void));
/** Everything on the screen is about to go (ui.c's restyle): nothing of it is kept. */
void ui_shot_forget(void);
/** The screen as it is now, kept to fade from (ui_fade_in). */
bool ui_fade_grab(void);
/** What LVGL draws next fades in over what ui_fade_grab kept. */
void ui_fade_in(uint32_t ms);

// ---------------------------------------------------------------- what JavaScript sends (js/esp/screen-feed.ts)

#define UI_MAX_CARDS 24
#define UI_MAX_STATS 4
#define UI_CHART_POINTS 96
#define CHART_SKIP (-1)  // no reading worth drawing here: the line goes on to the next
#define CHART_GAP (-2)   // the device was quiet: the line breaks

typedef enum { KIND_GRAVITY, KIND_THERMOMETER, KIND_KEG } card_kind_t;

typedef struct {
    char label[20], value[28], small[16];
    bool low, dot, dot_on;
} ui_stat_t;

typedef struct {
    char id[24], name[48], head[72], day[24], big[16], tail[12], unit[16], second[28], warn[72], seen[24], range[28];
    uint32_t color;
    uint8_t kind;
    bool online;
    int n_stats;
    ui_stat_t stats[UI_MAX_STATS];
    int n_main, n_second;
    int16_t chart_main[UI_CHART_POINTS], chart_second[UI_CHART_POINTS];  // 0 (bottom) to 1000 (top), or CHART_SKIP/GAP
    uint32_t chart_hash;                                     // changes when the chart does
    uint32_t hash;                                           // changes when anything does
} ui_card_t;

typedef struct {
    char name[48], url[80], ip[20], ble[40], version[28];
    bool ble_on, known;
    int devices;
} ui_hub_t;

extern ui_card_t *g_cards;
extern int g_n_cards;
extern ui_hub_t g_hub;

// ---------------------------------------------------------------- the screen's own settings (kept in NVS)

typedef enum { VIEW_FOCUS, VIEW_GRID, VIEW_LIST, VIEW_COUNT } ui_view_t;
typedef enum { RANGE_AUTO, RANGE_24H, RANGE_7D, RANGE_COUNT } ui_range_t;

typedef struct {
    uint8_t view, rotate, range;  // rotate: seconds, 0 for off
    bool demo;                    // made-up devices in place of the hub's (js/esp/screen-demo.ts)
    uint8_t palette;              // UI_PALETTES'
    bool light;
} ui_prefs_t;

extern ui_prefs_t g_prefs;
extern const uint8_t UI_ROTATE[];  // the choices for rotate
#define UI_ROTATE_COUNT 5
void ui_prefs_set(const ui_prefs_t *p);
/** Another palette, or dark or light: everything's built again in it. */
void ui_set_theme(uint8_t palette, bool light);

// ---------------------------------------------------------------- a device's card (ui_card.c)

typedef enum { CARD_FOCUS, CARD_TILE } card_size_t;
typedef struct cardw cardw_t;

cardw_t *cardw_create(lv_obj_t *parent, int w, int h, card_size_t size);
/** Shows g_cards[card]; the chart and the big reading are drawn again only when they changed. False if nothing did. */
bool cardw_fill(cardw_t *cw, int card);
void cardw_delete(cardw_t *cw);
lv_obj_t *cardw_obj(cardw_t *cw);

typedef struct rowv rowv_t;
rowv_t *rowv_create(lv_obj_t *parent, int w);
bool rowv_fill(rowv_t *r, int card);
void rowv_delete(rowv_t *r);

/** A sparkline as the web's (components/Sparkline.tsx), drawn into an ARGB8888 buffer. */
void chart_draw(lv_draw_buf_t *buf, const ui_card_t *c, lv_color_t color, float line_w);

// ---------------------------------------------------------------- the pages (ui_pager.c)

/** Fills a page's slot: `rebuild` when the slot showed another page (or nothing) before. False if nothing changed. */
typedef bool (*pager_fill_cb)(lv_obj_t *slot, int page, bool rebuild);

void pager_create(lv_obj_t *parent, int w, int h, lv_obj_t *dots, pager_fill_cb fill);
/** Starts over with `count` pages, on `page`. */
void pager_reset(int count, int page);
/** The pages' content changed: each slot is filled again. */
void pager_refill(void);
/** Slides to the next (1) or previous (-1) page. */
void pager_go(int dir, bool slow);
/** The page on screen fades in, rising, as the web's TV mode does a new screen. */
void pager_enter(void);
/** Whatever the pages are doing, they stop where they're going (something else is about to move). */
void pager_stop(void);
int pager_page(void);
int pager_count(void);
/** Dragging or sliding. */
bool pager_busy(void);
/** The press now ending moved the pages (it isn't a tap). */
bool pager_dragged(void);

// ---------------------------------------------------------------- the dashboard (ui_views.c)

void views_create(lv_obj_t *area, lv_obj_t *dots);
/** Lays the pages out again for the view and the devices (keeping the device on screen where it can). */
void views_reset(bool animate);
/** The devices' readings changed, not how many there are. */
void views_refresh(void);
bool views_busy(void);
void views_next(void);
int views_pages(void);
/** A tile or row was tapped: the device's card, over the dashboard. */
void detail_open(int card);
void detail_close(void);
bool detail_is_open(void);
void detail_refresh(void);

// ---------------------------------------------------------------- the hub's own sheet and the view menu (ui_sheet.c)

void sheet_create(void);
void sheet_open(void);
/** Open at once, scrolled to `scroll` (built again in another theme, it's where it was). */
void sheet_show(int32_t scroll);
/** How far the sheet's scrolled. */
int32_t sheet_scroll(void);
void sheet_close(void);
bool sheet_is_open(void);
void sheet_refresh(void);
void viewmenu_open(lv_obj_t *anchor);
bool viewmenu_is_open(void);

// ---------------------------------------------------------------- Wi-Fi set-up (ui_wifi.c)

void wifi_create(void);
/** Shows the networks to pick from: a step of the hub's set-up, or (from the sheet) to change them. */
void wifi_open(bool setup);
/** Done with it: the view it was on, for whatever comes next to slide over (NULL when it wasn't open). */
lv_obj_t *wifi_leave(void);
/** On the network some other way (the console, a phone): that step's done. */
void wifi_poll(void);

// ---------------------------------------------------------------- the hub's set-up (ui_setup.c)

void wizard_create(void);
/** From the welcome (or, after a restart in the middle, where it had got to). */
void wizard_open(void);
/** The Wi-Fi step joined a network, or went back. */
void wizard_wifi_joined(void);
void wizard_wifi_back(void);
/** Done with it: the view it was on (NULL when it wasn't open). */
lv_obj_t *wizard_leave(void);
/** Follows a phone setting it up (every second). */
void wizard_poll(void);
/** From the sheet: the hotspot for the Wi-Fi, firmware and logs from a phone. */
void wizard_phone_access(void);

// ---------------------------------------------------------------- ui.c

/** The dashboard, from the Wi-Fi set-up. */
void ui_show_dashboard(void);
/** The dashboard's full-screen view (for the Wi-Fi set-up to slide in over). */
lv_obj_t *ui_dashboard_view(void);
/** Something's over the dashboard (or moving on the screen): it mustn't be drawn over it. */
bool ui_dashboard_covered(void);
/**
 * The sheet or a device's card covers the dashboard from `y` down and is still. LVGL draws the screen under its top
 * layer whatever is over it, so for each frame of what's on top (scrolling the sheet, a card's readings) it would draw
 * the dashboard too: a blind there stops it. -1 takes the blind away, before what's on top moves.
 */
void ui_cover_dashboard(int32_t y);
void ui_set_view(ui_view_t v);
/** The top bar's view button shows the view. */
void ui_topbar_refresh(void);
/** Milliseconds since the screen was last touched. */
uint32_t ui_idle_ms(void);

// The hub's set-up on its screen, when it's new (or after a factory reset): a welcome, then here or from a phone. Here
// it's the hub's name, the Wi-Fi (ui_wifi.c), the time zone and the units, then where to find the app. From a phone,
// the hub starts its own hotspot (hotspot.c) and the phone's page asks for the same; the screen follows along. Steps
// slide as the Wi-Fi's do. Where it's got to is kept (setup.c), so a restart in the middle carries on after the Wi-Fi.
#include <stdio.h>
#include <string.h>
#include "esp_app_desc.h"
#include "hotspot.h"
#include "net.h"
#include "setup.h"
#include "ui_internal.h"

static struct {
    lv_obj_t *welcome, *name_view, *name, *address, *name_kb, *name_error;
    lv_obj_t *region_view, *regions, *zone_view, *zone_title, *zones;
    lv_obj_t *units_view, *gravity, *temperature;
    lv_obj_t *phone_view, *phone_title, *phone_two, *phone_qr, *phone_ssid, *phone_pass, *phone_status, *phone_spinner;
    lv_obj_t *done_view, *done_qr, *done_url, *done_ip;
    lv_obj_t *on;  // the step showing
    char region[16];
    char qr[128];
    hotspot_state_t phone_state;
    bool open, access;  // access: the phone step from the sheet (firmware, logs, Wi-Fi), not the set-up
} Z;

static void go(lv_obj_t *to, bool forward)
{
    lv_obj_t *from = Z.on;
    Z.on = to;
    if (from && from != to) ui_slide_views(to, from, forward, NULL);
    else {
        ui_hide(to, false);
        ui_enter(to, 400, 20);
    }
}

static lv_obj_t *hint(lv_obj_t *parent, const char *text)
{
    lv_obj_t *l = ui_label(parent, F_BODY, COL_MUTED, text);
    lv_obj_set_width(l, LV_PCT(100));
    lv_obj_set_style_pad_hor(l, 4, 0);
    return l;
}

static lv_obj_t *spacer(lv_obj_t *parent)
{
    lv_obj_t *s = ui_box(parent);
    lv_obj_set_flex_grow(s, 1);
    return s;
}

static lv_obj_t *wide_button(lv_obj_t *parent, int icon, const char *text, bool primary, lv_event_cb_t cb)
{
    lv_obj_t *b = ui_button(parent, icon, text, primary, cb, NULL);
    lv_obj_set_width(b, LV_PCT(100));
    return b;
}

static lv_obj_t *qr_card(lv_obj_t *parent, int size)
{
    lv_obj_t *c = ui_box(parent);
    lv_obj_set_style_bg_color(c, lv_color_white(), 0);
    lv_obj_set_style_bg_opa(c, LV_OPA_COVER, 0);
    lv_obj_set_style_radius(c, RADIUS, 0);
    lv_obj_set_style_pad_all(c, 10, 0);
    lv_obj_t *qr = lv_qrcode_create(c);
    lv_qrcode_set_size(qr, size);
    lv_qrcode_set_dark_color(qr, C(COL_QR));
    lv_qrcode_set_light_color(qr, lv_color_white());
    return qr;
}

// ---------------------------------------------------------------- the welcome

static void open_name(void);
static void open_phone(void);
static void show_phone(bool setup);

static void here(lv_event_t *e) { open_name(); }
static void phone(lv_event_t *e) { open_phone(); }

static void build_welcome(void)
{
    Z.welcome = ui_view();
    lv_obj_set_flex_align(Z.welcome, LV_FLEX_ALIGN_START, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    lv_obj_set_style_pad_top(Z.welcome, 64, 0);
    lv_obj_t *logo = lv_image_create(Z.welcome);
    lv_image_set_src(logo, ui_logo(96));
    lv_obj_t *t = ui_label(Z.welcome, F_TITLE, COL_TEXT, "Welcome to BrewHooker");
    lv_obj_set_style_margin_top(t, 12, 0);
    lv_obj_t *h = ui_label(Z.welcome, F_BODY, COL_MUTED, "Let's get this hub on your Wi-Fi. It takes a couple of minutes.");
    lv_obj_set_width(h, LV_PCT(90));
    lv_obj_set_style_text_align(h, LV_TEXT_ALIGN_CENTER, 0);
    spacer(Z.welcome);
    wide_button(Z.welcome, IC_RIGHT, "Set it up here", true, here);
    wide_button(Z.welcome, IC_WIFI, "Set it up from a phone", false, phone);
    lv_obj_t *p = ui_label(Z.welcome, F_SMALL, COL_FAINT, "From a phone: join the hub's own Wi-Fi and fill in a page.");
    lv_obj_set_width(p, LV_PCT(100));
    lv_obj_set_style_text_align(p, LV_TEXT_ALIGN_CENTER, 0);
    char v[48];
    snprintf(v, sizeof(v), "Firmware %s", esp_app_get_description()->version);
    lv_obj_t *ver = ui_label(Z.welcome, F_SMALL, COL_FAINT, v);
    lv_obj_set_style_margin_top(ver, 8, 0);
}

// ---------------------------------------------------------------- the hub's name

static void name_changed(lv_event_t *e)
{
    char host[48], text[80];
    setup_network_name(lv_textarea_get_text(Z.name), host, sizeof(host));
    snprintf(text, sizeof(text), "On your network as %s.local", host);
    ui_label_text(Z.address, text);
    ui_label_text(Z.name_error, "");
}

static void name_next(lv_event_t *e)
{
    const char *name = lv_textarea_get_text(Z.name);
    while (*name == ' ') name++;
    if (!name[0]) {
        ui_label_text(Z.name_error, "Give it a name first.");
        return;
    }
    if (setup_set_name(name) != ESP_OK) {
        ui_label_text(Z.name_error, "Couldn't save the name. Try another.");
        return;
    }
    // It slides in over this step (wizard_leave).
    wifi_open(true);
}

static void name_back(lv_event_t *e) { go(Z.welcome, false); }

static void build_name(void)
{
    Z.name_view = ui_view();
    ui_header(Z.name_view, name_back, "Name this hub", NULL);
    hint(Z.name_view, "Shown in the app and on this screen.");
    Z.name_kb = ui_keyboard(Z.name_view, name_next);
    Z.name = ui_field(Z.name_view, "BrewHooker", 40, Z.name_kb);
    lv_obj_add_event_cb(Z.name, name_changed, LV_EVENT_VALUE_CHANGED, NULL);
    Z.address = ui_label(Z.name_view, F_BODY, COL_VIOLET_LIGHT, "");
    lv_obj_set_style_pad_hor(Z.address, 4, 0);
    Z.name_error = ui_label(Z.name_view, F_BODY, COL_DANGER, "");
    wide_button(Z.name_view, IC_RIGHT, "Next", true, name_next);
    lv_obj_move_foreground(Z.name_kb);
}

static void open_name(void)
{
    setup_begin();
    char name[48];
    setup_name(name, sizeof(name));
    lv_textarea_set_text(Z.name, name[0] ? name : "BrewHooker");
    lv_keyboard_set_textarea(Z.name_kb, Z.name);
    name_changed(NULL);
    go(Z.name_view, true);
}

// ---------------------------------------------------------------- the time zone: a region, then a place

static void open_units(bool forward);

static void zone_picked(lv_event_t *e)
{
    const char *zone = lv_event_get_user_data(e);
    setup_set_zone(zone);
    open_units(true);
}

/** "Argentina / Buenos Aires" from "America/Argentina/Buenos_Aires". */
static void place_name(const char *zone, char *out, size_t len)
{
    const char *p = strchr(zone, '/');
    p = p ? p + 1 : zone;
    size_t n = 0;
    for (; *p && n + 4 < len; p++) {
        if (*p == '_') out[n++] = ' ';
        else if (*p == '/') {
            memcpy(out + n, " / ", 3);
            n += 3;
        } else out[n++] = *p;
    }
    out[n] = 0;
}

static void region_picked(lv_event_t *e)
{
    const char *region = lv_event_get_user_data(e);
    if (!strcmp(region, "UTC")) {
        setup_set_zone("UTC");
        open_units(true);
        return;
    }
    snprintf(Z.region, sizeof(Z.region), "%s", region);
    lv_label_set_text(Z.zone_title, !strcmp(region, "Indian") ? "Indian Ocean" : region);
    lv_obj_clean(Z.zones);
    size_t n = strlen(region);
    for (int i = 0; i < SETUP_ZONE_COUNT; i++) {
        const char *z = SETUP_ZONES[i].name;
        if (strncmp(z, region, n) || z[n] != '/') continue;
        char place[64];
        place_name(z, place, sizeof(place));
        ui_list_row(Z.zones, -1, 0, place, zone_picked, (void *)z);
    }
    lv_obj_scroll_to_y(Z.zones, 0, LV_ANIM_OFF);
    go(Z.zone_view, true);
}

static void zone_back(lv_event_t *e) { go(Z.region_view, false); }

static void build_zone(void)
{
    static const char *const REGIONS[] = {"Europe", "America", "Australia", "Pacific", "Asia", "Africa", "Atlantic", "Indian", "Antarctica", "Arctic", "UTC"};
    static const char *const LABELS[] = {"Europe", "Americas", "Australia", "Pacific", "Asia", "Africa", "Atlantic", "Indian Ocean", "Antarctica", "Arctic", "UTC"};
    Z.region_view = ui_view();
    ui_header(Z.region_view, NULL, "Time zone", NULL);
    hint(Z.region_view, "For its clock, the charts and the daily backups.");
    Z.regions = ui_list(Z.region_view);
    for (size_t i = 0; i < sizeof(REGIONS) / sizeof(REGIONS[0]); i++) {
        lv_obj_t *r = ui_list_row(Z.regions, IC_CLOCK, COL_VIOLET2, LABELS[i], region_picked, (void *)REGIONS[i]);
        ui_icon(r, IC_RIGHT, IS_20, C(COL_FAINT));
    }
    Z.zone_view = ui_view();
    ui_header(Z.zone_view, zone_back, "", &Z.zone_title);
    Z.zones = ui_list(Z.zone_view);
}

static void open_zone(bool forward) { go(Z.region_view, forward); }

// ---------------------------------------------------------------- the units

static void open_done(void);

static void units_next(lv_event_t *e)
{
    setup_set_units(ui_segmented_get(Z.gravity) == 1, ui_segmented_get(Z.temperature) == 1);
    open_done();
}

static void units_back(lv_event_t *e) { open_zone(false); }

static void build_units(void)
{
    static const char *const GRAVITY[] = {"SG", "\xc2\xb0Plato"};
    static const char *const TEMP[] = {"\xc2\xb0" "C", "\xc2\xb0" "F"};
    Z.units_view = ui_view();
    ui_header(Z.units_view, units_back, "Units", NULL);
    lv_obj_t *c = ui_card(Z.units_view, RADIUS_L);
    lv_obj_set_size(c, LV_PCT(100), LV_SIZE_CONTENT);
    lv_obj_set_style_pad_all(c, 16, 0);
    lv_obj_set_style_pad_row(c, 12, 0);
    lv_obj_set_flex_flow(c, LV_FLEX_FLOW_COLUMN);
    ui_label(c, F_SMALL, COL_MUTED, "Gravity");
    Z.gravity = ui_segmented(c, GRAVITY, 2, 0, NULL);
    ui_label(c, F_SMALL, COL_MUTED, "Temperature");
    Z.temperature = ui_segmented(c, TEMP, 2, 0, NULL);
    hint(Z.units_view, "What the app shows to start with, and what notifications use. Anyone can pick their own in the app.");
    spacer(Z.units_view);
    wide_button(Z.units_view, IC_RIGHT, "Next", true, units_next);
}

static void open_units(bool forward)
{
    bool plato, fahrenheit;
    setup_units(&plato, &fahrenheit);
    ui_segmented_set(Z.gravity, plato);
    ui_segmented_set(Z.temperature, fahrenheit);
    go(Z.units_view, forward);
}

// ---------------------------------------------------------------- done: where to find the app

static void show_dashboard(lv_event_t *e) { ui_show_dashboard(); }

static void build_done(void)
{
    Z.done_view = ui_view();
    lv_obj_set_flex_align(Z.done_view, LV_FLEX_ALIGN_START, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    lv_obj_set_style_pad_top(Z.done_view, 40, 0);
    lv_obj_t *ok = ui_icon(Z.done_view, IC_CHECK, IS_32, C(COL_SUCCESS));
    (void)ok;
    ui_label(Z.done_view, F_TITLE, COL_TEXT, "All set");
    lv_obj_t *h = ui_label(Z.done_view, F_BODY, COL_MUTED,
                           "Open BrewHooker on your phone or computer to add your pills and set an owner PIN.");
    lv_obj_set_width(h, LV_PCT(92));
    lv_obj_set_style_text_align(h, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_t *qr = qr_card(Z.done_view, 200);
    lv_obj_set_style_margin_top(lv_obj_get_parent(qr), 12, 0);
    Z.done_qr = qr;
    Z.done_url = ui_label(Z.done_view, F_NAME, COL_VIOLET_LIGHT, "");
    Z.done_ip = ui_label(Z.done_view, F_BODY, COL_MUTED, "");
    spacer(Z.done_view);
    wide_button(Z.done_view, -1, "Show the dashboard", true, show_dashboard);
}

static void refresh_done(void)
{
    char name[48], url[80], ip[20], text[40];
    net_get_name(name, sizeof(name));
    // The name it got (another device may have it): until then, the one it asked for.
    const char *has = net_current_name();
    snprintf(url, sizeof(url), "http://%s.local", has[0] ? has : name);
    if (strcmp(url, Z.qr)) {
        snprintf(Z.qr, sizeof(Z.qr), "%s", url);
        lv_qrcode_update(Z.done_qr, url, strlen(url));
    }
    ui_label_text(Z.done_url, url + 7);
    net_ip(ip, sizeof(ip));
    if (ip[0]) snprintf(text, sizeof(text), "or http://%s", ip);
    else text[0] = 0;
    ui_label_text(Z.done_ip, text);
}

static void open_done(void)
{
    // From a phone, the hotspot stays a little longer, for its page to say so (hotspot.c).
    setup_finish();
    Z.qr[0] = 0;
    refresh_done();
    go(Z.done_view, true);
}

// ---------------------------------------------------------------- from a phone

static void phone_back(lv_event_t *e)
{
    hotspot_stop();
    if (Z.access) ui_show_dashboard();
    else go(Z.welcome, false);
}

static void build_phone(void)
{
    Z.phone_view = ui_view();
    ui_header(Z.phone_view, phone_back, "From a phone", &Z.phone_title);
    lv_obj_t *c = ui_card(Z.phone_view, RADIUS_L);
    lv_obj_set_size(c, LV_PCT(100), LV_SIZE_CONTENT);
    lv_obj_set_style_pad_all(c, 16, 0);
    lv_obj_set_style_pad_row(c, 8, 0);
    lv_obj_set_flex_flow(c, LV_FLEX_FLOW_COLUMN);
    lv_obj_set_flex_align(c, LV_FLEX_ALIGN_START, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    ui_label(c, F_BODY, COL_TEXT, "1. Scan this to join the hub's Wi-Fi");
    Z.phone_qr = qr_card(c, 180);
    Z.phone_ssid = ui_label(c, F_NAME, COL_TEXT, "");
    Z.phone_pass = ui_label(c, F_BODY_L, COL_VIOLET_LIGHT, "");
    Z.phone_two = ui_label(Z.phone_view, F_BODY, COL_TEXT, "");
    lv_obj_set_width(Z.phone_two, LV_PCT(100));
    lv_obj_set_style_pad_hor(Z.phone_two, 4, 0);
    // On a line of its own: it mustn't break in the middle.
    lv_obj_t *url = ui_label(Z.phone_view, F_NAME, COL_VIOLET_LIGHT, "http://" HOTSPOT_IP);
    lv_obj_set_style_pad_hor(url, 4, 0);
    lv_obj_set_style_margin_top(url, -6, 0);
    lv_obj_t *st = ui_box(Z.phone_view);
    lv_obj_set_width(st, LV_PCT(100));
    lv_obj_set_flex_flow(st, LV_FLEX_FLOW_ROW);
    lv_obj_set_flex_align(st, LV_FLEX_ALIGN_START, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    lv_obj_set_style_pad_column(st, 10, 0);
    lv_obj_set_style_pad_hor(st, 4, 0);
    Z.phone_spinner = lv_spinner_create(st);
    lv_obj_set_size(Z.phone_spinner, 22, 22);
    lv_spinner_set_anim_params(Z.phone_spinner, 900, 220);
    lv_obj_set_style_arc_width(Z.phone_spinner, 3, 0);
    lv_obj_set_style_arc_color(Z.phone_spinner, C(COL_SURFACE3), 0);
    lv_obj_set_style_arc_width(Z.phone_spinner, 3, LV_PART_INDICATOR);
    lv_obj_set_style_arc_color(Z.phone_spinner, C(COL_VIOLET2), LV_PART_INDICATOR);
    Z.phone_status = ui_label(st, F_BODY, COL_MUTED, "");
    lv_obj_set_flex_grow(Z.phone_status, 1);
}

static void phone_follow(void)
{
    hotspot_info_t h;
    hotspot_info(&h);
    char text[160];
    bool busy = true;
    uint32_t color = COL_MUTED;
    switch (h.state) {
        case HOTSPOT_OFF: snprintf(text, sizeof(text), "The hotspot didn't start. Go back and try again."); busy = false; color = COL_DANGER; break;
        case HOTSPOT_WAITING: snprintf(text, sizeof(text), "Waiting for a phone..."); break;
        case HOTSPOT_PHONE: snprintf(text, sizeof(text), "A phone has joined. Waiting for the page..."); break;
        case HOTSPOT_JOINING: snprintf(text, sizeof(text), "Joining %s...", h.network); break;
        case HOTSPOT_JOINED: snprintf(text, sizeof(text), "On %s.", h.network); busy = false; color = COL_SUCCESS; break;
        case HOTSPOT_FAILED: snprintf(text, sizeof(text), "%s Try again on the phone.", h.error); busy = false; color = COL_DANGER; break;
    }
    ui_label_text(Z.phone_status, text);
    lv_obj_set_style_text_color(Z.phone_status, C(color), 0);
    ui_hide(Z.phone_spinner, !busy);
    Z.phone_state = h.state;
}

static void open_phone(void)
{
    Z.access = false;
    setup_begin();
    show_phone(true);
    go(Z.phone_view, true);
}

/** Puts the hotspot's name and password on the phone step, and what the page is for. */
static void show_phone(bool setup)
{
    lv_label_set_text(Z.phone_title, setup ? "From a phone" : "Phone access");
    lv_label_set_text(Z.phone_two, setup ? "2. A page opens on the phone. If it doesn't, open this and fill it in:"
                                         : "2. Then open this for the Wi-Fi, firmware and logs (the hotspot turns off by itself after 15 minutes):");
    if (hotspot_start(setup) == ESP_OK) {
        hotspot_info_t h;
        hotspot_info(&h);
        // A phone's camera joins the network from this.
        snprintf(Z.qr, sizeof(Z.qr), "WIFI:T:WPA;S:%s;P:%s;;", h.ssid, h.pass);
        lv_qrcode_update(Z.phone_qr, Z.qr, strlen(Z.qr));
        ui_label_text(Z.phone_ssid, h.ssid);
        char pass[80];
        snprintf(pass, sizeof(pass), "Password: %s", h.pass);
        ui_label_text(Z.phone_pass, pass);
    }
    phone_follow();
}

void wizard_phone_access(void)
{
    Z.access = true;
    Z.open = true;
    show_phone(false);
    Z.on = ui_dashboard_view();
    go(Z.phone_view, true);
}

// ---------------------------------------------------------------- the rest of the screen's side

void wizard_create(void)
{
    // Built again (in another theme): its steps went with the rest.
    Z.on = NULL;
    Z.open = Z.access = false;
    Z.qr[0] = 0;
    build_welcome();
    build_name();
    build_zone();
    build_units();
    build_done();
    build_phone();
}

void wizard_open(void)
{
    Z.open = true;
    Z.access = false;
    Z.on = NULL;
    // Restarted in the middle, after the Wi-Fi: on from there.
    if (net_is_configured()) open_zone(true);
    else go(Z.welcome, true);
}

void wizard_wifi_joined(void)
{
    Z.on = wifi_leave();
    Z.open = true;
    open_zone(true);
}

void wizard_wifi_back(void)
{
    Z.on = wifi_leave();
    Z.open = true;
    go(Z.name_view, false);
}

lv_obj_t *wizard_leave(void)
{
    if (!Z.open) return NULL;
    Z.open = false;
    return Z.on;
}

void wizard_poll(void)
{
    if (!Z.open) return;
    if (Z.on == Z.done_view) {
        refresh_done();
    } else if (Z.on == Z.phone_view) {
        phone_follow();
        // The phone set the rest up too: where to find the app.
        if (!Z.access && Z.phone_state == HOTSPOT_JOINED) open_done();
        // Turned itself off, unused.
        else if (Z.access && Z.phone_state == HOTSPOT_OFF) ui_show_dashboard();
    } else if (Z.on == Z.welcome && net_connected()) {
        // Joined some other way (the console): on to what's left.
        setup_begin();
        open_zone(true);
    }
}

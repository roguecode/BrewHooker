// What the board's own screen shows (ui*.c, in the web app's look):
// - Wi-Fi: a welcome and the networks to pick from (or one typed) and its password; first while no Wi-Fi is saved.
// - The dashboard: the devices as the web app's cards, in one of three views (a device to a page, a grid, a list),
//   sliding page to page by themselves or with a finger; a tapped tile or row shows its device's card.
// - The hub's own sheet: how to open the app (a QR code), its status, the screen's settings and the Wi-Fi.
// Everything here runs on LVGL's task.
#pragma once

#include <stddef.h>
#include <stdint.h>

void ui_start(void);
/** What JavaScript sent: { hub: {...}, cards: [...] } (js/esp/screen-feed.ts). */
void ui_update(const char *json);
/** The screen's settings, as JSON for JavaScript: { view, rotate, range, serial } (serial: what it shows changed). */
void ui_prefs_json(char *out, size_t len);

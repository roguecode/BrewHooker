// What the board's own screen shows. Three views:
// - Wi-Fi: picking a network (or typing one) and its password; shown first while no Wi-Fi is saved.
// - TV: the pills, one card at a time, as the web app's TV mode (from js/esp/screen-feed.ts).
// - Hub: its address (with a QR code), Wi-Fi, Bluetooth, version and brightness, from the button on the TV view.
// Everything here runs on LVGL's task.
#pragma once

void ui_start(void);
/** What JavaScript sent: { hub: {...}, cards: [...] }. */
void ui_update(const char *json);

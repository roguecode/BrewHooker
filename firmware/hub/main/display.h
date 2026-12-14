// The board's own screen (Guition JC4880P443C: 4.3" 480x800, touch): what it shows is in ui.c, fed by the hub's
// JavaScript (js/esp/screen-feed.ts).
#pragma once

#include <stdbool.h>
#include "esp_err.h"
#include "quickjs.h"

/** Starts the screen, touch and the UI. Without it the hub runs as before (the screen stays dark). */
esp_err_t display_start(void);
bool display_available(void);
/** What to show (JSON, from JavaScript): taken on LVGL's task. */
void display_update(const char *json);
/** Brightness, 5 to 100 (it dims when nobody's touched it for a while). */
void display_set_brightness(int percent);
/** Keeps the brightness for the next start (when the slider is let go, not as it moves). */
void display_save_brightness(void);
int display_brightness(void);
/** Wakes a dimmed screen (as a touch would). */
void display_wake(void);
/** For checking the UI from the console: prints the screen (RLE'd RGB565, base64) and presses/drags as a finger would. */
void display_shot(void);
void display_press(int x1, int y1, int x2, int y2, int ms);

void js_display_install(JSContext *ctx);

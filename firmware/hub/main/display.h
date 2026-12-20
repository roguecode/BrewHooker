// The board's own screen (Guition JC4880P443C: 4.3" 480x800, touch): what it shows is in ui.c, fed by the hub's
// JavaScript (js/esp/screen-feed.ts).
#pragma once

#include <stdbool.h>
#include <stdint.h>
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
/** When the screen was last touched (esp_timer's clock). */
int64_t display_touched_us(void);
/** Logs how long frames take to draw, each second something moves (the console's `fps`). */
void display_fps_log(bool on);
/** For checking the UI from the console: prints the screen (RLE'd RGB565, base64) and presses/drags as a finger would. */
void display_shot(void);
void display_press(int x1, int y1, int x2, int y2, int ms);

/**
 * Something drawn over each frame just before it's shown (on LVGL's task), with display_copy and display_blend: for
 * moving pictures of the UI faster than LVGL could draw them. NULL stops it.
 */
typedef void (*display_composer_t)(uint16_t *frame, void *arg);
void display_set_composer(display_composer_t cb, void *arg);
/** Stops `cb` drawing over the frames (if it still is: another may have taken over). */
void display_end_composer(display_composer_t cb);
bool display_composing(void);
/**
 * Copies a w x h block from (sx, sy) of an RGB565 picture (an lv_draw_buf_t) to (dx, dy) of the frame, by the PPA.
 * Clipped to both.
 */
bool display_copy(uint16_t *frame, const void *pic, int sx, int sy, int w, int h, int dx, int dy);
/** As display_copy, the picture at `alpha` over another picture's same block as the frame's (the background). */
bool display_blend(uint16_t *frame, const void *under, const void *pic, int sx, int sy, int w, int h, int dx, int dy, uint8_t alpha);
/** Copies the frame on the screen into a full-screen RGB565 picture (an lv_draw_buf_t), on LVGL's task. */
bool display_grab(void *pic);

void js_display_install(JSContext *ctx);

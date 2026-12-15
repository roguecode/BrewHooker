// Pictures for screens (`__pictures`): ThorVG draws the hub's SVG, then PNG, JPEG or BMP. See pictures.c.
#pragma once

#include <stdbool.h>
#include <stdint.h>
#include "quickjs.h"

void js_pictures_install(JSContext *ctx);

/** An SVG drawn at w x h into `out` (w * h pixels, LVGL's ARGB8888: B, G, R, A in memory, not premultiplied). */
typedef struct {
    const char *svg;
    int w, h;
    uint32_t *out;
} pictures_svg_t;

/** Draws SVGs for the board's own screen (its icons), waiting for them. False when any couldn't be drawn. */
bool pictures_draw_svgs(pictures_svg_t *jobs, int n);

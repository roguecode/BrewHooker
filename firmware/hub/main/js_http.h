#pragma once

#include "esp_err.h"
#include "quickjs.h"

/**
 * Adds `__http` to the engine: the hub's web server (esp_http_server). The web app is served from the firmware image
 * without involving JavaScript; everything under /api is handed to JavaScript (js/node/fastify.ts), which reads bodies
 * and sends responses through worker tasks so a slow client never holds the hub up; /api/live is a WebSocket.
 */
void js_http_install(JSContext *ctx);
/** The web server on port 80, if it isn't running yet (the hotspot's page, hotspot.c, may need it before JavaScript). */
esp_err_t js_http_start(void);

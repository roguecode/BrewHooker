// Requests the hub makes (fetch() and node:http's request, in js/node/fetch.ts): esp_http_client, over TLS with the
// usual root certificates. Each request has its own task, so a slow server holds up nothing else; JavaScript queues
// operations on it (write the body, read the response...) and gets a promise for each.
#pragma once

#include "quickjs.h"

void js_fetch_install(JSContext *ctx);

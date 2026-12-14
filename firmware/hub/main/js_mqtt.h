// MQTT for the hub's JavaScript (`__mqtt`), on ESP-IDF's client: see js_mqtt.c and js/node/packages.ts.
#pragma once

#include "quickjs.h"

void js_mqtt_install(JSContext *ctx);

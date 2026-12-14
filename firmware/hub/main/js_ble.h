// The hub's own Bluetooth on the ESP32: NimBLE on this chip, talking to the Bluetooth controller on the ESP32-C6
// through ESP-Hosted. It listens for adverts and passes on the ones whose manufacturer data starts with a pattern the
// hub asked for (as BlueZ's advertisement monitor does on a Pi): see js/esp/bluetooth.ts.
#pragma once

#include "quickjs.h"

void js_ble_install(JSContext *ctx);

/**
 * A big transfer starts (true) or ends (false). Listening at all cuts the ESP32-C6's Wi-Fi to a tenth of its speed, so
 * listening pauses while any are under way, and starts again shortly after the last one ends.
 */
void js_ble_hold(bool on);

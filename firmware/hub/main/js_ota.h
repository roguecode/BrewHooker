// Updating the hub's firmware from a release (`__ota`): see js_ota.c.
#pragma once

#include "quickjs.h"

void js_ota_install(JSContext *ctx);
/** At start: a firmware just installed has a while to confirm itself before the board goes back to the one before. */
void ota_start_trial(void);
/** The release asset this board and chip take: rapthooker-<version>-<this>.bin */
const char *ota_asset(void);

// Updating the hub's firmware from a release (`__ota`): see js_ota.c.
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include "esp_partition.h"
#include "quickjs.h"

void js_ota_install(JSContext *ctx);
/** At start: a firmware just installed has a while to confirm itself before the board goes back to the one before. */
void ota_start_trial(void);
/** The release asset this board and chip take: rapthooker-<version>-<this>.bin */
const char *ota_asset(void);
/** The firmware written to `part` (its first `len` bytes) is for this board, not another's. */
bool ota_image_for_board(const esp_partition_t *part, size_t len);

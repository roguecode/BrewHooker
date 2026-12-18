// The co-processor's firmware (ESP-Hosted's, on the ESP32-C6, or the ESP32-C5 of newer ESP32-P4-NANO boards): this
// image carries the version its ESP-Hosted host side was built for (c6/build.py) and puts it on the co-processor when
// it runs an older one.
#pragma once

#include <stdbool.h>
#include <stddef.h>

/**
 * Updates the co-processor when it runs an older firmware than this image carries for it: then restarts the board, so
 * ESP-Hosted starts again with the new firmware. Returns (without restarting) when there's nothing to do, the image
 * has none for this chip or the update failed; an update that keeps failing is tried at most a few times. A cut-off
 * update leaves it on its old firmware. While this firmware is on trial (just updated) it waits: see c6_update_waiting.
 */
void c6_update_if_older(void);

/** True when the co-processor is due an update that waited for this firmware to be kept (done at the next start). */
bool c6_update_waiting(void);

/** The firmware version this image carries for the co-processor that answered ("2.13.1"), or "?". */
const char *c6_bundled_version(void);

/** "ESP32-C6" or "ESP32-C5", once it has answered; "co-processor" until then. */
const char *c6_chip_name(void);

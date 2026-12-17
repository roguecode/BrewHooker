// The ESP32-C6's firmware (ESP-Hosted's co-processor firmware): this image carries the version its ESP-Hosted host
// side was built for (c6/network_adapter.bin) and puts it on the C6 when the C6 runs an older one.
#pragma once

#include <stdbool.h>
#include <stddef.h>

/**
 * Updates the C6 when it runs an older firmware than this image carries: then restarts the board, so ESP-Hosted
 * starts again with the new firmware. Returns (without restarting) when there's nothing to do or the update failed;
 * an update that keeps failing is tried at most a few times. A cut-off update leaves the C6 on its old firmware.
 * While this firmware is on trial (just updated) it waits: see c6_update_waiting.
 */
void c6_update_if_older(void);

/** True when the C6 is due an update that waited for this firmware to be kept (it's done at the next start). */
bool c6_update_waiting(void);

/** The firmware version this image carries for the C6 ("2.13.1"). */
const char *c6_bundled_version(void);

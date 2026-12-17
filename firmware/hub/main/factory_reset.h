// Putting the board back as it came. See factory_reset.c.
#pragma once

#include "esp_err.h"

/** Asks for everything to go at the restart, a second from now (the card's data and every setting; not the firmware). */
esp_err_t factory_reset_request(void);
/** At start, once the card is mounted and before anything uses it: does what was asked, then restarts. */
void factory_reset_check(void);

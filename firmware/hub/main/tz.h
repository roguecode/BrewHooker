#pragma once

#include "esp_err.h"

/** Puts the saved time zone in place (UTC without one). Before anything uses local time. */
void tz_start(void);
/** The saved time zone's name ("Europe/Berlin"), or "" when there isn't one. */
const char *tz_name(void);
/** Saves the time zone (its name and POSIX rule, "CET-1CEST,M3.5.0,M10.5.0/3") and uses it from now on. */
esp_err_t tz_set(const char *name, const char *rule);

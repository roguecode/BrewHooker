// Setting a new hub up, on its screen (ui_setup.c) or from a phone (hotspot.c): the choices, and where it's got to.
// See setup.c.
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include "esp_err.h"

typedef struct {
    const char *name;  // "Europe/Berlin"
    const char *rule;  // its POSIX TZ rule
} setup_zone_t;

/** Every time zone, by name (UTC first): made by js/tz-c.mjs when the firmware is built. */
extern const setup_zone_t SETUP_ZONES[];
extern const int SETUP_ZONE_COUNT;

/** No Wi-Fi saved yet, or a set-up was started and not finished (the board restarted in the middle). */
bool setup_needed(void);
/** Started: the hub's set-up shows again after a restart until setup_finish. */
void setup_begin(void);
void setup_finish(void);
/** It's been on a network (since it was new, or reset): kept, for a board without a screen (hotspot.c). */
bool setup_was_online(void);
void setup_online(void);

/** The hub's name ("Garage brewery"), and its name on the network from it (garage-brewery.local, used at once). */
esp_err_t setup_set_name(const char *name);
/** The name a hub's name gives on the network: lower-case letters, digits and hyphens, up to 40. */
void setup_network_name(const char *name, char *out, size_t len);
/** The name chosen so far ("" when none has been). */
void setup_name(char *out, size_t len);
/** By its name, from SETUP_ZONES. */
esp_err_t setup_set_zone(const char *zone);
esp_err_t setup_set_units(bool plato, bool fahrenheit);
void setup_units(bool *plato, bool *fahrenheit);

/**
 * Choices JavaScript hasn't applied yet (the hub's name and units are in its settings): true once after each change,
 * with them. `name` is "" and `units` false for what wasn't chosen.
 */
bool setup_take(char *name, size_t len, bool *units, bool *plato, bool *fahrenheit);

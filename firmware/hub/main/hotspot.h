// The hub's own Wi-Fi hotspot, for setting it up from a phone, and later for putting firmware on it by hand and taking
// its logs. See hotspot.c.
#pragma once

#include <stdbool.h>
#include "esp_err.h"
#include "esp_http_server.h"

typedef enum {
    HOTSPOT_OFF,
    HOTSPOT_WAITING,  // for a phone
    HOTSPOT_PHONE,    // a phone has joined it
    HOTSPOT_JOINING,  // the phone asked for a Wi-Fi network: the hub is joining it
    HOTSPOT_JOINED,   // and it's on it
    HOTSPOT_FAILED,   // it couldn't join it (error says why)
} hotspot_state_t;

typedef struct {
    hotspot_state_t state;
    bool setup;              // the hub's first set-up (the page asks for everything)
    char ssid[33], pass[17];  // the hotspot's
    char network[33];         // the Wi-Fi network the phone picked
    char error[96];
} hotspot_info_t;

/** The hub's address on its hotspot: the page is at http://192.168.4.1/. */
#define HOTSPOT_IP "192.168.4.1"
/** The hotspot's password on a board without a screen to show one on (its docs say it). */
#define HOTSPOT_FIXED_PASS "brewhooker"

/** Starts the hotspot (WPA2, a new password each time, or the fixed one): for the first set-up, or for firmware and logs. */
esp_err_t hotspot_start(bool setup);
void hotspot_stop(void);
void hotspot_info(hotspot_info_t *out);
/** A board without a screen: the hotspot comes on by itself when it's on no network, and goes off after. */
void hotspot_auto(void);

/** For the web server (js_http.c): requests that come over the hotspot are its page's, whatever they ask for. */
bool hotspot_owns(httpd_req_t *req);
esp_err_t hotspot_handle(httpd_req_t *req);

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
    char ssid[33], pass[64];  // the hotspot's
    char network[33];         // the Wi-Fi network the phone picked
    char error[96];
} hotspot_info_t;

/** The hub's address on its hotspot: the page is at http://192.168.4.1/. */
#define HOTSPOT_IP "192.168.4.1"
/** The hotspot's password on a board without a screen to show one on, until it's given another (its docs say it). */
#define HOTSPOT_FIXED_PASS "brewhooker"
/** Where a board without a screen keeps its hotspot's password: on the card, to be read on a computer if it's forgotten. */
#define HOTSPOT_PASS_FILE "/sd/hotspot-password.txt"

/** Starts the hotspot (WPA2, a new password each time, or the board's own): for the first set-up, or for firmware and logs. */
esp_err_t hotspot_start(bool setup);
void hotspot_stop(void);
void hotspot_info(hotspot_info_t *out);
/** A board without a screen: the hotspot comes on by itself when it's on no network, and goes off after. */
void hotspot_auto(void);

/** A board without a screen: its hotspot's name ("BrewHooker-1A2B"), and whether it still has HOTSPOT_FIXED_PASS. */
const char *hotspot_ssid(void);
bool hotspot_password_default(void);
/**
 * A board without a screen: a new password for its hotspot (8 to 63 letters, digits or symbols), kept on the card and
 * used at once (a phone on it has to join again). ESP_ERR_INVALID_ARG for one WPA2 won't take, ESP_ERR_NOT_SUPPORTED on
 * a board with a screen, ESP_ERR_INVALID_STATE without a card to keep it on.
 */
esp_err_t hotspot_set_password(const char *password);

/** For the web server (js_http.c): requests that come over the hotspot are its page's, whatever they ask for. */
bool hotspot_owns(httpd_req_t *req);
esp_err_t hotspot_handle(httpd_req_t *req);

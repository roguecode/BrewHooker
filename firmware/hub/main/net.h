#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "esp_err.h"

/** Starts Ethernet (a board with it) and Wi-Fi (through the ESP32-C6), joining the network saved with `net_set_wifi`. */
esp_err_t net_start(void);
/** Saves the network to join and joins it. An empty password is an open network. */
esp_err_t net_set_wifi(const char *ssid, const char *password);
/** Joins a network and saves it once it's on it; otherwise goes back to the saved one. Blocks up to `timeout_ms`. */
esp_err_t net_try_wifi(const char *ssid, const char *password, int timeout_ms);
/** Off its Wi-Fi network for now (true), without forgetting it, and back (false). Joining a network ends it too. */
void net_hold_wifi(bool hold);
/** Puts the saved network aside (as on a new board) and back, joining it through net_try_wifi. */
esp_err_t net_forget_wifi(void);
esp_err_t net_restore_wifi(void);
/** On a network: Wi-Fi or Ethernet. */
bool net_connected(void);
/** On Wi-Fi (its saved network, or a device's hotspot). */
bool net_wifi_connected(void);
/** An address on Ethernet (a board with it, and a cable in). */
bool net_ethernet(void);
/** Why it last couldn't join or lost the network (a wifi_err_reason_t), 0 since it joined; and that in words. */
int net_last_failure(void);
const char *net_reason_text(int reason);
/** The hub's IPv4 address on the network (Ethernet's when it's on both), or "" when it isn't on one. */
void net_ip(char *out, size_t len);
/** Its address on Wi-Fi, or "". */
void net_wifi_ip(char *out, size_t len);
/** The network's name, the signal (dBm) and the ESP32-C6's ESP-Hosted version, for the log and diagnostics. */
void net_describe(char *out, size_t len);
/** Ethernet's address, speed and duplex (or "no cable"), the same way. */
void net_describe_ethernet(char *out, size_t len);
/** True once the clock has been set from the network. */
bool net_time_synced(void);
/** The name the hub wants on the network (net_set_name, or the board's default: brewhooker, rapthooker on older ones). */
void net_get_name(char *out, size_t len);
/** The name it has (the one it wants, unless another device has that): "" before it's on the network. */
const char *net_current_name(void);
/** The name it asked for when it joined the network (net_current_name differs when that was taken). */
const char *net_asked_name(void);
/** Saves the name to take (lower-case letters, digits and '-'); it's used from the next start. */
esp_err_t net_set_name(const char *name);
/** Asks the network (mDNS) for `name`.local: its IPv4 address, or "" when nothing answers within `ms`. */
void net_lookup(const char *name, int ms, char *out, size_t len);
/** The ESP32-C6's firmware version ("2.13.1"), or "" when it didn't say. */
const char *net_radio_firmware(void);
/** A network has been saved to join. */
bool net_is_configured(void);
/** The network it's on (or trying), and its signal in dBm (0 when not on one). */
void net_ssid(char *out, size_t len);
int net_rssi(void);

typedef struct {
    char ssid[33];
    int8_t rssi;
    bool secure;
    uint8_t channel;
    uint8_t bssid[6];
} net_ap_t;

/** Looks for networks (a few seconds): the strongest first, one entry per name. Returns how many, or -1. */
int net_scan(net_ap_t *out, int max);
/**
 * Every access point on 2.4 GHz, where devices' hotspots (screens, iSpindels) are: a mesh's, or several devices'
 * hotspots of the same name. Strongest first. Returns how many, or -1.
 */
int net_scan_devices(net_ap_t *out, int max);

/**
 * Joins a device's open hotspot for now (to set a screen or an iSpindel up), without saving it: the hub goes back to
 * its own network with net_leave_hotspot, by itself after 10 minutes, or when it restarts. ESP_OK once it has an
 * address on the hotspot, within `timeout_ms`.
 */
esp_err_t net_join_hotspot(const char *ssid, int timeout_ms);
/** Back on the saved network from a hotspot: ESP_OK once it's on it (or wasn't on a hotspot). */
esp_err_t net_leave_hotspot(int timeout_ms);
bool net_on_hotspot(void);
/** The saved network's password when `ssid` is the saved network and it has one. */
bool net_saved_password(const char *ssid, char *out, size_t len);
/** The channel of the network it's on, 0 when it isn't on one. */
int net_channel(void);

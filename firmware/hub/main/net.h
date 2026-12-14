#pragma once

#include <stdbool.h>
#include <stddef.h>
#include "esp_err.h"

/** Starts Wi-Fi (through the ESP32-C6) and joins the network saved with `net_set_wifi`, if any. */
esp_err_t net_start(void);
/** Saves the network to join and joins it. An empty password is an open network. */
esp_err_t net_set_wifi(const char *ssid, const char *password);
bool net_connected(void);
/** The hub's IPv4 address on the network, or "" when it isn't on one. */
void net_ip(char *out, size_t len);
/** The network's name, the signal (dBm) and the ESP32-C6's ESP-Hosted version, for the log and diagnostics. */
void net_describe(char *out, size_t len);
/** True once the clock has been set from the network. */
bool net_time_synced(void);

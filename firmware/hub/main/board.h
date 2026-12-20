// The board this image is built for (main/Kconfig.projbuild). The hub's JavaScript reads these (js/esp/platform.ts) to
// say what it runs on and which of the hub's features the board has; another board gets its own build.
#pragma once

#include "sdkconfig.h"

#if CONFIG_RH_BOARD_JC4880P443C
#define BOARD_ID "jc4880p443c"
#define BOARD_NAME "Guition JC4880P443C (ESP32-P4, 4.3\" touch screen)"
#elif CONFIG_RH_BOARD_ESP32_P4_NANO
#define BOARD_ID "esp32-p4-nano"
#define BOARD_NAME "Waveshare ESP32-P4-NANO (ESP32-P4, Ethernet)"
// Ethernet: an IP101GRI on the P4's EMAC (RMII), which makes the 50 MHz clock from its own crystal (Waveshare's
// schematic; the same as Espressif's ESP32-P4 Function EV Board).
#define BOARD_ETH_MDC 31
#define BOARD_ETH_MDIO 52
#define BOARD_ETH_PHY_RESET 51
#define BOARD_ETH_PHY_ADDR 1
#define BOARD_ETH_CLK_IN 50
#define BOARD_ETH_TX_EN 49
#define BOARD_ETH_TXD0 34
#define BOARD_ETH_TXD1 35
#define BOARD_ETH_CRS_DV 28
#define BOARD_ETH_RXD0 29
#define BOARD_ETH_RXD1 30
#else
#error "No board chosen: see main/Kconfig.projbuild"
#endif

// In every image, for checking firmware put on it is for this board (js_ota.c): "RHBOARD=" and the board's id.
#define BOARD_MARK "\x01RHBOARD=" BOARD_ID "\x01"

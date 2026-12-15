// The board this image is built for (main/Kconfig.projbuild). The hub's JavaScript reads these (js/esp/platform.ts) to
// say what it runs on and which of the hub's features the board has; another board gets its own build.
#pragma once

#include "sdkconfig.h"

#if CONFIG_RH_BOARD_JC4880P443C
#define BOARD_ID "jc4880p443c"
#define BOARD_NAME "Guition JC4880P443C (ESP32-P4, 4.3\" touch screen)"
#elif CONFIG_RH_BOARD_S3_DEVKIT
#define BOARD_ID "s3-devkit"
#define BOARD_NAME "ESP32-S3 DevKit (N16R8)"
#else
#error "No board chosen: see main/Kconfig.projbuild"
#endif

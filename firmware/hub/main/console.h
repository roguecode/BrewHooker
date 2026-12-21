#pragma once

#include "esp_err.h"

/** The serial console on the USB-Serial/JTAG port: `help` lists its commands. */
esp_err_t console_start(void);

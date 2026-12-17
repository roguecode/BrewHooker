// Screens set up over the board's USB (js/esp/usb-setup.ts), as esptool does on a Pi. See usb_serial.c.
#pragma once

#include "esp_err.h"
#include "quickjs.h"

/** Watches the USB host (usb_drive_start installs it) for serial boards and installs the CDC-ACM driver. */
esp_err_t usb_serial_start(void);
/** Prints the port's state and the devices on it (the console's `usb`). */
void usb_serial_describe(void);
void js_usb_serial_install(JSContext *ctx);

// Backups to a USB stick (labelled RAPTHOOKER) on the board's OTG port: see usb_drive.c.
#pragma once

#include <stdbool.h>
#include "esp_err.h"
#include "quickjs.h"

#define USB_DRIVE_ROOT "/usb"
#define USB_DRIVE_LABEL "RAPTHOOKER"

/** Starts the USB host: a RAPTHOOKER stick plugged in later is mounted at USB_DRIVE_ROOT. */
esp_err_t usb_drive_start(void);
bool usb_drive_mounted(void);
/** A file opened, and closed, by JavaScript (js_node.c): one on the stick keeps its file system until it's closed. */
void usb_drive_opened(const char *path, int fd);
void usb_drive_closed(int fd);
void js_usb_install(JSContext *ctx);

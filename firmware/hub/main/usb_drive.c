/*
 * Backups to a USB stick on the board's USB-C OTG port, as on a Pi: a stick labelled RAPTHOOKER is mounted at /usb
 * while it's plugged in (others are left alone), and the hub copies its backups there (js/esp/usb-drive.ts).
 */
#include <stdio.h>
#include <string.h>
#include <strings.h>
#include "esp_log.h"
#include "ff.h"
#include "diskio_impl.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "js_host.h"
#include "usb/msc_host.h"
#include "usb/msc_host_vfs.h"
#include "usb/usb_host.h"
#include "usb_drive.h"

static const char *TAG = "usb";

static QueueHandle_t s_events;
static msc_host_device_handle_t s_dev;
static msc_host_vfs_handle_t s_vfs;
static volatile bool s_mounted;
static char s_label[24];
// Files on the stick JavaScript has open. Only it uses the stick, on its own task, which is where the stick's file
// system is let go of (let_go): never while one of them is open, or in the middle of a call.
static int s_open_fd[16];
static int s_open_n;
static SemaphoreHandle_t s_gone;

void usb_drive_opened(const char *path, int fd)
{
    if (fd < 0 || strncmp(path, USB_DRIVE_ROOT "/", strlen(USB_DRIVE_ROOT "/"))) return;
    if (s_open_n < (int)(sizeof(s_open_fd) / sizeof(s_open_fd[0]))) s_open_fd[s_open_n++] = fd;
}

void usb_drive_closed(int fd)
{
    for (int i = 0; i < s_open_n; i++) {
        if (s_open_fd[i] == fd) {
            s_open_fd[i] = s_open_fd[--s_open_n];
            return;
        }
    }
}

static void host_task(void *arg)
{
    for (;;) {
        uint32_t flags = 0;
        usb_host_lib_handle_events(portMAX_DELAY, &flags);
        if (flags & USB_HOST_LIB_EVENT_FLAGS_NO_CLIENTS) usb_host_device_free_all();
    }
}

static void on_msc(const msc_host_event_t *event, void *arg) { xQueueSend(s_events, event, 0); }

static void unmount(void)
{
    s_mounted = false;
    if (s_vfs) msc_host_vfs_unregister(s_vfs);
    s_vfs = NULL;
    if (s_dev) msc_host_uninstall_device(s_dev);
    s_dev = NULL;
}

static void attach(uint8_t address)
{
    if (s_dev) return;
    if (msc_host_install_device(address, &s_dev) != ESP_OK) {
        s_dev = NULL;
        ESP_LOGW(TAG, "a USB device that isn't a drive the hub can use");
        return;
    }
    // The drive number msc_host_vfs_register takes: the first free one.
    BYTE pdrv = 0xFF;
    ff_diskio_get_drive(&pdrv);
    const esp_vfs_fat_mount_config_t mount = {.format_if_mount_failed = false, .max_files = 4};
    if (pdrv == 0xFF || msc_host_vfs_register(s_dev, USB_DRIVE_ROOT, &mount, &s_vfs) != ESP_OK) {
        s_vfs = NULL;
        ESP_LOGW(TAG, "a USB drive without a FAT or exFAT file system: not used");
        unmount();
        return;
    }
    char drive[3] = {(char)('0' + pdrv), ':', 0};
    s_label[0] = 0;
    if (f_getlabel(drive, s_label, NULL) != FR_OK) s_label[0] = 0;
    if (strcasecmp(s_label, USB_DRIVE_LABEL)) {
        // As on a Pi, only the stick meant for it: another one might be someone's.
        ESP_LOGI(TAG, "a USB drive labelled \"%s\": only one labelled %s is used for backups", s_label, USB_DRIVE_LABEL);
        unmount();
        return;
    }
    s_mounted = true;
    ESP_LOGI(TAG, "the %s stick is at %s", USB_DRIVE_LABEL, USB_DRIVE_ROOT);
}

/** On JavaScript's task, between its turns: the stick's file system goes once none of its files there is open. */
static void let_go(JSContext *ctx, void *arg)
{
    if (s_open_n) return;
    unmount();
    xSemaphoreGive(s_gone);
}

static void drive_task(void *arg)
{
    msc_host_event_t ev;
    while (xQueueReceive(s_events, &ev, portMAX_DELAY)) {
        if (ev.event == MSC_DEVICE_CONNECTED) attach(ev.device.address);
        else if (ev.event == MSC_DEVICE_DISCONNECTED && s_dev) {
            ESP_LOGI(TAG, "the USB drive was taken out");
            s_mounted = false;
            // Not from under a copy that was under way: it fails, and closes its files, first.
            if (!s_vfs) unmount();
            while (s_dev) {
                if (!js_host_started()) unmount();
                else if (js_host_post(let_go, NULL)) xSemaphoreTake(s_gone, pdMS_TO_TICKS(1000));
                if (s_dev) vTaskDelay(pdMS_TO_TICKS(1000));
            }
        }
    }
}

esp_err_t usb_drive_start(void)
{
    s_events = xQueueCreate(4, sizeof(msc_host_event_t));
    s_gone = xSemaphoreCreateBinary();
    if (!s_events || !s_gone) return ESP_ERR_NO_MEM;
    const usb_host_config_t host = {.intr_flags = ESP_INTR_FLAG_LEVEL1};
    esp_err_t e = usb_host_install(&host);
    if (e != ESP_OK) return e;
    if (xTaskCreate(host_task, "usb-host", 4096, NULL, 4, NULL) != pdPASS) return ESP_ERR_NO_MEM;
    const msc_host_driver_config_t msc = {
        .create_backround_task = true,
        .task_priority = 5,
        .stack_size = 4096,
        .callback = on_msc,
    };
    e = msc_host_install(&msc);
    if (e != ESP_OK) return e;
    if (xTaskCreate(drive_task, "usb-drive", 6144, NULL, 4, NULL) != pdPASS) return ESP_ERR_NO_MEM;
    ESP_LOGI(TAG, "waiting for a USB stick labelled %s", USB_DRIVE_LABEL);
    return ESP_OK;
}

bool usb_drive_mounted(void) { return s_mounted; }

// ---------------------------------------------------------------- JavaScript's side

static JSValue js_mounted(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) { return JS_NewBool(ctx, s_mounted); }

static const JSCFunctionListEntry FUNCS[] = {
    JS_CFUNC_DEF("mounted", 0, js_mounted),
};

void js_usb_install(JSContext *ctx)
{
    JSValue global = JS_GetGlobalObject(ctx);
    JSValue o = JS_NewObject(ctx);
    JS_SetPropertyFunctionList(ctx, o, FUNCS, sizeof(FUNCS) / sizeof(FUNCS[0]));
    JS_SetPropertyStr(ctx, global, "__usb", o);
    JS_FreeValue(ctx, global);
}

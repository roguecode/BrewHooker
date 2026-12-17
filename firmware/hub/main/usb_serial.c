/*
 * Screens set up over the board's USB, as esptool does on a Pi (`__usbSerial`, for js/esp/usb-setup.ts). A board
 * plugged into the USB-C host port talks through its USB-to-serial chip (CH34x, CP210x, or a chip's own USB CDC), with
 * the CDC-ACM host driver, and esp-serial-flasher speaks the ESP boot loader's protocol over that. One job at a time,
 * on a task of its own, each answering JavaScript with a promise.
 */
#include <stdio.h>
#include <string.h>
#include "esp_heap_caps.h"
#include "esp_loader.h"
#include "esp_loader_io.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/idf_additions.h"
#include "freertos/queue.h"
#include "freertos/stream_buffer.h"
#include "freertos/task.h"
#include "js_host.h"
#include "miniz.h"
#include "soc/reg_base.h"
#include "usb/cdc_acm_host.h"
#include "usb/usb_helpers.h"
#include "usb/usb_host.h"
#include "usb/vcp_ch34x.h"
#include "usb/vcp_cp210x.h"
#include "usb_serial.h"

static const char *TAG = "usb-serial";

// esp_rom_md5.h can't be included next to esp_loader.h (both define struct MD5Context, the same way).
void esp_rom_md5_init(struct MD5Context *context);
void esp_rom_md5_update(struct MD5Context *context, const void *buf, uint32_t len);
void esp_rom_md5_final(uint8_t *digest, struct MD5Context *context);

#define PSRAM (MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT)
#define MAX_PORTS 8
#define MAX_REGIONS 4
#define RX_SIZE (32 * 1024)
#define TX_SIZE (24 * 1024)
/** Compressed bytes per write to the flasher stub, as esptool sends them. */
#define BLOCK (16 * 1024)
#define BAUD 115200
/** For writing, once the stub runs. The Pi uses 230400, as CH340s on Linux drop bytes faster; here they keep up. */
#define FAST_BAUD 460800
#define ESPRESSIF_VID 0x303a

typedef struct {
    uint8_t addr;
    uint16_t vid, pid;
    char name[64];
} port_t;

static usb_host_client_handle_t s_client;
static bool s_ready;
static QueueHandle_t s_jobs;
static volatile bool s_busy;
static volatile bool s_stop;

// ---------------------------------------------------------------- the boards plugged in

static void client_task(void *arg)
{
    for (;;) usb_host_client_handle_events(s_client, portMAX_DELAY);
}

static void path_of(uint8_t addr, char *out, size_t len) { snprintf(out, len, "usb%u", addr); }

static const char *chip_name(uint16_t vid, uint16_t pid)
{
    if (vid == NANJING_QINHENG_MICROE_VID) {
        if (pid == CH340_PID || pid == CH340_PID_1) return "CH340";
        if (pid == CH341_PID) return "CH341";
        if (pid == 0x55d3) return "CH343";
        if (pid == 0x55d4) return "CH9102";
        return "CH34x";
    }
    if (vid == SILICON_LABS_VID) return "CP210x";
    if (vid == ESPRESSIF_VID) return "ESP32";
    return NULL;
}

/** One the VCP drivers know: they have no CDC interfaces of their own. */
static bool vcp(uint16_t vid, uint16_t pid)
{
    if (vid == NANJING_QINHENG_MICROE_VID) return pid == CH340_PID || pid == CH340_PID_1 || pid == CH341_PID;
    if (vid == SILICON_LABS_VID) return pid == CP210X_PID || pid == CP2105_PID || pid == CP2108_PID;
    return false;
}

static bool has_cdc_data(usb_device_handle_t h)
{
    const usb_config_desc_t *cfg;
    if (usb_host_get_active_config_descriptor(h, &cfg) != ESP_OK || !cfg) return false;
    int offset = 0;
    const usb_standard_desc_t *d = (const usb_standard_desc_t *)cfg;
    while ((d = usb_parse_next_descriptor_of_type(d, cfg->wTotalLength, USB_B_DESCRIPTOR_TYPE_INTERFACE, &offset))) {
        if (((const usb_intf_desc_t *)d)->bInterfaceClass == 0x0a) return true;  // CDC data
    }
    return false;
}

static void ascii(const usb_str_desc_t *d, char *out, size_t len)
{
    size_t n = 0;
    if (d && d->bLength > 2) {
        for (int i = 0; i < (d->bLength - 2) / 2 && n + 1 < len; i++) {
            uint16_t c = d->wData[i];
            out[n++] = c >= 0x20 && c < 0x7f ? (char)c : '?';
        }
    }
    while (n && out[n - 1] == ' ') n--;
    out[n] = 0;
}

static void name_of(usb_device_handle_t h, uint16_t vid, uint16_t pid, char *out, size_t len)
{
    usb_device_info_t info;
    char maker[24] = "", product[40] = "";
    if (usb_host_device_info(h, &info) == ESP_OK) {
        ascii(info.str_desc_manufacturer, maker, sizeof(maker));
        ascii(info.str_desc_product, product, sizeof(product));
    }
    const char *chip = chip_name(vid, pid);
    // As on Linux, the maker and product; then the chip when they don't say it.
    int n = snprintf(out, len, "%s%s%s", maker, maker[0] && product[0] ? " " : "", product);
    if (chip && !strstr(out, chip)) snprintf(out + n, len - n, n ? " (%s)" : "%s USB serial", chip);
    else if (!n) snprintf(out, len, "USB serial");
}

/** Boards plugged in that have a serial port. */
static int list_ports(port_t *out, int max)
{
    if (!s_ready) return 0;
    uint8_t addrs[MAX_PORTS];
    int n = 0, found = 0;
    if (usb_host_device_addr_list_fill(MAX_PORTS, addrs, &n) != ESP_OK) return 0;
    for (int i = 0; i < n && found < max; i++) {
        usb_device_handle_t h;
        if (usb_host_device_open(s_client, addrs[i], &h) != ESP_OK) continue;
        const usb_device_desc_t *dd;
        if (usb_host_get_device_descriptor(h, &dd) == ESP_OK && (vcp(dd->idVendor, dd->idProduct) || has_cdc_data(h))) {
            port_t *p = &out[found++];
            p->addr = addrs[i];
            p->vid = dd->idVendor;
            p->pid = dd->idProduct;
            name_of(h, p->vid, p->pid, p->name, sizeof(p->name));
        }
        usb_host_device_close(s_client, h);
    }
    return found;
}

/** Each device as it's plugged in, for the log. */
static void client_event(const usb_host_client_event_msg_t *msg, void *arg)
{
    if (msg->event != USB_HOST_CLIENT_EVENT_NEW_DEV) return;
    usb_device_handle_t h;
    if (usb_host_device_open(s_client, msg->new_dev.address, &h) != ESP_OK) return;
    const usb_device_desc_t *dd;
    if (usb_host_get_device_descriptor(h, &dd) == ESP_OK) {
        char name[64];
        name_of(h, dd->idVendor, dd->idProduct, name, sizeof(name));
        bool serial = vcp(dd->idVendor, dd->idProduct) || has_cdc_data(h);
        ESP_LOGI(TAG, "plugged in: %s (%04x:%04x)%s", name, dd->idVendor, dd->idProduct, serial ? ", a serial port" : "");
    }
    usb_host_device_close(s_client, h);
}

// ---------------------------------------------------------------- talking to one

typedef struct {
    esp_loader_port_t base;
    cdc_acm_dev_hdl_t dev;
    StreamBufferHandle_t rx;
    bool jtag;
    volatile bool gone;
    int64_t end_us;
    // Writes are kept until the board's answer is read: esp-serial-flasher writes a packet a few bytes at a time.
    uint8_t *tx;
    size_t tx_len;
} session_t;

static session_t s_session;

static bool on_data(const uint8_t *data, size_t len, void *arg)
{
    session_t *s = arg;
    if (xStreamBufferSend(s->rx, data, len, 0) != len) ESP_LOGW(TAG, "bytes from the board were dropped");
    return true;
}

static void on_event(const cdc_acm_host_dev_event_data_t *event, void *arg)
{
    session_t *s = arg;
    // Closed by the task using it, which notices.
    if (event->type == CDC_ACM_HOST_DEVICE_DISCONNECTED) s->gone = true;
}

static esp_err_t set_baud(session_t *s, uint32_t baud)
{
    cdc_acm_line_coding_t lc = {.dwDTERate = baud, .bCharFormat = 0, .bParityType = 0, .bDataBits = 8};
    esp_err_t e = cdc_acm_host_line_coding_set(s->dev, &lc);
    // A chip's own USB has no baud rate.
    return s->jtag ? ESP_OK : e;
}

static void session_close(void)
{
    if (s_session.dev) cdc_acm_host_close(s_session.dev);
    s_session.dev = NULL;
}

/** Opens the port, without changing DTR or RTS (that would restart the board). ESP_ERR_NOT_FOUND: it isn't there. */
static esp_err_t session_open(const char *path)
{
    session_t *s = &s_session;
    port_t ports[MAX_PORTS];
    int n = list_ports(ports, MAX_PORTS);
    const port_t *p = NULL;
    for (int i = 0; i < n && !p; i++) {
        char name[12];
        path_of(ports[i].addr, name, sizeof(name));
        if (!strcmp(name, path)) p = &ports[i];
    }
    if (!p) return ESP_ERR_NOT_FOUND;
    xStreamBufferReset(s->rx);
    s->tx_len = 0;
    s->gone = false;
    s->dev = NULL;
    s->jtag = p->vid == ESPRESSIF_VID;
    const cdc_acm_host_device_config_t cfg = {
        .connection_timeout_ms = 1000,
        .out_buffer_size = 4096,
        .in_buffer_size = 512,
        .event_cb = on_event,
        .data_cb = on_data,
        .user_arg = s,
    };
    esp_err_t e;
    // The VCP drivers open by product: with two boards of one chip plugged in, whichever came first.
    if (p->vid == NANJING_QINHENG_MICROE_VID && vcp(p->vid, p->pid)) e = ch34x_vcp_open(p->pid, 0, &cfg, &s->dev);
    else if (p->vid == SILICON_LABS_VID) e = cp210x_vcp_open(p->pid, 0, &cfg, &s->dev);
    else {
        const cdc_acm_host_open_config_t open = {
            .vid = p->vid,
            .pid = p->pid,
            .interface_idx = 0,
            .dev_addr = p->addr,
            .connection_timeout_ms = cfg.connection_timeout_ms,
            .out_buffer_size = cfg.out_buffer_size,
            .in_buffer_size = cfg.in_buffer_size,
            .event_cb = on_event,
            .data_cb = on_data,
            .user_arg = s,
        };
        e = cdc_acm_host_open(&open, &s->dev);
    }
    if (e != ESP_OK) {
        s->dev = NULL;
        ESP_LOGW(TAG, "couldn't open %s (%04x:%04x): %s", path, p->vid, p->pid, esp_err_to_name(e));
        return e;
    }
    e = set_baud(s, BAUD);
    if (e != ESP_OK) {
        ESP_LOGW(TAG, "couldn't set %s's baud rate: %s", path, esp_err_to_name(e));
        session_close();
    }
    return e;
}

static esp_err_t flush(session_t *s)
{
    if (!s->tx_len) return ESP_OK;
    size_t len = s->tx_len;
    s->tx_len = 0;
    if (s->gone) return ESP_ERR_INVALID_STATE;
    return cdc_acm_host_data_tx_blocking(s->dev, s->tx, len, 5000);
}

static void lines(session_t *s, bool dtr, bool rts) { cdc_acm_host_set_control_line_state(s->dev, dtr, rts); }

static void op_delay(esp_loader_port_t *port, uint32_t ms)
{
    flush(container_of(port, session_t, base));
    vTaskDelay(pdMS_TO_TICKS(ms ? ms : 1));
}

// esptool's classic reset, through the auto-reset transistors on DTR and RTS (or the chip's own USB).
static void op_reset(esp_loader_port_t *port)
{
    session_t *s = container_of(port, session_t, base);
    flush(s);
    xStreamBufferReset(s->rx);
    lines(s, false, true);
    vTaskDelay(pdMS_TO_TICKS(SERIAL_FLASHER_RESET_HOLD_TIME_MS));
    lines(s, false, false);
}

static void op_enter_bootloader(esp_loader_port_t *port)
{
    session_t *s = container_of(port, session_t, base);
    flush(s);
    xStreamBufferReset(s->rx);
    if (s->jtag) {
        lines(s, true, false);
        vTaskDelay(pdMS_TO_TICKS(SERIAL_FLASHER_BOOT_HOLD_TIME_MS));
        lines(s, true, true);
        op_reset(port);
        return;
    }
    lines(s, false, true);
    vTaskDelay(pdMS_TO_TICKS(SERIAL_FLASHER_BOOT_HOLD_TIME_MS));
    lines(s, true, false);
    vTaskDelay(pdMS_TO_TICKS(SERIAL_FLASHER_RESET_HOLD_TIME_MS));
    lines(s, false, false);
}

static void op_start_timer(esp_loader_port_t *port, uint32_t ms)
{
    container_of(port, session_t, base)->end_us = esp_timer_get_time() + (int64_t)ms * 1000;
}

static uint32_t op_remaining(esp_loader_port_t *port)
{
    int64_t left = (container_of(port, session_t, base)->end_us - esp_timer_get_time()) / 1000;
    return left > 0 ? (uint32_t)left : 0;
}

static void op_log(esp_loader_port_t *port, esp_loader_log_level_t level, const char *fmt, va_list args)
{
    if (level > ESP_LOADER_LOG_LEVEL_WARN) return;
    char line[160];
    vsnprintf(line, sizeof(line), fmt, args);
    if (level == ESP_LOADER_LOG_LEVEL_ERROR) ESP_LOGE(TAG, "%s", line);
    else ESP_LOGW(TAG, "%s", line);
}

static esp_loader_error_t op_change_rate(esp_loader_port_t *port, uint32_t rate)
{
    return set_baud(container_of(port, session_t, base), rate) == ESP_OK ? ESP_LOADER_SUCCESS : ESP_LOADER_ERROR_FAIL;
}

static esp_loader_error_t op_write(esp_loader_port_t *port, const uint8_t *data, uint16_t size, uint32_t timeout)
{
    session_t *s = container_of(port, session_t, base);
    if (s->gone) return ESP_LOADER_ERROR_FAIL;
    if (s->tx_len + size > TX_SIZE && flush(s) != ESP_OK) return ESP_LOADER_ERROR_FAIL;
    if (size > TX_SIZE) return cdc_acm_host_data_tx_blocking(s->dev, data, size, 5000) == ESP_OK ? ESP_LOADER_SUCCESS : ESP_LOADER_ERROR_FAIL;
    memcpy(s->tx + s->tx_len, data, size);
    s->tx_len += size;
    return ESP_LOADER_SUCCESS;
}

/** All `size` bytes, or a timeout (the stream buffer gives back whatever has come). */
static esp_loader_error_t op_read(esp_loader_port_t *port, uint8_t *data, uint16_t size, uint32_t timeout)
{
    session_t *s = container_of(port, session_t, base);
    if (flush(s) != ESP_OK) return ESP_LOADER_ERROR_FAIL;
    const TickType_t start = xTaskGetTickCount(), wait = pdMS_TO_TICKS(timeout);
    size_t got = 0;
    for (;;) {
        TickType_t spent = xTaskGetTickCount() - start;
        TickType_t left = spent < wait ? wait - spent : 0;
        got += xStreamBufferReceive(s->rx, data + got, size - got, left > pdMS_TO_TICKS(50) ? pdMS_TO_TICKS(50) : left);
        if (got == size) return ESP_LOADER_SUCCESS;
        if (s->gone) return ESP_LOADER_ERROR_FAIL;
        if (!left) return ESP_LOADER_ERROR_TIMEOUT;
    }
}

static const esp_loader_port_ops_t OPS = {
    .enter_bootloader = op_enter_bootloader,
    .reset_target = op_reset,
    .start_timer = op_start_timer,
    .remaining_time = op_remaining,
    .delay_ms = op_delay,
    .log = op_log,
    .change_transmission_rate = op_change_rate,
    .write = op_write,
    .read = op_read,
};

// ---------------------------------------------------------------- jobs

typedef enum { JOB_IDENTIFY, JOB_WRITE, JOB_WATCH, JOB_WHOIS } kind_t;

typedef struct {
    uint32_t at;
    uint8_t *data;
    size_t len;
} region_t;

typedef struct {
    kind_t kind;
    char paths[MAX_PORTS][12];
    int path_count;
    int32_t ms;
    region_t regions[MAX_REGIONS];
    int region_count;
    JSValue funcs[2];
    /** write: onProgress(percent); watch: onLines(text). */
    JSValue cb;
    /** Set when it failed: 'busy', 'no-board' or 'failed', with what went wrong. */
    const char *code;
    char error[160];
    char description[48];
    char mac[18];
    int flash_mb;
    bool watched;
    char *found;
    size_t found_len;
} job_t;

static void __attribute__((format(printf, 3, 4))) fail(job_t *j, const char *code, const char *fmt, ...)
{
    if (j->code) return;
    j->code = code;
    va_list args;
    va_start(args, fmt);
    vsnprintf(j->error, sizeof(j->error), fmt, args);
    va_end(args);
    ESP_LOGW(TAG, "%s", j->error);
}

static bool open_for(job_t *j, const char *path)
{
    esp_err_t e = session_open(path);
    if (e == ESP_OK) return true;
    if (e == ESP_ERR_NOT_FOUND) fail(j, "no-board", "The port has gone: the board was unplugged");
    else fail(j, "failed", "Couldn't open the board's USB serial port (%s)", esp_err_to_name(e));
    return false;
}

static const char *loader_error(esp_loader_error_t e)
{
    switch (e) {
        case ESP_LOADER_ERROR_TIMEOUT: return "timed out";
        case ESP_LOADER_ERROR_INVALID_MD5: return "it didn't check out after writing";
        case ESP_LOADER_ERROR_IMAGE_SIZE: return "the firmware doesn't fit in its flash";
        case ESP_LOADER_ERROR_UNSUPPORTED_CHIP: return "a chip it doesn't know";
        case ESP_LOADER_ERROR_INVALID_RESPONSE: return "an answer it didn't understand";
        default: return s_session.gone ? "the board was unplugged" : "it failed";
    }
}

/** Into the boot loader, with esptool's stub running. */
static bool connect(job_t *j, esp_loader_t *loader)
{
    esp_loader_error_t e = ESP_LOADER_ERROR_FAIL;
    s_session.base.ops = &OPS;
    for (int attempt = 0; attempt < 3 && e != ESP_LOADER_SUCCESS && !s_session.gone; attempt++) {
        esp_loader_init_serial(loader, &s_session.base);
        esp_loader_connect_args_t args = ESP_LOADER_CONNECT_DEFAULT();
        e = esp_loader_connect_with_stub(loader, &args);
    }
    if (e == ESP_LOADER_SUCCESS) return true;
    if (s_session.gone) fail(j, "no-board", "The port has gone: the board was unplugged");
    else fail(j, "no-board", "Failed to connect to the board: %s", loader_error(e));
    return false;
}

static const char *chip_description(target_chip_t chip)
{
    switch (chip) {
        case ESP8266_CHIP: return "ESP8266";
        case ESP32_CHIP: return "ESP32";
        case ESP32S2_CHIP: return "ESP32-S2";
        case ESP32C3_CHIP: return "ESP32-C3";
        case ESP32S3_CHIP: return "ESP32-S3";
        case ESP32C2_CHIP: return "ESP32-C2";
        case ESP32C5_CHIP: return "ESP32-C5";
        case ESP32H2_CHIP: return "ESP32-H2";
        case ESP32C6_CHIP: return "ESP32-C6";
        case ESP32P4_CHIP: return "ESP32-P4";
        case ESP32C61_CHIP: return "ESP32-C61";
        default: return "unknown chip";
    }
}

static void identify(job_t *j)
{
    if (!open_for(j, j->paths[0])) return;
    esp_loader_t loader;
    if (!connect(j, &loader)) return;
    target_chip_t chip = esp_loader_get_target(&loader);
    uint8_t mac[6];
    esp_loader_error_t e = esp_loader_read_mac(&loader, mac);
    if (e != ESP_LOADER_SUCCESS) {
        fail(j, "failed", "Couldn't read the board's MAC address: %s", loader_error(e));
        return;
    }
    snprintf(j->mac, sizeof(j->mac), "%02x:%02x:%02x:%02x:%02x:%02x", mac[0], mac[1], mac[2], mac[3], mac[4], mac[5]);
    uint32_t size = 0;
    j->flash_mb = esp_loader_flash_detect_size(&loader, &size) == ESP_LOADER_SUCCESS ? (int)(size / (1024 * 1024)) : -1;
    uint16_t rev = 0;
    if (esp_loader_get_chip_revision(&loader, &rev) == ESP_LOADER_SUCCESS)
        snprintf(j->description, sizeof(j->description), "%s (revision v%u.%u)", chip_description(chip), rev / 100, rev % 100);
    else snprintf(j->description, sizeof(j->description), "%s", chip_description(chip));
    ESP_LOGI(TAG, "%s on %s: %s, %d MB flash", j->description, j->paths[0], j->mac, j->flash_mb);
    // As esptool does after: back to its firmware.
    esp_loader_reset_target(&loader);
}

typedef struct {
    job_t *job;
    int percent;
} progress_t;

static void progress_js(JSContext *ctx, void *arg)
{
    progress_t *p = arg;
    JSValue v = JS_NewInt32(ctx, p->percent);
    JS_FreeValue(ctx, JS_Call(ctx, p->job->cb, JS_UNDEFINED, 1, &v));
    free(p);
}

static void progress(job_t *j, int percent, int *shown)
{
    if (percent == *shown) return;
    progress_t *p = malloc(sizeof(*p));
    if (!p) return;
    *p = (progress_t){j, percent};
    if (js_host_post(progress_js, p)) *shown = percent;
    else free(p);
}

static uint8_t *deflate(tdefl_compressor *d, const uint8_t *data, size_t len, size_t *out_len)
{
    size_t cap = len / 2 + 4096, zlen = 0, done = 0;
    uint8_t *z = heap_caps_malloc(cap, PSRAM);
    if (!z || tdefl_init(d, NULL, NULL, TDEFL_WRITE_ZLIB_HEADER | TDEFL_DEFAULT_MAX_PROBES) != TDEFL_STATUS_OKAY) {
        free(z);
        return NULL;
    }
    for (;;) {
        size_t in_len = len - done, room = cap - zlen;
        tdefl_status st = tdefl_compress(d, data + done, &in_len, z + zlen, &room, TDEFL_FINISH);
        done += in_len;
        zlen += room;
        if (st == TDEFL_STATUS_DONE) break;
        uint8_t *bigger = st == TDEFL_STATUS_OKAY ? heap_caps_realloc(z, cap * 2, PSRAM) : NULL;
        if (!bigger) {
            free(z);
            return NULL;
        }
        z = bigger;
        cap *= 2;
    }
    *out_len = zlen;
    return z;
}

static void write_regions(job_t *j)
{
    if (!open_for(j, j->paths[0])) return;
    esp_loader_t loader;
    if (!connect(j, &loader)) return;
    if (esp_loader_change_transmission_rate(&loader, FAST_BAUD) != ESP_LOADER_SUCCESS) {
        ESP_LOGW(TAG, "the board stays at %d baud", BAUD);
        set_baud(&s_session, BAUD);
    }
    size_t total = 0, before = 0;
    for (int i = 0; i < j->region_count; i++) total += j->regions[i].len;
    tdefl_compressor *d = heap_caps_malloc(sizeof(*d), PSRAM);
    if (!d) {
        fail(j, "failed", "Not enough memory to write the firmware");
        return;
    }
    int shown = -1;
    progress(j, 0, &shown);
    for (int i = 0; i < j->region_count && !j->code; i++) {
        const region_t *r = &j->regions[i];
        size_t zlen = 0;
        uint8_t *z = deflate(d, r->data, r->len, &zlen);
        if (!z) {
            fail(j, "failed", "Not enough memory to write the firmware");
            break;
        }
        struct MD5Context md5;
        uint8_t digest[16];
        char hex[33];
        esp_rom_md5_init(&md5);
        esp_rom_md5_update(&md5, r->data, r->len);
        esp_rom_md5_final(digest, &md5);
        for (int k = 0; k < 16; k++) snprintf(hex + k * 2, 3, "%02x", digest[k]);
        esp_loader_flash_deflate_cfg_t cfg = {.offset = r->at, .image_size = r->len, .compressed_size = zlen, .block_size = BLOCK};
        esp_loader_error_t e = esp_loader_flash_deflate_start(&loader, &cfg);
        for (size_t off = 0; e == ESP_LOADER_SUCCESS && off < zlen; off += BLOCK) {
            size_t n = zlen - off < BLOCK ? zlen - off : BLOCK;
            e = esp_loader_flash_deflate_write(&loader, &cfg, z + off, n);
            progress(j, (int)((before + (uint64_t)r->len * (off + n) / zlen) * 100 / total), &shown);
        }
        free(z);
        if (e == ESP_LOADER_SUCCESS) e = esp_loader_flash_verify_known_md5(&loader, r->at, r->len, (const uint8_t *)hex);
        if (e != ESP_LOADER_SUCCESS) fail(j, "failed", "Writing at 0x%lx: %s", (unsigned long)r->at, loader_error(e));
        else ESP_LOGI(TAG, "wrote %u bytes at 0x%lx (%u compressed) and checked them", (unsigned)r->len, (unsigned long)r->at, (unsigned)zlen);
        before += r->len;
    }
    free(d);
    // Left in its boot loader, for watch to restart.
    if (!j->code) esp_loader_flash_deflate_finish(&loader, NULL);
}

typedef struct {
    job_t *job;
    size_t len;
    char text[];
} lines_t;

static void lines_js(JSContext *ctx, void *arg)
{
    lines_t *l = arg;
    JSValue v = JS_NewStringLen(ctx, l->text, l->len);
    JSValue r = JS_Call(ctx, l->job->cb, JS_UNDEFINED, 1, &v);
    if (JS_ToBool(ctx, r) > 0) s_stop = true;
    JS_FreeValue(ctx, r);
    JS_FreeValue(ctx, v);
    free(l);
}

static void send_lines(job_t *j, const char *text, size_t len)
{
    if (!len) return;
    lines_t *l = malloc(sizeof(*l) + len);
    if (!l) return;
    l->job = j;
    l->len = len;
    memcpy(l->text, text, len);
    while (!js_host_post(lines_js, l)) vTaskDelay(pdMS_TO_TICKS(50));
}

static void watch(job_t *j)
{
    if (session_open(j->paths[0]) != ESP_OK) return;
    j->watched = true;
    s_session.base.ops = &OPS;
    // A normal start: EN pulled low through RTS, GPIO0 left high.
    op_reset(&s_session.base);
    static char batch[2048];
    size_t blen = 0, line_start = 0;
    int64_t end = esp_timer_get_time() + (int64_t)j->ms * 1000, sent_at = esp_timer_get_time();
    uint8_t buf[256];
    while (!s_stop && !s_session.gone && esp_timer_get_time() < end) {
        size_t n = xStreamBufferReceive(s_session.rx, buf, sizeof(buf), pdMS_TO_TICKS(50));
        for (size_t i = 0; i < n; i++) {
            char c = (char)buf[i];
            if (c == '\r' || c == '\n') {
                if (blen > line_start) batch[blen++] = '\n';
                line_start = blen;
            } else if (c && blen < sizeof(batch) - 1) batch[blen++] = c;
            // A line too long for the batch: what's there so far is a line of its own.
            if (blen >= sizeof(batch) - 1) {
                send_lines(j, batch, blen);
                blen = line_start = 0;
            }
        }
        // Whole lines, every tenth of a second.
        if (line_start && esp_timer_get_time() - sent_at > 100000) {
            send_lines(j, batch, line_start);
            memmove(batch, batch + line_start, blen - line_start);
            blen -= line_start;
            line_start = 0;
            sent_at = esp_timer_get_time();
        }
    }
    if (!s_stop && blen) send_lines(j, batch, blen);
}

static void whois(job_t *j)
{
    static const char ASK[] = "\n?RHSCREEN\n";
    static char got[1024];
    for (int p = 0; p < j->path_count; p++) {
        if (session_open(j->paths[p]) != ESP_OK) continue;
        size_t len = 0;
        bool asked_again = false;
        int64_t start = esp_timer_get_time(), end = start + (int64_t)j->ms * 1000;
        cdc_acm_host_data_tx_blocking(s_session.dev, (const uint8_t *)ASK, sizeof(ASK) - 1, 500);
        while (!s_session.gone && esp_timer_get_time() < end) {
            if (len >= sizeof(got) - 1) {
                // Keep the end, where the answer would be.
                memmove(got, got + len / 2, len - len / 2);
                len -= len / 2;
            }
            len += xStreamBufferReceive(s_session.rx, got + len, sizeof(got) - 1 - len, pdMS_TO_TICKS(20));
            got[len] = 0;
            char *at = strstr(got, "RHSCREEN-ID ");
            char *nl = at ? strchr(at, '\n') : NULL;
            if (nl) {
                at += 12;
                while (nl > at && (nl[-1] == '\r' || nl[-1] == ' ')) nl--;
                size_t add = strlen(j->paths[p]) + 1 + (nl - at) + 1;
                char *more = realloc(j->found, j->found_len + add + 1);
                if (more) {
                    j->found = more;
                    j->found_len += sprintf(j->found + j->found_len, "%s\t%.*s\n", j->paths[p], (int)(nl - at), at);
                }
                break;
            }
            if (!asked_again && esp_timer_get_time() - start > (int64_t)j->ms * 500) {
                cdc_acm_host_data_tx_blocking(s_session.dev, (const uint8_t *)ASK, sizeof(ASK) - 1, 500);
                asked_again = true;
            }
        }
        session_close();
    }
}

static void free_regions(job_t *j)
{
    for (int i = 0; i < j->region_count; i++) free(j->regions[i].data);
    j->region_count = 0;
}

static void done_js(JSContext *ctx, void *arg)
{
    job_t *j = arg;
    bool rejected = j->code != NULL;
    JSValue r;
    if (rejected) {
        r = JS_NewError(ctx);
        JS_SetPropertyStr(ctx, r, "message", JS_NewString(ctx, j->error));
        JS_SetPropertyStr(ctx, r, "code", JS_NewString(ctx, j->code));
    } else if (j->kind == JOB_IDENTIFY) {
        r = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, r, "description", JS_NewString(ctx, j->description));
        JS_SetPropertyStr(ctx, r, "mac", JS_NewString(ctx, j->mac));
        JS_SetPropertyStr(ctx, r, "flashMb", j->flash_mb >= 0 ? JS_NewInt32(ctx, j->flash_mb) : JS_NULL);
    } else if (j->kind == JOB_WATCH) {
        r = JS_NewBool(ctx, j->watched);
    } else if (j->kind == JOB_WHOIS) {
        r = JS_NewStringLen(ctx, j->found ? j->found : "", j->found_len);
    } else {
        r = JS_UNDEFINED;
    }
    JS_FreeValue(ctx, JS_Call(ctx, j->funcs[rejected ? 1 : 0], JS_UNDEFINED, 1, &r));
    JS_FreeValue(ctx, r);
    JS_FreeValue(ctx, j->funcs[0]);
    JS_FreeValue(ctx, j->funcs[1]);
    JS_FreeValue(ctx, j->cb);
    free(j->found);
    free(j);
}

static void worker(void *arg)
{
    job_t *j;
    for (;;) {
        if (xQueueReceive(s_jobs, &j, portMAX_DELAY) != pdTRUE) continue;
        s_busy = true;
        s_stop = false;
        switch (j->kind) {
            case JOB_IDENTIFY: identify(j); break;
            case JOB_WRITE: write_regions(j); break;
            case JOB_WATCH: watch(j); break;
            case JOB_WHOIS: whois(j); break;
        }
        session_close();
        free_regions(j);
        s_busy = false;
        while (!js_host_post(done_js, j)) vTaskDelay(pdMS_TO_TICKS(100));
    }
}

/** For the console's `usb`: the port's state, as the controller has it, and the devices on it. */
void usb_serial_describe(void)
{
    // The high-speed controller's port register (HPRT): connected, line state, powered, speed.
    uint32_t hprt = *(volatile uint32_t *)(DR_REG_USB2_BASE + 0x440);
    static const char *const LINES[] = {"both low (nothing pulling them up)", "D+ high (a full-speed device)", "D- high (a low-speed device)", "both high"};
    static const char *const SPEEDS[] = {"high", "full", "low", "?"};
    printf("port: %s, %s, data lines %s", hprt & (1 << 12) ? "powered" : "not powered", hprt & 1 ? "a device is connected" : "nothing connected",
           LINES[(hprt >> 10) & 3]);
    if (hprt & 1) printf(", %s speed", SPEEDS[(hprt >> 17) & 3]);
    printf("\n");
    if (!s_ready) {
        printf("the USB host didn't start\n");
        return;
    }
    uint8_t addrs[MAX_PORTS];
    int n = 0;
    usb_host_device_addr_list_fill(MAX_PORTS, addrs, &n);
    for (int i = 0; i < n; i++) {
        usb_device_handle_t h;
        if (usb_host_device_open(s_client, addrs[i], &h) != ESP_OK) continue;
        const usb_device_desc_t *dd;
        if (usb_host_get_device_descriptor(h, &dd) == ESP_OK) {
            char name[64], path[12];
            name_of(h, dd->idVendor, dd->idProduct, name, sizeof(name));
            path_of(addrs[i], path, sizeof(path));
            bool serial = vcp(dd->idVendor, dd->idProduct) || has_cdc_data(h);
            printf("%s: %s (%04x:%04x)%s\n", path, name, dd->idVendor, dd->idProduct, serial ? ", a serial port" : "");
        }
        usb_host_device_close(s_client, h);
    }
    if (!n) printf("no devices\n");
}

esp_err_t usb_serial_start(void)
{
    s_session.rx = xStreamBufferCreateWithCaps(RX_SIZE, 1, PSRAM);
    s_session.tx = heap_caps_malloc(TX_SIZE, PSRAM);
    s_jobs = xQueueCreate(4, sizeof(job_t *));
    if (!s_session.rx || !s_session.tx || !s_jobs) return ESP_ERR_NO_MEM;
    esp_err_t e = cdc_acm_host_install(NULL);
    if (e != ESP_OK) return e;
    const usb_host_client_config_t client = {
        .is_synchronous = false,
        .max_num_event_msg = 5,
        .async = {.client_event_callback = client_event, .callback_arg = NULL},
    };
    e = usb_host_client_register(&client, &s_client);
    if (e != ESP_OK) return e;
    if (xTaskCreate(client_task, "usb-ports", 3072, NULL, 4, NULL) != pdPASS) return ESP_ERR_NO_MEM;
    if (xTaskCreate(worker, "usb-serial", 6144, NULL, 4, NULL) != pdPASS) return ESP_ERR_NO_MEM;
    s_ready = true;
    return ESP_OK;
}

// ---------------------------------------------------------------- JavaScript's side

static JSValue queue(JSContext *ctx, job_t *j)
{
    JSValue p = JS_NewPromiseCapability(ctx, j->funcs);
    if (JS_IsException(p)) {
        JS_FreeValue(ctx, j->cb);
        free_regions(j);
        free(j);
        return p;
    }
    if (!s_ready || xQueueSend(s_jobs, &j, 0) != pdTRUE) {
        free_regions(j);
        if (s_ready) fail(j, "busy", "The hub is busy with another board");
        else fail(j, "failed", "The hub's USB port didn't start");
        done_js(ctx, j);
    }
    return p;
}

static job_t *new_job(JSContext *ctx, kind_t kind, JSValueConst path)
{
    job_t *j = calloc(1, sizeof(*j));
    if (!j) return NULL;
    j->kind = kind;
    j->cb = JS_UNDEFINED;
    const char *s = JS_ToCString(ctx, path);
    if (s) {
        snprintf(j->paths[0], sizeof(j->paths[0]), "%s", s);
        JS_FreeCString(ctx, s);
    }
    j->path_count = 1;
    return j;
}

/** ports(): [{ path, name, vid, pid }] */
static JSValue js_ports(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    port_t ports[MAX_PORTS];
    int n = list_ports(ports, MAX_PORTS);
    JSValue arr = JS_NewArray(ctx);
    for (int i = 0; i < n; i++) {
        char path[12], id[5];
        path_of(ports[i].addr, path, sizeof(path));
        JSValue o = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, o, "path", JS_NewString(ctx, path));
        JS_SetPropertyStr(ctx, o, "name", JS_NewString(ctx, ports[i].name));
        snprintf(id, sizeof(id), "%04x", ports[i].vid);
        JS_SetPropertyStr(ctx, o, "vid", JS_NewString(ctx, id));
        snprintf(id, sizeof(id), "%04x", ports[i].pid);
        JS_SetPropertyStr(ctx, o, "pid", JS_NewString(ctx, id));
        JS_SetPropertyUint32(ctx, arr, i, o);
    }
    return arr;
}

static JSValue js_busy(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    return JS_NewBool(ctx, s_busy || (s_jobs && uxQueueMessagesWaiting(s_jobs)));
}

/** identify(path): { description, mac, flashMb } */
static JSValue js_identify(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    job_t *j = new_job(ctx, JOB_IDENTIFY, argv[0]);
    return j ? queue(ctx, j) : JS_ThrowOutOfMemory(ctx);
}

static uint8_t *bytes_of(JSContext *ctx, JSValueConst v, size_t *len)
{
    uint8_t *p = JS_GetUint8Array(ctx, len, v);
    if (p) return p;
    JS_FreeValue(ctx, JS_GetException(ctx));
    size_t off, elem, total;
    JSValue ab = JS_GetTypedArrayBuffer(ctx, v, &off, len, &elem);
    if (JS_IsException(ab)) return NULL;
    uint8_t *base = JS_GetArrayBuffer(ctx, &total, ab);
    JS_FreeValue(ctx, ab);
    return base ? base + off : NULL;
}

/** write(path, [{ at, data }], onProgress) */
static JSValue js_write(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    job_t *j = new_job(ctx, JOB_WRITE, argv[0]);
    if (!j) return JS_ThrowOutOfMemory(ctx);
    int64_t count = 0;
    JS_GetLength(ctx, argv[1], &count);
    for (int64_t i = 0; i < count && i < MAX_REGIONS; i++) {
        JSValue r = JS_GetPropertyUint32(ctx, argv[1], (uint32_t)i);
        JSValue at = JS_GetPropertyStr(ctx, r, "at"), data = JS_GetPropertyStr(ctx, r, "data");
        uint32_t offset = 0;
        size_t len = 0;
        JS_ToUint32(ctx, &offset, at);
        const uint8_t *p = bytes_of(ctx, data, &len);
        // Padded to 4 bytes, as esptool writes it.
        size_t padded = (len + 3) & ~(size_t)3;
        uint8_t *copy = p && len ? heap_caps_malloc(padded, PSRAM) : NULL;
        if (copy) {
            memcpy(copy, p, len);
            memset(copy + len, 0xff, padded - len);
            j->regions[j->region_count++] = (region_t){offset, copy, padded};
        }
        JS_FreeValue(ctx, at);
        JS_FreeValue(ctx, data);
        JS_FreeValue(ctx, r);
        if (!copy) {
            free_regions(j);
            free(j);
            return JS_ThrowTypeError(ctx, "write(path, [{ at, data }], onProgress): a region without bytes, or no memory for it");
        }
    }
    j->cb = JS_DupValue(ctx, argv[2]);
    return queue(ctx, j);
}

/** watch(path, ms, onLines): true once it could read the port */
static JSValue js_watch(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    job_t *j = new_job(ctx, JOB_WATCH, argv[0]);
    if (!j) return JS_ThrowOutOfMemory(ctx);
    JS_ToInt32(ctx, &j->ms, argv[1]);
    j->cb = JS_DupValue(ctx, argv[2]);
    return queue(ctx, j);
}

/** whois(paths, ms): "<path>\t<json>\n" for each board that answers */
static JSValue js_whois(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    job_t *j = calloc(1, sizeof(*j));
    if (!j) return JS_ThrowOutOfMemory(ctx);
    j->kind = JOB_WHOIS;
    j->cb = JS_UNDEFINED;
    int64_t count = 0;
    JS_GetLength(ctx, argv[0], &count);
    for (int64_t i = 0; i < count && j->path_count < MAX_PORTS; i++) {
        JSValue v = JS_GetPropertyUint32(ctx, argv[0], (uint32_t)i);
        const char *s = JS_ToCString(ctx, v);
        if (s) {
            snprintf(j->paths[j->path_count++], sizeof(j->paths[0]), "%s", s);
            JS_FreeCString(ctx, s);
        }
        JS_FreeValue(ctx, v);
    }
    JS_ToInt32(ctx, &j->ms, argv[1]);
    return queue(ctx, j);
}

static const JSCFunctionListEntry FUNCS[] = {
    JS_CFUNC_DEF("ports", 0, js_ports),
    JS_CFUNC_DEF("busy", 0, js_busy),
    JS_CFUNC_DEF("identify", 1, js_identify),
    JS_CFUNC_DEF("write", 3, js_write),
    JS_CFUNC_DEF("watch", 3, js_watch),
    JS_CFUNC_DEF("whois", 2, js_whois),
};

void js_usb_serial_install(JSContext *ctx)
{
    JSValue global = JS_GetGlobalObject(ctx);
    JSValue o = JS_NewObject(ctx);
    JS_SetPropertyFunctionList(ctx, o, FUNCS, sizeof(FUNCS) / sizeof(FUNCS[0]));
    JS_SetPropertyStr(ctx, global, "__usbSerial", o);
    JS_FreeValue(ctx, global);
}

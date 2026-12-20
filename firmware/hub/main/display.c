// The board's own screen and touch: see display.h.
#include <stdlib.h>
#include <string.h>
#include "display.h"
#include "driver/gpio.h"
#include "driver/i2c_master.h"
#include "driver/ledc.h"
#include "driver/ppa.h"
#include "esp_check.h"
#include "esp_cache.h"
#include "esp_heap_caps.h"
#include "esp_lcd_mipi_dsi.h"
#include "esp_lcd_panel_io.h"
#include "esp_lcd_panel_ops.h"
#include "esp_system.h"
#include "esp_lcd_touch_gt911.h"
#include "esp_ldo_regulator.h"
#include "esp_log.h"
#include "esp_lvgl_port.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "mbedtls/base64.h"
#include "nvs.h"
#include "ui.h"

static const char *TAG = "display";

// Guition JC4880P443C: ST7701S over MIPI-DSI (2 lanes), 480x800, GT911 touch on I2C. The pins and the panel's set-up
// are from roguecode/RogueBrewTapHandles (firmware/components/board), which runs on the same board.
#define LCD_H_RES 480
#define LCD_V_RES 800
#define LCD_RST GPIO_NUM_5
#define LCD_BL GPIO_NUM_23
#define DSI_LDO_CHAN 3
#define DSI_LDO_MV 2500
#define TOUCH_SDA GPIO_NUM_7
#define TOUCH_SCL GPIO_NUM_8
#define TOUCH_RST GPIO_NUM_3

// Dims when nobody has touched it for this long (it's always on: a brewery screen).
#define DIM_AFTER_US (5LL * 60 * 1000 * 1000)
#define DIM_PERCENT 8

static bool s_up;
static esp_lcd_panel_handle_t s_panel;
static esp_lcd_touch_handle_t s_tp;
static lv_display_t *s_disp;
static int s_brightness = 80;
static volatile int64_t s_touched_us;
static bool s_dimmed;

static SemaphoreHandle_t s_lock;
static char *s_pending;

// ---------------------------------------------------------------- backlight

// The backlight's booster draws a few hundred mA more at full brightness than dimmed. It fades between the two rather
// than jumping, which could dip the board's supply.
#define WAKE_FADE_MS 300
#define DIM_FADE_MS 1000

static bool s_fades;

static void backlight(int percent, int ms)
{
    uint32_t duty = percent * 1023 / 100;
    if (!s_fades) {
        ledc_set_duty(LEDC_LOW_SPEED_MODE, LEDC_CHANNEL_0, duty);
        ledc_update_duty(LEDC_LOW_SPEED_MODE, LEDC_CHANNEL_0);
        return;
    }
    // A fade on the way would hold up the next one: it stops where it's got to.
    ledc_fade_stop(LEDC_LOW_SPEED_MODE, LEDC_CHANNEL_0);
    if (ms > 0) ledc_set_fade_time_and_start(LEDC_LOW_SPEED_MODE, LEDC_CHANNEL_0, duty, ms, LEDC_FADE_NO_WAIT);
    else ledc_set_duty_and_update(LEDC_LOW_SPEED_MODE, LEDC_CHANNEL_0, duty, 0);
}

void display_set_brightness(int percent)
{
    s_brightness = percent < 5 ? 5 : percent > 100 ? 100 : percent;
    if (!s_dimmed) backlight(s_brightness, 0);
}

void display_save_brightness(void)
{
    nvs_handle_t h;
    if (nvs_open("display", NVS_READWRITE, &h) != ESP_OK) return;
    if (nvs_set_u8(h, "bright", (uint8_t)s_brightness) == ESP_OK) nvs_commit(h);
    nvs_close(h);
}

static void load_brightness(void)
{
    nvs_handle_t h;
    uint8_t v;
    if (nvs_open("display", NVS_READONLY, &h) != ESP_OK) return;
    if (nvs_get_u8(h, "bright", &v) == ESP_OK && v >= 5 && v <= 100) s_brightness = v;
    nvs_close(h);
}

int display_brightness(void) { return s_brightness; }

static esp_err_t backlight_init(void)
{
    ledc_timer_config_t t = {
        .speed_mode = LEDC_LOW_SPEED_MODE,
        .duty_resolution = LEDC_TIMER_10_BIT,
        .timer_num = LEDC_TIMER_0,
        .freq_hz = 5000,
        .clk_cfg = LEDC_AUTO_CLK,
    };
    ESP_RETURN_ON_ERROR(ledc_timer_config(&t), TAG, "ledc timer");
    ledc_channel_config_t c = {
        .gpio_num = LCD_BL,
        .speed_mode = LEDC_LOW_SPEED_MODE,
        .channel = LEDC_CHANNEL_0,
        .timer_sel = LEDC_TIMER_0,
        .duty = 0,
    };
    ESP_RETURN_ON_ERROR(ledc_channel_config(&c), TAG, "ledc channel");
    s_fades = ledc_fade_func_install(0) == ESP_OK;
    if (!s_fades) ESP_LOGW(TAG, "the backlight can't fade: it jumps");
    return ESP_OK;
}

// ---------------------------------------------------------------- the panel

// The ST7701S's vendor set-up for this panel, from ultramcu/guition-jc4880p4-bsp (MIT), src/board_p4_st7701_init.h.
typedef struct {
    uint8_t cmd;
    const uint8_t *data;
    uint8_t len;
    uint16_t delay_ms;
} lcd_cmd_t;

#define D(...) (const uint8_t[]){__VA_ARGS__}, sizeof((const uint8_t[]){__VA_ARGS__})

static const lcd_cmd_t ST7701_INIT[] = {
    {0xFF, D(0x77, 0x01, 0x00, 0x00, 0x13), 0},
    {0xEF, D(0x08), 0},
    {0xFF, D(0x77, 0x01, 0x00, 0x00, 0x10), 0},
    {0xC0, D(0x63, 0x00), 0},
    {0xC1, D(0x0D, 0x02), 0},
    {0xC2, D(0x10, 0x08), 0},
    {0xCC, D(0x10), 0},
    {0xB0, D(0x80, 0x09, 0x53, 0x0C, 0xD0, 0x07, 0x0C, 0x09, 0x09, 0x28, 0x06, 0xD4, 0x13, 0x69, 0x2B, 0x71), 0},
    {0xB1, D(0x80, 0x94, 0x5A, 0x10, 0xD3, 0x06, 0x0A, 0x08, 0x08, 0x25, 0x03, 0xD3, 0x12, 0x66, 0x6A, 0x0D), 0},
    {0xFF, D(0x77, 0x01, 0x00, 0x00, 0x11), 0},
    {0xB0, D(0x5D), 0},
    {0xB1, D(0x58), 0},
    {0xB2, D(0x87), 0},
    {0xB3, D(0x80), 0},
    {0xB5, D(0x4E), 0},
    {0xB7, D(0x85), 0},
    {0xB8, D(0x21), 0},
    {0xB9, D(0x10, 0x1F), 0},
    {0xBB, D(0x03), 0},
    {0xBC, D(0x00), 0},
    {0xC1, D(0x78), 0},
    {0xC2, D(0x78), 0},
    {0xD0, D(0x88), 0},
    {0xE0, D(0x00, 0x3A, 0x02), 0},
    {0xE1, D(0x04, 0xA0, 0x00, 0xA0, 0x05, 0xA0, 0x00, 0xA0, 0x00, 0x40, 0x40), 0},
    {0xE2, D(0x30, 0x00, 0x40, 0x40, 0x32, 0xA0, 0x00, 0xA0, 0x00, 0xA0, 0x00, 0xA0, 0x00), 0},
    {0xE3, D(0x00, 0x00, 0x33, 0x33), 0},
    {0xE4, D(0x44, 0x44), 0},
    {0xE5, D(0x09, 0x2E, 0xA0, 0xA0, 0x0B, 0x30, 0xA0, 0xA0, 0x05, 0x2A, 0xA0, 0xA0, 0x07, 0x2C, 0xA0, 0xA0), 0},
    {0xE6, D(0x00, 0x00, 0x33, 0x33), 0},
    {0xE7, D(0x44, 0x44), 0},
    {0xE8, D(0x08, 0x2D, 0xA0, 0xA0, 0x0A, 0x2F, 0xA0, 0xA0, 0x04, 0x29, 0xA0, 0xA0, 0x06, 0x2B, 0xA0, 0xA0), 0},
    {0xEB, D(0x00, 0x00, 0x4E, 0x4E, 0x00, 0x00, 0x00), 0},
    {0xEC, D(0x08, 0x01), 0},
    {0xED, D(0xB0, 0x2B, 0x98, 0xA4, 0x56, 0x7F, 0xFF, 0xFF, 0xFF, 0xFF, 0xF7, 0x65, 0x4A, 0x89, 0xB2, 0x0B), 0},
    {0xEF, D(0x08, 0x08, 0x08, 0x45, 0x3F, 0x54), 0},
    {0xFF, D(0x77, 0x01, 0x00, 0x00, 0x00), 0},
    {0x11, NULL, 0, 120},  // sleep out
    {0x29, NULL, 0, 20},   // display on
};

static esp_err_t panel_init(esp_lcd_panel_io_handle_t *dbi_out)
{
    esp_ldo_channel_handle_t ldo;
    esp_ldo_channel_config_t ldo_cfg = {.chan_id = DSI_LDO_CHAN, .voltage_mv = DSI_LDO_MV};
    ESP_RETURN_ON_ERROR(esp_ldo_acquire_channel(&ldo_cfg, &ldo), TAG, "DSI PHY LDO");

    esp_lcd_dsi_bus_handle_t dsi;
    esp_lcd_dsi_bus_config_t bus_cfg = {
        .bus_id = 0,
        .num_data_lanes = 2,
#if CONFIG_ESP32P4_SELECTS_REV_LESS_V3
        .phy_clk_src = MIPI_DSI_PHY_PLLREF_CLK_SRC_DEFAULT_LEGACY,  // v1.x chips can't take the PLL reference from XTAL
#else
        .phy_clk_src = MIPI_DSI_PHY_PLLREF_CLK_SRC_DEFAULT,
#endif
        .lane_bit_rate_mbps = 500,
    };
    ESP_RETURN_ON_ERROR(esp_lcd_new_dsi_bus(&bus_cfg, &dsi), TAG, "DSI bus");

    esp_lcd_panel_io_handle_t dbi;
    esp_lcd_dbi_io_config_t dbi_cfg = {.virtual_channel = 0, .lcd_cmd_bits = 8, .lcd_param_bits = 8};
    ESP_RETURN_ON_ERROR(esp_lcd_new_panel_io_dbi(dsi, &dbi_cfg, &dbi), TAG, "DBI io");

    esp_lcd_dpi_panel_config_t dpi_cfg = {
        .virtual_channel = 0,
        .dpi_clk_src = MIPI_DSI_DPI_CLK_SRC_DEFAULT,
        .dpi_clock_freq_mhz = 34,
        .in_color_format = LCD_COLOR_FMT_RGB565,
        .out_color_format = LCD_COLOR_FMT_RGB565,
        // Two: LVGL draws into one while the panel shows the other, swapped at the panel's refresh (no tearing).
        .num_fbs = 2,
        .video_timing = {
            .h_size = LCD_H_RES,
            .v_size = LCD_V_RES,
            .hsync_pulse_width = 12,
            .hsync_back_porch = 42,
            .hsync_front_porch = 42,
            .vsync_pulse_width = 2,
            .vsync_back_porch = 8,
            .vsync_front_porch = 166,
        },
        .flags.use_dma2d = true,
    };
    ESP_RETURN_ON_ERROR(esp_lcd_new_panel_dpi(dsi, &dpi_cfg, &s_panel), TAG, "DPI panel");

    gpio_config_t io = {.pin_bit_mask = 1ULL << LCD_RST, .mode = GPIO_MODE_OUTPUT};
    gpio_config(&io);
    gpio_set_level(LCD_RST, 0);
    vTaskDelay(pdMS_TO_TICKS(20));
    gpio_set_level(LCD_RST, 1);
    vTaskDelay(pdMS_TO_TICKS(120));
    for (size_t i = 0; i < sizeof(ST7701_INIT) / sizeof(ST7701_INIT[0]); i++) {
        const lcd_cmd_t *c = &ST7701_INIT[i];
        ESP_RETURN_ON_ERROR(esp_lcd_panel_io_tx_param(dbi, c->cmd, c->data, c->len), TAG, "ST7701 0x%02X", c->cmd);
        if (c->delay_ms) vTaskDelay(pdMS_TO_TICKS(c->delay_ms));
    }
    ESP_RETURN_ON_ERROR(esp_lcd_panel_init(s_panel), TAG, "DPI start");
    *dbi_out = dbi;
    return ESP_OK;
}

// ---------------------------------------------------------------- touch

static struct {
    int x1, y1, x2, y2;
    int64_t until, span;
} s_press;

static void wake(void)
{
    s_touched_us = esp_timer_get_time();
    if (s_dimmed) {
        s_dimmed = false;
        backlight(s_brightness, WAKE_FADE_MS);
    }
}

// LVGL's touch read, on its task. A failed read counts as not touched. A touch that wakes a dimmed screen only wakes
// it (it isn't passed on as a tap).
static void touch_read(lv_indev_t *indev, lv_indev_data_t *data)
{
    static int32_t last_x, last_y;
    static bool swallow;
    esp_lcd_touch_point_data_t p[1] = {0};
    uint8_t n = 0;
    data->point.x = last_x;
    data->point.y = last_y;
    data->state = LV_INDEV_STATE_RELEASED;
    int64_t now = esp_timer_get_time();
    if (now < s_press.until) {
        float f = 1.0f - (float)(s_press.until - now) / (float)s_press.span;
        wake();
        last_x = data->point.x = s_press.x1 + (int)((s_press.x2 - s_press.x1) * f);
        last_y = data->point.y = s_press.y1 + (int)((s_press.y2 - s_press.y1) * f);
        data->state = LV_INDEV_STATE_PRESSED;
        return;
    }
    if (esp_lcd_touch_read_data(s_tp) != ESP_OK || esp_lcd_touch_get_data(s_tp, p, &n, 1) != ESP_OK || !n) {
        swallow = false;
        return;
    }
    if (s_dimmed) swallow = true;
    wake();
    if (swallow) return;
    last_x = data->point.x = p[0].x;
    last_y = data->point.y = p[0].y;
    data->state = LV_INDEV_STATE_PRESSED;
}

static esp_err_t touch_init(void)
{
    i2c_master_bus_handle_t bus;
    i2c_master_bus_config_t cfg = {
        .i2c_port = I2C_NUM_0,
        .sda_io_num = TOUCH_SDA,
        .scl_io_num = TOUCH_SCL,
        .clk_source = I2C_CLK_SRC_DEFAULT,
        .glitch_ignore_cnt = 7,
        .flags.enable_internal_pullup = true,
    };
    ESP_RETURN_ON_ERROR(i2c_new_master_bus(&cfg, &bus), TAG, "I2C");
    gpio_config_t io = {.pin_bit_mask = 1ULL << TOUCH_RST, .mode = GPIO_MODE_OUTPUT};
    gpio_config(&io);
    gpio_set_level(TOUCH_RST, 0);
    vTaskDelay(pdMS_TO_TICKS(10));
    gpio_set_level(TOUCH_RST, 1);
    vTaskDelay(pdMS_TO_TICKS(80));
    // INT isn't driven, so the GT911 comes up at either address.
    uint8_t addr = ESP_LCD_TOUCH_IO_I2C_GT911_ADDRESS;
    if (i2c_master_probe(bus, addr, 50) != ESP_OK) {
        addr = ESP_LCD_TOUCH_IO_I2C_GT911_ADDRESS_BACKUP;
        if (i2c_master_probe(bus, addr, 50) != ESP_OK) return ESP_ERR_NOT_FOUND;
    }
    esp_lcd_panel_io_handle_t tp_io;
    esp_lcd_panel_io_i2c_config_t io_cfg = ESP_LCD_TOUCH_IO_I2C_GT911_CONFIG();
    io_cfg.dev_addr = addr;
    io_cfg.scl_speed_hz = 400000;
    ESP_RETURN_ON_ERROR(esp_lcd_new_panel_io_i2c(bus, &io_cfg, &tp_io), TAG, "touch io");
    esp_lcd_touch_config_t tp_cfg = {
        .x_max = LCD_H_RES,
        .y_max = LCD_V_RES,
        .rst_gpio_num = GPIO_NUM_NC,
        .int_gpio_num = GPIO_NUM_NC,
    };
    ESP_RETURN_ON_ERROR(esp_lcd_touch_new_i2c_gt911(tp_io, &tp_cfg, &s_tp), TAG, "GT911");
    lvgl_port_touch_cfg_t tcfg = {.disp = s_disp, .handle = s_tp};
    lv_indev_t *indev = lvgl_port_add_touch(&tcfg);
    if (!indev) return ESP_FAIL;
    lv_indev_set_read_cb(indev, touch_read);
    // The GT911 has a new reading every 10 ms or so: reading it every 1 ms only took the task's time over I2C.
    lv_timer_set_period(lv_indev_get_read_timer(indev), 10);
    return ESP_OK;
}

// ---------------------------------------------------------------- start

// How long frames take, for the console's `fps`: logged each second something was drawn. A frame is LVGL's refresh:
// drawing what changed, the composer (moving pictures), and waiting for the panel to take it.
static struct {
    bool log;
    int64_t cycle0_us, render0_us, window_us, cycle_us, render_us, compose_us, worst_us;
    int frames;
} s_fps;

static void on_render(lv_event_t *e)
{
    int64_t now = esp_timer_get_time();
    lv_event_code_t code = lv_event_get_code(e);
    if (code == LV_EVENT_REFR_START) s_fps.cycle0_us = now;
    else if (code == LV_EVENT_RENDER_START) s_fps.render0_us = now;
    else if (code == LV_EVENT_RENDER_READY && s_fps.render0_us) s_fps.render_us += now - s_fps.render0_us;
    if (code != LV_EVENT_REFR_READY || !s_fps.log || !s_fps.render0_us) return;
    // A refresh that drew nothing isn't a frame.
    s_fps.render0_us = 0;
    int64_t took = now - s_fps.cycle0_us;
    s_fps.frames++;
    s_fps.cycle_us += took;
    if (took > s_fps.worst_us) s_fps.worst_us = took;
    if (!s_fps.window_us) s_fps.window_us = now;
    if (now - s_fps.window_us >= 1000000) {
        int n = s_fps.frames;
        ESP_LOGI(TAG, "%d frames in %lld ms: each %lld ms on average (drawing %lld, composing %lld), %lld at most", n,
                 (now - s_fps.window_us) / 1000, s_fps.cycle_us / n / 1000, s_fps.render_us / n / 1000, s_fps.compose_us / n / 1000,
                 s_fps.worst_us / 1000);
        s_fps.window_us = now;
        s_fps.frames = 0;
        s_fps.cycle_us = s_fps.render_us = s_fps.compose_us = s_fps.worst_us = 0;
    }
}

void display_fps_log(bool on)
{
    s_fps.log = on;
    s_fps.window_us = s_fps.frames = 0;
    s_fps.cycle_us = s_fps.render_us = s_fps.compose_us = s_fps.worst_us = 0;
}

int64_t display_touched_us(void) { return s_touched_us; }

// ---------------------------------------------------------------- pictures straight into the frame (the PPA)

static ppa_client_handle_t s_ppa_copy, s_ppa_blend;
static display_composer_t s_composer;
static void *s_composer_arg;
static uint8_t *s_shown;  // the frame buffer last sent to the panel

bool display_composing(void) { return s_composer != NULL; }

void display_set_composer(display_composer_t cb, void *arg)
{
    s_composer_arg = arg;
    s_composer = cb;
}

void display_end_composer(display_composer_t cb)
{
    if (s_composer == cb) s_composer = NULL;
}

static void on_flush(lv_event_t *e)
{
    // The last part of a frame, about to be shown: the composer draws over it.
    if (!lv_display_flush_is_last(s_disp)) return;
    lv_draw_buf_t *buf = lv_display_get_buf_active(s_disp);
    if (!buf) return;
    s_shown = buf->data;
    if (!s_composer) return;
    int64_t t0 = esp_timer_get_time();
    s_composer((uint16_t *)buf->data, s_composer_arg);
    s_fps.compose_us += esp_timer_get_time() - t0;
}

bool display_grab(void *picture)
{
    lv_draw_buf_t *pic = picture;
    if (!s_shown || !pic || pic->header.w != LCD_H_RES || pic->header.h != LCD_V_RES) return false;
    // LVGL's drawing may still be in the cache, and the PPA's (moving pictures) only in PSRAM.
    if (esp_cache_msync(s_shown, LCD_H_RES * LCD_V_RES * 2, ESP_CACHE_MSYNC_FLAG_DIR_C2M | ESP_CACHE_MSYNC_FLAG_INVALIDATE) != ESP_OK) return false;
    for (int y = 0; y < LCD_V_RES; y++) memcpy(pic->data + y * pic->header.stride, s_shown + y * LCD_H_RES * 2, LCD_H_RES * 2);
    return true;
}

/** Clips a block to the frame and to its picture; false when nothing's left. */
static bool clip(const lv_draw_buf_t *pic, int *sx, int *sy, int *w, int *h, int *dx, int *dy)
{
    if (*dx < 0) {
        *sx -= *dx;
        *w += *dx;
        *dx = 0;
    }
    if (*dy < 0) {
        *sy -= *dy;
        *h += *dy;
        *dy = 0;
    }
    if (*sx < 0) {
        *dx -= *sx;
        *w += *sx;
        *sx = 0;
    }
    if (*sy < 0) {
        *dy -= *sy;
        *h += *sy;
        *sy = 0;
    }
    if (*dx + *w > LCD_H_RES) *w = LCD_H_RES - *dx;
    if (*dy + *h > LCD_V_RES) *h = LCD_V_RES - *dy;
    if (*sx + *w > (int)pic->header.w) *w = pic->header.w - *sx;
    if (*sy + *h > (int)pic->header.h) *h = pic->header.h - *sy;
    return *w > 0 && *h > 0;
}

bool display_copy(uint16_t *frame, const void *picture, int sx, int sy, int w, int h, int dx, int dy)
{
    const lv_draw_buf_t *pic = picture;
    if (!s_ppa_copy || !pic || !clip(pic, &sx, &sy, &w, &h, &dx, &dy)) return false;
    ppa_srm_oper_config_t c = {
        .in = {.buffer = pic->data, .pic_w = pic->header.stride / 2, .pic_h = pic->header.h, .block_w = w, .block_h = h,
               .block_offset_x = sx, .block_offset_y = sy, .srm_cm = PPA_SRM_COLOR_MODE_RGB565},
        .out = {.buffer = frame, .buffer_size = LCD_H_RES * LCD_V_RES * 2, .pic_w = LCD_H_RES, .pic_h = LCD_V_RES,
                .block_offset_x = dx, .block_offset_y = dy, .srm_cm = PPA_SRM_COLOR_MODE_RGB565},
        .rotation_angle = PPA_SRM_ROTATION_ANGLE_0,
        .scale_x = 1,
        .scale_y = 1,
        .mode = PPA_TRANS_MODE_BLOCKING,
    };
    return ppa_do_scale_rotate_mirror(s_ppa_copy, &c) == ESP_OK;
}

bool display_blend(uint16_t *frame, const void *under, const void *picture, int sx, int sy, int w, int h, int dx, int dy, uint8_t alpha)
{
    const lv_draw_buf_t *pic = picture, *bg = under;
    if (!s_ppa_blend || !pic || !bg || !clip(pic, &sx, &sy, &w, &h, &dx, &dy)) return false;
    if (alpha == 255) return display_copy(frame, picture, sx, sy, w, h, dx, dy);
    ppa_blend_oper_config_t c = {
        .in_bg = {.buffer = bg->data, .pic_w = bg->header.stride / 2, .pic_h = bg->header.h, .block_w = w, .block_h = h,
                  .block_offset_x = dx, .block_offset_y = dy, .blend_cm = PPA_BLEND_COLOR_MODE_RGB565},
        .in_fg = {.buffer = pic->data, .pic_w = pic->header.stride / 2, .pic_h = pic->header.h, .block_w = w, .block_h = h,
                  .block_offset_x = sx, .block_offset_y = sy, .blend_cm = PPA_BLEND_COLOR_MODE_RGB565},
        .out = {.buffer = frame, .buffer_size = LCD_H_RES * LCD_V_RES * 2, .pic_w = LCD_H_RES, .pic_h = LCD_V_RES,
                .block_offset_x = dx, .block_offset_y = dy, .blend_cm = PPA_BLEND_COLOR_MODE_RGB565},
        .bg_alpha_update_mode = PPA_ALPHA_FIX_VALUE,
        .bg_alpha_fix_val = 255,
        .fg_alpha_update_mode = PPA_ALPHA_FIX_VALUE,
        .fg_alpha_fix_val = alpha,
        .mode = PPA_TRANS_MODE_BLOCKING,
    };
    return ppa_do_blend(s_ppa_blend, &c) == ESP_OK;
}

static void ppa_start(void)
{
    ppa_client_config_t copy = {.oper_type = PPA_OPERATION_SRM}, blend = {.oper_type = PPA_OPERATION_BLEND};
    if (ppa_register_client(&copy, &s_ppa_copy) != ESP_OK || ppa_register_client(&blend, &s_ppa_blend) != ESP_OK)
        ESP_LOGW(TAG, "no PPA: the UI's pictures move as LVGL draws them");
}

/** On LVGL's task: dims after a while, and hands the UI what JavaScript sent. */
static void tick(lv_timer_t *t)
{
    if (!s_dimmed && esp_timer_get_time() - s_touched_us > DIM_AFTER_US) {
        s_dimmed = true;
        backlight(s_brightness < DIM_PERCENT ? s_brightness : DIM_PERCENT, DIM_FADE_MS);
    }
    char *json = NULL;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    json = s_pending;
    s_pending = NULL;
    xSemaphoreGive(s_lock);
    if (json) {
        ui_update(json);
        free(json);
    }
}

/**
 * Before a restart (an update, a restore): the screen goes dark, and the panel's DMA stops reading PSRAM rather than
 * running on through the reset. LVGL is kept locked from here, so it draws no more.
 */
static void stop_panel(void)
{
    if (!s_panel || !lvgl_port_lock(200)) return;
    backlight(0, 0);
    esp_lcd_panel_del(s_panel);
    s_panel = NULL;
}

esp_err_t display_start(void)
{
    s_lock = xSemaphoreCreateMutex();
    load_brightness();
    ESP_RETURN_ON_ERROR(backlight_init(), TAG, "backlight");
    esp_lcd_panel_io_handle_t dbi;
    ESP_RETURN_ON_ERROR(panel_init(&dbi), TAG, "panel");
    esp_register_shutdown_handler(stop_panel);

    lvgl_port_cfg_t port_cfg = ESP_LVGL_PORT_INIT_CONFIG();
    port_cfg.task_priority = 2;
    port_cfg.task_stack = 12 * 1024;
    port_cfg.task_affinity = 0;
    port_cfg.timer_period_ms = 2;
    ESP_RETURN_ON_ERROR(lvgl_port_init(&port_cfg), TAG, "LVGL");
    // LVGL draws straight into the panel's frame buffers, only what changed (direct mode).
    lvgl_port_display_cfg_t disp_cfg = {
        .io_handle = dbi,
        .panel_handle = s_panel,
        .buffer_size = LCD_H_RES * LCD_V_RES,
        .double_buffer = true,
        .hres = LCD_H_RES,
        .vres = LCD_V_RES,
        .color_format = LV_COLOR_FORMAT_RGB565,
        .flags = {.direct_mode = true},
    };
    lvgl_port_display_dsi_cfg_t dsi_cfg = {.flags.avoid_tearing = true};
    // The port asks the DPI panel for mirroring, which it hasn't got: harmless.
    esp_log_level_set("lcd_panel", ESP_LOG_NONE);
    s_disp = lvgl_port_add_disp_dsi(&disp_cfg, &dsi_cfg);
    esp_log_level_set("lcd_panel", ESP_LOG_INFO);
    ESP_RETURN_ON_FALSE(s_disp, ESP_FAIL, TAG, "LVGL display");
    lv_display_add_event_cb(s_disp, on_render, LV_EVENT_REFR_START, NULL);
    lv_display_add_event_cb(s_disp, on_render, LV_EVENT_RENDER_START, NULL);
    lv_display_add_event_cb(s_disp, on_render, LV_EVENT_RENDER_READY, NULL);
    lv_display_add_event_cb(s_disp, on_render, LV_EVENT_REFR_READY, NULL);
    lv_display_add_event_cb(s_disp, on_flush, LV_EVENT_FLUSH_START, NULL);
    ppa_start();
    if (touch_init() != ESP_OK) ESP_LOGW(TAG, "no touch: the screen only shows");

    lvgl_port_lock(0);
    ui_start();
    lv_timer_create(tick, 500, NULL);
    lvgl_port_unlock();
    s_touched_us = esp_timer_get_time();
    backlight(s_brightness, WAKE_FADE_MS);
    s_up = true;
    ESP_LOGI(TAG, "screen on: 480x800");
    return ESP_OK;
}

bool display_available(void) { return s_up; }

void display_update(const char *json)
{
    if (!s_up) return;
    char *copy = strdup(json);
    if (!copy) return;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    free(s_pending);
    s_pending = copy;
    xSemaphoreGive(s_lock);
}

void display_wake(void) { wake(); }

void display_press(int x1, int y1, int x2, int y2, int ms)
{
    s_press.x1 = x1;
    s_press.y1 = y1;
    s_press.x2 = x2;
    s_press.y2 = y2;
    s_press.span = (int64_t)(ms > 0 ? ms : 1) * 1000;
    s_press.until = esp_timer_get_time() + s_press.span;
}

void display_shot(void)
{
    if (!s_up) {
        printf("no screen\n");
        return;
    }
    void *fb = NULL, *fb2 = NULL;
    if (esp_lcd_dpi_panel_get_frame_buffer(s_panel, 2, &fb, &fb2) != ESP_OK || !fb || !fb2) {
        printf("no frame buffer\n");
        return;
    }
    size_t px = LCD_H_RES * LCD_V_RES;
    // Runs of one colour: (count, colour) as two little-endian u16s. The UI is mostly flat, so this is small.
    uint16_t *runs = heap_caps_malloc(px * 4, MALLOC_CAP_SPIRAM);
    if (!runs) {
        printf("no memory\n");
        return;
    }
    size_t n = 0;
    lvgl_port_lock(0);
    // The one on the panel: LVGL draws the next frame into the other.
    lv_draw_buf_t *drawing = lv_display_get_buf_active(s_disp);
    if (drawing && drawing->data == fb) fb = fb2;
    esp_cache_msync(fb, px * 2, ESP_CACHE_MSYNC_FLAG_DIR_M2C | ESP_CACHE_MSYNC_FLAG_UNALIGNED);
    const uint16_t *p = fb;
    for (size_t i = 0; i < px;) {
        uint16_t c = p[i];
        size_t j = i + 1;
        while (j < px && p[j] == c && j - i < 65535) j++;
        runs[n++] = (uint16_t)(j - i);
        runs[n++] = c;
        i = j;
    }
    lvgl_port_unlock();
    printf("SHOT %d %d %u\n", LCD_H_RES, LCD_V_RES, (unsigned)(n * 2));
    const uint8_t *b = (const uint8_t *)runs;
    unsigned char line[4 * 256 / 3 + 8];
    for (size_t off = 0; off < n * 2; off += 192) {
        size_t len = n * 2 - off < 192 ? n * 2 - off : 192, olen = 0;
        mbedtls_base64_encode(line, sizeof(line), &olen, b + off, len);
        line[olen] = 0;
        printf("%s\n", line);
    }
    printf("SHOT END\n");
    fflush(stdout);
    free(runs);
}

// ---------------------------------------------------------------- JavaScript's side

static JSValue js_available(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    return JS_NewBool(ctx, s_up);
}

static JSValue js_update(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    const char *json = argc > 0 ? JS_ToCString(ctx, argv[0]) : NULL;
    if (!json) return JS_ThrowTypeError(ctx, "update(json)");
    display_update(json);
    JS_FreeCString(ctx, json);
    return JS_UNDEFINED;
}

static JSValue js_prefs(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    char json[160];
    ui_prefs_json(json, sizeof(json));
    return JS_ParseJSON(ctx, json, strlen(json), "<prefs>");
}

static const JSCFunctionListEntry FUNCS[] = {
    JS_CFUNC_DEF("available", 0, js_available),
    JS_CFUNC_DEF("update", 1, js_update),
    JS_CFUNC_DEF("prefs", 0, js_prefs),
};

void js_display_install(JSContext *ctx)
{
    JSValue global = JS_GetGlobalObject(ctx);
    JSValue o = JS_NewObject(ctx);
    JS_SetPropertyFunctionList(ctx, o, FUNCS, sizeof(FUNCS) / sizeof(FUNCS[0]));
    JS_SetPropertyStr(ctx, global, "__display", o);
    JS_FreeValue(ctx, global);
}

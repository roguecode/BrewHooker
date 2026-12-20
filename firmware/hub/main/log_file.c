/*
 * The hub's log on the microSD card. Everything logged at info and up (ESP-IDF's, the C side's and the hub's
 * JavaScript, which logs through __rh.log) is copied into a ring in PSRAM as it's printed, then appended to
 * /sd/logs/hub.log every few seconds by a task of its own: at once for an error, and before a restart. A file over 1 MB
 * is moved to hub.1.log (and so on, up to hub.7.log), so the card keeps the last 8 MB. Lines from before the card is
 * mounted wait in the ring; without a card the ring is all there is (log_file_recent).
 *
 * Each line starts with the local time once the clock has been set from the network, so a log sent in can be matched
 * to what the person saw; until then with "----".
 */
#include <errno.h>
#include <stdarg.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>
#include "log_file.h"
#include "esp_app_desc.h"
#include "esp_chip_info.h"
#include "esp_core_dump.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_system.h"
#include "freertos/FreeRTOS.h"
#include "freertos/event_groups.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "storage.h"

static const char *TAG = "log";

#define RING (64 * 1024)
#define CHUNK (16 * 1024)
#define LOG_LINE 1024
#define FILE_MAX (1024 * 1024)
#define FILES 8
#define EVERY_MS 5000
#define FLUSHED BIT0
#define PAUSED BIT1

static char *s_ring;
// Positions in the stream of everything logged: the ring holds [head - RING, head); [flushed, head) isn't on the card.
static uint32_t s_head, s_flushed;
static SemaphoreHandle_t s_lock;
static vprintf_like_t s_console;
static char *s_line, *s_chunk;
static TaskHandle_t s_task;
static EventGroupHandle_t s_events;
static FILE *s_file;
static long s_size;
static volatile bool s_paused;
static int s_pauses;

static void append(const char *text, size_t n)
{
    for (size_t i = 0; i < n; i++) s_ring[(s_head + i) % RING] = text[i];
    s_head += n;
    if (s_head - s_flushed > RING) s_flushed = s_head - RING;
}

static int hook(const char *fmt, va_list args)
{
    va_list copy;
    va_copy(copy, args);
    int r = s_console(fmt, args);
    // Not from an interrupt, nor while the scheduler's stopped (a panic): those only go to the console.
    if (!xPortInIsrContext() && xTaskGetSchedulerState() == taskSCHEDULER_RUNNING && xSemaphoreTake(s_lock, pdMS_TO_TICKS(50)) == pdTRUE) {
        int n = vsnprintf(s_line, LOG_LINE, fmt, copy);
        char level = n > 0 ? s_line[0] : 0;
        if (level == 'E' || level == 'W' || level == 'I') {
            if (n >= LOG_LINE) n = LOG_LINE - 1;
            char when[24] = "----------  --:--:-- ";
            struct timeval tv;
            gettimeofday(&tv, NULL);
            if (tv.tv_sec > 1600000000) {
                struct tm tm;
                localtime_r(&tv.tv_sec, &tm);
                strftime(when, sizeof(when), "%Y-%m-%d %H:%M:%S ", &tm);
            }
            append(when, strlen(when));
            append(s_line, n);
            if (s_line[n - 1] != '\n') append("\n", 1);
        }
        xSemaphoreGive(s_lock);
        if (level == 'E' && s_task) xTaskNotifyGive(s_task);
    }
    va_end(copy);
    return r;
}

static void path(char *out, size_t len, int i)
{
    if (i == 0) snprintf(out, len, LOG_DIR "/hub.log");
    else snprintf(out, len, LOG_DIR "/hub.%d.log", i);
}

static void close_file(void)
{
    if (s_file) fclose(s_file);
    s_file = NULL;
}

/** hub.log becomes hub.1.log, hub.1.log hub.2.log and so on; the oldest goes. */
static void rotate(void)
{
    close_file();
    char from[40], to[40];
    path(to, sizeof(to), FILES - 1);
    storage_unlink(to);
    for (int i = FILES - 2; i >= 0; i--) {
        path(from, sizeof(from), i);
        path(to, sizeof(to), i + 1);
        rename(from, to);
    }
}

static bool open_file(void)
{
    if (s_file) return true;
    mkdir(LOG_DIR, 0775);
    char p[40];
    path(p, sizeof(p), 0);
    s_file = fopen(p, "a");
    if (!s_file) return false;
    struct stat st;
    s_size = stat(p, &st) == 0 ? st.st_size : 0;
    return true;
}

/** On the writer's task: what's waiting goes to the card, a chunk at a time, synced. */
static void write_out(void)
{
    if (s_paused || !storage_mounted()) return;
    for (;;) {
        xSemaphoreTake(s_lock, portMAX_DELAY);
        uint32_t n = s_head - s_flushed;
        if (n > CHUNK) n = CHUNK;
        for (uint32_t i = 0; i < n; i++) s_chunk[i] = s_ring[(s_flushed + i) % RING];
        uint32_t from = s_flushed;
        xSemaphoreGive(s_lock);
        if (!n) return;
        // Paused meanwhile: the rest waits (the writer closes the file).
        if (s_paused || !open_file()) return;
        bool ok = fwrite(s_chunk, 1, n, s_file) == n && fflush(s_file) == 0 && fsync(fileno(s_file)) == 0;
        if (!ok) {
            // The card's gone, or full: the lines wait in the ring for the next try.
            close_file();
            return;
        }
        s_size += n;
        xSemaphoreTake(s_lock, portMAX_DELAY);
        // Unless the ring went round meanwhile (it was then moved on past what was lost).
        if (s_flushed == from) s_flushed = from + n;
        xSemaphoreGive(s_lock);
        if (s_size >= FILE_MAX) rotate();
    }
}

static void writer(void *arg)
{
    for (;;) {
        ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(EVERY_MS));
        if (s_paused) {
            close_file();
            xEventGroupSetBits(s_events, PAUSED);
        } else {
            write_out();
        }
        xEventGroupSetBits(s_events, FLUSHED);
    }
}

void log_file_flush(int ms)
{
    if (!s_task) return;
    xEventGroupClearBits(s_events, FLUSHED);
    xTaskNotifyGive(s_task);
    xEventGroupWaitBits(s_events, FLUSHED, pdFALSE, pdTRUE, pdMS_TO_TICKS(ms));
}

static void before_restart(void)
{
    ESP_LOGI(TAG, "restarting");
    log_file_flush(500);
}

void log_file_pause(void)
{
    // Pauses nest (a factory reset's, and the format it does): the first one stops the writer.
    if (s_pauses++) return;
    log_file_flush(1000);
    s_paused = true;
    if (!s_task) return;
    // The writer closes the file itself, between writes, and says so.
    xEventGroupClearBits(s_events, PAUSED);
    xTaskNotifyGive(s_task);
    xEventGroupWaitBits(s_events, PAUSED, pdFALSE, pdTRUE, pdMS_TO_TICKS(10000));
}

void log_file_resume(void)
{
    if (s_pauses <= 0 || --s_pauses) return;
    s_paused = false;
    if (s_task) xTaskNotifyGive(s_task);
}

size_t log_file_recent(char *out, size_t len)
{
    if (!s_ring || !len) return 0;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    uint32_t start = s_head > RING ? s_head - RING : 0;
    uint32_t n = s_head - start;
    if (n > len) {
        start = s_head - len;
        n = len;
    }
    for (uint32_t i = 0; i < n; i++) out[i] = s_ring[(start + i) % RING];
    xSemaphoreGive(s_lock);
    return n;
}

void log_file_start(void)
{
    s_ring = heap_caps_malloc(RING, MALLOC_CAP_SPIRAM);
    s_line = heap_caps_malloc(LOG_LINE, MALLOC_CAP_SPIRAM);
    s_chunk = heap_caps_malloc(CHUNK, MALLOC_CAP_SPIRAM);
    s_lock = xSemaphoreCreateMutex();
    s_events = xEventGroupCreate();
    if (!s_ring || !s_line || !s_chunk || !s_lock || !s_events) {
        ESP_LOGE(TAG, "no memory to keep a log: it's only on the console");
        return;
    }
    s_console = esp_log_set_vprintf(hook);
    // Its stack in internal RAM: it writes to the card.
    if (xTaskCreate(writer, "log", 4096, NULL, 2, &s_task) != pdPASS) ESP_LOGE(TAG, "no task to write the log to the card");
    esp_register_shutdown_handler(before_restart);
}

static const char *reason_text(esp_reset_reason_t r)
{
    switch (r) {
    case ESP_RST_POWERON: return "it was switched on";
    case ESP_RST_EXT: return "its reset pin";
    case ESP_RST_SW: return "a restart";
    case ESP_RST_PANIC: return "a crash";
    case ESP_RST_INT_WDT: return "a crash (interrupt watchdog)";
    case ESP_RST_TASK_WDT: return "a crash (task watchdog)";
    case ESP_RST_WDT: return "a full reset (watchdog, or the hub resetting a stuck card)";
    case ESP_RST_BROWNOUT: return "a power dip (brownout: the power supply or cable may be too weak)";
    case ESP_RST_USB: return "a reset over USB";
    case ESP_RST_JTAG: return "a reset over JTAG";
    case ESP_RST_PWR_GLITCH: return "a power glitch";
    case ESP_RST_CPU_LOCKUP: return "a crash (CPU lockup)";
    default: return "an unknown reason";
    }
}

static char s_crash[256];

/** A crash leaves a core dump in flash: its summary into the log, then it's cleared so it's told only once. */
static void last_crash(void)
{
    if (esp_core_dump_image_check() != ESP_OK) return;
    esp_core_dump_summary_t *s = heap_caps_calloc(1, sizeof(*s), MALLOC_CAP_SPIRAM);
    char reason[160] = "";
    esp_core_dump_get_panic_reason(reason, sizeof(reason));
    if (s && esp_core_dump_get_summary(s) == ESP_OK) {
        snprintf(s_crash, sizeof(s_crash), "in task %.16s at pc 0x%08lx (ra 0x%08lx, mcause 0x%lx, mtval 0x%lx): %s; firmware ELF %.16s",
                 s->exc_task, (unsigned long)s->exc_pc, (unsigned long)s->ex_info.ra, (unsigned long)s->ex_info.mcause,
                 (unsigned long)s->ex_info.mtval, reason[0] ? reason : "no reason given", (const char *)s->app_elf_sha256);
        ESP_LOGE(TAG, "the last start ended in a crash %s", s_crash);
    } else {
        snprintf(s_crash, sizeof(s_crash), "%s", reason[0] ? reason : "no details");
        ESP_LOGE(TAG, "the last start ended in a crash: %s", s_crash);
    }
    heap_caps_free(s);
    esp_core_dump_image_erase();
}

const char *log_file_started_after(bool *unexpected, const char **crash)
{
    esp_reset_reason_t r = esp_reset_reason();
    *unexpected = r != ESP_RST_POWERON && r != ESP_RST_EXT && r != ESP_RST_SW && r != ESP_RST_USB && r != ESP_RST_JTAG;
    *crash = s_crash;
    return reason_text(r);
}

void log_file_started(void)
{
    const esp_app_desc_t *app = esp_app_get_description();
    esp_chip_info_t chip;
    esp_chip_info(&chip);
    ESP_LOGI(TAG, "===== started: firmware %s on an ESP32-P4 rev v%d.%d, after %s", app->version, chip.revision / 100,
             chip.revision % 100, reason_text(esp_reset_reason()));
    last_crash();
}

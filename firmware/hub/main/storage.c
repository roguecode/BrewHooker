#include <dirent.h>
#include <errno.h>
#include <stdio.h>
#include <string.h>
#include <strings.h>
#include <sys/stat.h>
#include <unistd.h>
#include "storage.h"
#include "log_file.h"
#include "esp_check.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_vfs_fat.h"
#include "diskio_sdmmc.h"
#include "ff.h"
#include "driver/sdmmc_host.h"
#include "sdmmc_cmd.h"
#include "sd_pwr_ctrl_by_on_chip_ldo.h"
#include "esp_system.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "hal/wdt_hal.h"
#include "soc/rtc.h"

static const char *TAG = "storage";

// FAT names are up to 255 characters; the hub's paths are short. On the stack, for each folder level of recover().
#define PATH_LEN 300

// The card is powered from the P4's on-chip LDO channel 4 on this board; it sits on SDMMC slot 0 (4 bits).
#define SD_LDO_CHAN 4

static sdmmc_card_t *s_card;
// Why the card didn't mount, when it didn't: ESP_FAIL is a card with no FAT file system the hub can read.
static esp_err_t s_error = ESP_ERR_INVALID_STATE;
static sd_pwr_ctrl_handle_t s_pwr;
static sdmmc_host_t s_host;

// The card is read and written through this when a buffer isn't one its DMA can use (FatFs's are in PSRAM).
// Otherwise the driver takes one from internal RAM for every read and write, and a read fails whenever that's short
// for a moment (drawing a picture while sending another): FatFs then fails that file until it's closed.
#define DMA_BUF_LEN (16 * 1024)
static void *s_dma_buf;

// A mount that fails would put the card's slot away and, with no other slot set up yet, the whole SDMMC host. The
// ESP32-C6's link uses it too: ESP-Hosted set it up before the card is mounted and claims its slot later (net.c). The
// host is left as it is.
static esp_err_t keep_host(int slot) { return ESP_OK; }

static void host_config(void)
{
    s_host = (sdmmc_host_t)SDMMC_HOST_DEFAULT();
    s_host.slot = SDMMC_HOST_SLOT_0;
    s_host.max_freq_khz = SDMMC_FREQ_HIGHSPEED;
    s_host.pwr_ctrl_handle = s_pwr;
    s_host.deinit_p = keep_host;
    if (!s_dma_buf) s_dma_buf = heap_caps_aligned_calloc(128, 1, DMA_BUF_LEN, MALLOC_CAP_DMA | MALLOC_CAP_INTERNAL);
    s_host.dma_aligned_buffer = s_dma_buf;
}

static const esp_vfs_fat_sdmmc_mount_config_t MOUNT = {
    .format_if_mount_failed = false,
    .max_files = 16,
    .allocation_unit_size = 32 * 1024,
    .disk_status_check_enable = false,
};

static esp_err_t power_up(void)
{
    if (s_pwr) return ESP_OK;
    sd_pwr_ctrl_ldo_config_t ldo = {.ldo_chan_id = SD_LDO_CHAN};
    return sd_pwr_ctrl_new_on_chip_ldo(&ldo, &s_pwr);
}

/** The last start was a restart (esp_restart, a crash, a watchdog), which only resets the cores and some peripherals. */
static bool restarted(void)
{
    esp_reset_reason_t r = esp_reset_reason();
    return r == ESP_RST_SW || r == ESP_RST_PANIC || r == ESP_RST_INT_WDT || r == ESP_RST_TASK_WDT || r == ESP_RST_CPU_LOCKUP ||
           r == ESP_RST_USB || r == ESP_RST_JTAG;
}

/** The whole chip reset, as its reset button does (and the card's power with it), by the RTC watchdog. */
static void __attribute__((noreturn)) reset_chip(void)
{
    wdt_hal_context_t rtc;
    wdt_hal_init(&rtc, WDT_RWDT, 0, false);
    wdt_hal_write_protect_disable(&rtc);
    wdt_hal_config_stage(&rtc, WDT_STAGE0, rtc_clk_slow_freq_get_hz() / 20, WDT_STAGE_ACTION_RESET_RTC);
    wdt_hal_enable(&rtc);
    wdt_hal_write_protect_enable(&rtc);
    for (;;) vTaskDelay(1);
}

static esp_err_t mount(bool format)
{
    host_config();
    sdmmc_slot_config_t slot = SDMMC_SLOT_CONFIG_DEFAULT();
    slot.width = 4;
    slot.cd = SDMMC_SLOT_NO_CD;
    slot.wp = SDMMC_SLOT_NO_WP;
    esp_vfs_fat_sdmmc_mount_config_t m = MOUNT;
    m.format_if_mount_failed = format;
    esp_err_t e = esp_vfs_fat_sdmmc_mount(STORAGE_ROOT, &s_host, &slot, &m, &s_card);
    if (e != ESP_OK) s_card = NULL;
    return e;
}

static bool exists(const char *path)
{
    struct stat st;
    return stat(path, &st) == 0;
}

// ---------------------------------------------------------------- one file under two names

// FatFs's rename writes the new name, then removes the old one: two writes, when they're in different sectors of the
// folder. A power cut between them leaves the file under both names, on the same data. Deleting either name would
// free that data while the other still has it, and the card would give it to other files (the database's, say). So
// before a name goes, its folder is checked for another name on the same data: that one keeps it, and this one is
// taken off it first.

typedef struct {
    FIL f;
    FF_DIR d, scan;
    FILINFO fi;
    char path[PATH_LEN], dir[PATH_LEN], other[PATH_LEN];
} look_t;

/** FatFs's own name for a path on the card ("0:/logs/hub.log"). */
static bool ff_path(const char *path, char *out, size_t len)
{
    size_t root = strlen(STORAGE_ROOT);
    if (!s_card || strncmp(path, STORAGE_ROOT, root) || path[root] != '/') return false;
    return snprintf(out, len, "%u:%s", (unsigned)ff_diskio_get_pdrv_card(s_card), path + root) < (int)len;
}

/** Where a file's or folder's data starts on the card: 0 when it has none, or it can't be looked at. */
static uint32_t first_cluster(look_t *l, const char *ffp)
{
    uint32_t c = 0;
    if (f_opendir(&l->d, ffp) == FR_OK) {
        c = l->d.obj.sclust;
        f_closedir(&l->d);
    } else if (f_open(&l->f, ffp, FA_READ) == FR_OK) {
        c = l->f.obj.sclust;
        f_close(&l->f);
    }
    return c;
}

/** Another name in l->path's folder on the data starting at `c`, into l->other. */
static bool twin(look_t *l, uint32_t c)
{
    const char *slash = strrchr(l->path, '/');
    if (!slash) return false;
    int n = slash - l->path;
    // The card's top folder is "0:/", not "0:".
    snprintf(l->dir, sizeof(l->dir), "%.*s", l->path[n - 1] == ':' ? n + 1 : n, l->path);
    bool found = false;
    if (f_opendir(&l->scan, l->dir) != FR_OK) return false;
    while (!found && f_readdir(&l->scan, &l->fi) == FR_OK && l->fi.fname[0]) {
        if (snprintf(l->other, sizeof(l->other), "%.*s/%s", n, l->path, l->fi.fname) >= (int)sizeof(l->other)) continue;
        found = strcasecmp(l->other, l->path) && first_cluster(l, l->other) == c;
    }
    f_closedir(&l->scan);
    return found;
}

/** Takes l->path's name off its data (its entry then says it has none), leaving the data to its twin. */
static bool detach(look_t *l)
{
    if (f_open(&l->f, l->path, FA_WRITE | FA_OPEN_EXISTING) != FR_OK) return false;
    l->f.obj.sclust = 0;
    l->f.obj.objsize = 0;
    // FA_MODIFIED (ff.c's own): f_close then writes the entry back with these.
    l->f.flag |= 0x40;
    bool ok = f_close(&l->f) == FR_OK;
    return ok && first_cluster(l, l->path) == 0;
}

static int remove_name(const char *path, bool folder)
{
    look_t *l = heap_caps_calloc(1, sizeof(*l), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    uint32_t c = l && ff_path(path, l->path, sizeof(l->path)) ? first_cluster(l, l->path) : 0;
    if (c && twin(l, c)) {
        ESP_LOGW(TAG, "%s is also " STORAGE_ROOT "%s (the power went during a rename): only its name goes", path, strchr(l->other, '/'));
        // A folder can't be taken off its data this way: it stays, which loses nothing.
        if (folder || !detach(l)) {
            ESP_LOGE(TAG, "%s is left as it is, so " STORAGE_ROOT "%s keeps its data", path, strchr(l->other, '/'));
            heap_caps_free(l);
            errno = EBUSY;
            return -1;
        }
    }
    heap_caps_free(l);
    return folder ? rmdir(path) : unlink(path);
}

int storage_unlink(const char *path) { return remove_name(path, false); }

int storage_rmdir(const char *path) { return remove_name(path, true); }

void storage_clear(const char *path)
{
    struct stat st;
    if (stat(path, &st) == 0 && S_ISREG(st.st_mode)) storage_unlink(path);
}

int storage_replace(const char *from, const char *to)
{
    struct stat st;
    if (!strcmp(from, to) || stat(to, &st) != 0 || S_ISDIR(st.st_mode)) return rename(from, to);
    char aside[PATH_LEN];
    if (snprintf(aside, sizeof(aside), "%s" STORAGE_ASIDE, to) >= (int)sizeof(aside)) {
        errno = ENAMETOOLONG;
        return -1;
    }
    // Left by one that finished but couldn't remove it (`to` is there, so it's the new file).
    storage_unlink(aside);
    // FatFs writes the folder out at each rename and unlink, so each step is on the card before the next.
    if (rename(to, aside) != 0) return -1;
    if (rename(from, to) != 0) {
        int err = errno;
        rename(aside, to);
        errno = err;
        return -1;
    }
    // A name that was a second one for the new file's data (the power went in another replace) only loses its name.
    storage_unlink(aside);
    return 0;
}

/**
 * Finishes or undoes what storage_replace was doing when the power went: with `to` there it finished (the aside copy
 * goes), without it the new file never arrived (the old one goes back).
 */
static void recover(const char *dir, int depth)
{
    DIR *d = opendir(dir);
    if (!d) return;
    struct dirent *e;
    char path[PATH_LEN], to[PATH_LEN];
    size_t suffix = strlen(STORAGE_ASIDE);
    while ((e = readdir(d))) {
        if (e->d_name[0] == '.') continue;
        if (snprintf(path, sizeof(path), "%s/%s", dir, e->d_name) >= (int)sizeof(path)) continue;
        if (e->d_type == DT_DIR) {
            if (depth < 4) recover(path, depth + 1);
            continue;
        }
        size_t n = strlen(path);
        if (n <= suffix || strcmp(path + n - suffix, STORAGE_ASIDE)) continue;
        snprintf(to, sizeof(to), "%.*s", (int)(n - suffix), path);
        if (exists(to)) {
            storage_unlink(path);
            ESP_LOGI(TAG, "finished replacing %s", to);
        } else if (rename(path, to) == 0) {
            ESP_LOGW(TAG, "put %s back: the power went while it was being replaced", to);
        }
    }
    closedir(d);
}

/** Nothing in the temporary folder outlives a start (an upload or SQLite's temporary file the power cut short). */
static void clear_tmp(void)
{
    DIR *d = opendir(STORAGE_ROOT "/tmp");
    if (!d) return;
    struct dirent *e;
    char path[PATH_LEN];
    int n = 0;
    while ((e = readdir(d))) {
        if (e->d_type == DT_DIR) continue;
        if (snprintf(path, sizeof(path), STORAGE_ROOT "/tmp/%s", e->d_name) < (int)sizeof(path) && storage_unlink(path) == 0) n++;
    }
    closedir(d);
    if (n) ESP_LOGI(TAG, "removed %d temporary file(s) left from before", n);
}

esp_err_t storage_mount(void)
{
    static bool started;
    if (s_card) return ESP_OK;
    ESP_RETURN_ON_ERROR(power_up(), TAG, "SD card power");
    esp_err_t e = mount(false);
    // A restart in the middle of a transfer (the card's or the C6's) can leave the SDMMC controller's DMA stuck: every
    // transfer then times out, though commands still work, restart after restart, as the cores' restart doesn't clear
    // it (ESP-IDF waits for the other DMAs to finish first, not this one). The whole chip's reset does. Once: after it
    // the start isn't a restart.
    if (e != ESP_OK && e != ESP_FAIL && !started && restarted()) {
        ESP_LOGW(TAG, "the microSD card didn't answer after a restart (%s): resetting the whole board", esp_err_to_name(e));
        vTaskDelay(pdMS_TO_TICKS(50));
        reset_chip();
    }
    started = true;
    s_error = e;
    if (e != ESP_OK) {
        if (e == ESP_FAIL) ESP_LOGE(TAG, "the microSD card has no FAT file system the hub can read (format it on the hotspot's page, or with `sd format yes`)");
        else ESP_LOGE(TAG, "no microSD card (%s)", esp_err_to_name(e));
        return e;
    }
    char desc[96];
    storage_describe(desc, sizeof(desc));
    ESP_LOGI(TAG, "microSD card mounted at %s: %s", STORAGE_ROOT, desc);
    recover(STORAGE_ROOT, 0);
    clear_tmp();
    return ESP_OK;
}

bool storage_mounted(void) { return s_card != NULL; }

bool storage_unformatted(void) { return !s_card && s_error == ESP_FAIL; }

esp_err_t storage_space(uint64_t *free_bytes, uint64_t *total_bytes)
{
    if (!s_card) return ESP_ERR_INVALID_STATE;
    return esp_vfs_fat_info(STORAGE_ROOT, total_bytes, free_bytes);
}

void storage_describe(char *out, size_t len)
{
    if (!s_card) {
        snprintf(out, len, "none");
        return;
    }
    uint64_t bytes = (uint64_t)s_card->csd.capacity * s_card->csd.sector_size;
    uint64_t free_bytes = 0, total = 0;
    storage_space(&free_bytes, &total);
    snprintf(out, len, "%.8s, %.1f GB, %.1f GB free, %lu kHz", s_card->cid.name, bytes / 1e9, free_bytes / 1e9,
             (unsigned long)s_card->real_freq_khz);
}

esp_err_t storage_format(void)
{
    if (!s_card) {
        // The card has to be talked to before it can be formatted: mount it with formatting allowed.
        ESP_RETURN_ON_ERROR(power_up(), TAG, "SD card power");
        ESP_RETURN_ON_ERROR(mount(true), TAG, "SD card");
    }
    ESP_LOGW(TAG, "formatting the microSD card");
    // The log's file closed first, and nothing written to the card meanwhile.
    log_file_pause();
    esp_err_t e = esp_vfs_fat_sdcard_format(STORAGE_ROOT, s_card);
    log_file_resume();
    return e;
}

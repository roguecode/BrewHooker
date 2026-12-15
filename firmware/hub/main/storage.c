#include <dirent.h>
#include <errno.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#include "storage.h"
#include "esp_check.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_vfs_fat.h"
#include "driver/sdmmc_host.h"
#include "sdmmc_cmd.h"
#include "sd_pwr_ctrl_by_on_chip_ldo.h"

static const char *TAG = "storage";

// FAT names are up to 255 characters; the hub's paths are short. On the stack, for each folder level of recover().
#define PATH_LEN 300

// The card's I/O is powered from the P4's on-chip LDO channel 4 on this board; it sits on SDMMC slot 0 (4 bits).
#define SD_LDO_CHAN 4

static sdmmc_card_t *s_card;
static sd_pwr_ctrl_handle_t s_pwr;
static sdmmc_host_t s_host;

// The card is read and written through this when a buffer isn't one its DMA can use (FatFs's are in PSRAM).
// Otherwise the driver takes one from internal RAM for every read and write, and a read fails whenever that's short
// for a moment (drawing a picture while sending another): FatFs then fails that file until it's closed.
#define DMA_BUF_LEN (16 * 1024)
static void *s_dma_buf;

static void host_config(void)
{
    s_host = (sdmmc_host_t)SDMMC_HOST_DEFAULT();
    s_host.slot = SDMMC_HOST_SLOT_0;
    s_host.max_freq_khz = SDMMC_FREQ_HIGHSPEED;
    s_host.pwr_ctrl_handle = s_pwr;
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

static bool exists(const char *path)
{
    struct stat st;
    return stat(path, &st) == 0;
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
    unlink(aside);
    // FatFs writes the folder out at each rename and unlink, so each step is on the card before the next.
    if (rename(to, aside) != 0) return -1;
    if (rename(from, to) != 0) {
        int err = errno;
        rename(aside, to);
        errno = err;
        return -1;
    }
    unlink(aside);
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
            unlink(path);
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
        if (snprintf(path, sizeof(path), STORAGE_ROOT "/tmp/%s", e->d_name) < (int)sizeof(path) && unlink(path) == 0) n++;
    }
    closedir(d);
    if (n) ESP_LOGI(TAG, "removed %d temporary file(s) left from before", n);
}

esp_err_t storage_mount(void)
{
    if (s_card) return ESP_OK;
    ESP_RETURN_ON_ERROR(power_up(), TAG, "SD card power");
    host_config();
    sdmmc_slot_config_t slot = SDMMC_SLOT_CONFIG_DEFAULT();
    slot.width = 4;
    slot.cd = SDMMC_SLOT_NO_CD;
    slot.wp = SDMMC_SLOT_NO_WP;
    esp_err_t e = esp_vfs_fat_sdmmc_mount(STORAGE_ROOT, &s_host, &slot, &MOUNT, &s_card);
    if (e != ESP_OK) {
        s_card = NULL;
        if (e == ESP_FAIL) ESP_LOGE(TAG, "the microSD card has no FAT file system the hub can read (format it with `sd format yes`)");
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
        host_config();
        sdmmc_slot_config_t slot = SDMMC_SLOT_CONFIG_DEFAULT();
        slot.width = 4;
        slot.cd = SDMMC_SLOT_NO_CD;
        slot.wp = SDMMC_SLOT_NO_WP;
        esp_vfs_fat_sdmmc_mount_config_t m = MOUNT;
        m.format_if_mount_failed = true;
        esp_err_t e = esp_vfs_fat_sdmmc_mount(STORAGE_ROOT, &s_host, &slot, &m, &s_card);
        if (e != ESP_OK) {
            s_card = NULL;
            return e;
        }
    }
    ESP_LOGW(TAG, "formatting the microSD card");
    return esp_vfs_fat_sdcard_format(STORAGE_ROOT, s_card);
}

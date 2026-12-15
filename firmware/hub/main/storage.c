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
#include "sdkconfig.h"
#if CONFIG_RH_STORAGE_SDMMC_LDO
#include "driver/sdmmc_host.h"
#include "sdmmc_cmd.h"
#include "sd_pwr_ctrl_by_on_chip_ldo.h"
#elif CONFIG_RH_STORAGE_RAM
#include "diskio_impl.h"
#include "ff.h"
#endif

static const char *TAG = "storage";

// FAT names are up to 255 characters; the hub's paths are short. On the stack, for each folder level of recover().
#define PATH_LEN 300

#if CONFIG_RH_STORAGE_SDMMC_LDO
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
#endif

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

#if CONFIG_RH_STORAGE_SDMMC_LDO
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

#elif CONFIG_RH_STORAGE_RAM
// A board with no card (main/Kconfig.projbuild), for trying the hub: a FAT disk in PSRAM, lost when the board restarts.
#define RAM_SECTOR 512
#define RAM_BYTES (CONFIG_RH_STORAGE_RAM_KB * 1024)

static uint8_t *s_ram;
static FATFS *s_fs;

static DSTATUS ram_init(unsigned char pdrv) { return 0; }
static DSTATUS ram_status(unsigned char pdrv) { return 0; }

static DRESULT ram_read(unsigned char pdrv, unsigned char *buf, uint32_t sector, unsigned count)
{
    memcpy(buf, s_ram + (size_t)sector * RAM_SECTOR, (size_t)count * RAM_SECTOR);
    return RES_OK;
}

static DRESULT ram_write(unsigned char pdrv, const unsigned char *buf, uint32_t sector, unsigned count)
{
    memcpy(s_ram + (size_t)sector * RAM_SECTOR, buf, (size_t)count * RAM_SECTOR);
    return RES_OK;
}

static DRESULT ram_ioctl(unsigned char pdrv, unsigned char cmd, void *buf)
{
    switch (cmd) {
        case CTRL_SYNC: return RES_OK;
        case GET_SECTOR_COUNT: *(LBA_t *)buf = RAM_BYTES / RAM_SECTOR; return RES_OK;
        case GET_SECTOR_SIZE: *(WORD *)buf = RAM_SECTOR; return RES_OK;
        case GET_BLOCK_SIZE: *(DWORD *)buf = 1; return RES_OK;
        default: return RES_PARERR;
    }
}

static const ff_diskio_impl_t RAM_DISK = {.init = ram_init, .status = ram_status, .read = ram_read, .write = ram_write, .ioctl = ram_ioctl};

esp_err_t storage_mount(void)
{
    if (s_fs) return ESP_OK;
    s_ram = heap_caps_calloc(1, RAM_BYTES, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!s_ram) return ESP_ERR_NO_MEM;
    BYTE pdrv;
    ESP_RETURN_ON_ERROR(ff_diskio_get_drive(&pdrv), TAG, "no FatFs drive left");
    ff_diskio_register(pdrv, &RAM_DISK);
    char drv[3] = {(char)('0' + pdrv), ':', 0};
    const esp_vfs_fat_conf_t conf = {.base_path = STORAGE_ROOT, .fat_drive = drv, .max_files = 16};
    FATFS *fs = NULL;
    ESP_RETURN_ON_ERROR(esp_vfs_fat_register_cfg(&conf, &fs), TAG, "FAT");
    void *work = heap_caps_malloc(FF_MAX_SS, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    const MKFS_PARM opt = {.fmt = FM_ANY | FM_SFD, .n_fat = 1};
    FRESULT r = work ? f_mkfs(drv, &opt, work, FF_MAX_SS) : FR_NOT_ENOUGH_CORE;
    heap_caps_free(work);
    if (r == FR_OK) r = f_mount(fs, drv, 1);
    if (r != FR_OK) {
        ESP_LOGE(TAG, "the disk in PSRAM didn't start (FatFs %d)", r);
        return ESP_FAIL;
    }
    s_fs = fs;
    ESP_LOGW(TAG, "no card: the hub's data is on a %d KB disk in PSRAM, lost when the board restarts", CONFIG_RH_STORAGE_RAM_KB);
    recover(STORAGE_ROOT, 0);
    clear_tmp();
    return ESP_OK;
}

bool storage_mounted(void) { return s_fs != NULL; }

esp_err_t storage_space(uint64_t *free_bytes, uint64_t *total_bytes)
{
    if (!s_fs) return ESP_ERR_INVALID_STATE;
    return esp_vfs_fat_info(STORAGE_ROOT, total_bytes, free_bytes);
}

void storage_describe(char *out, size_t len)
{
    uint64_t free_bytes = 0, total = 0;
    if (!s_fs || storage_space(&free_bytes, &total) != ESP_OK) {
        snprintf(out, len, "none");
        return;
    }
    snprintf(out, len, "a disk in PSRAM, %llu KB, %llu KB free", (unsigned long long)(total / 1024), (unsigned long long)(free_bytes / 1024));
}

esp_err_t storage_format(void) { return ESP_ERR_NOT_SUPPORTED; }
#endif

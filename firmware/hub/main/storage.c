#include <stdio.h>
#include "storage.h"
#include "esp_check.h"
#include "esp_log.h"
#include "esp_vfs_fat.h"
#include "driver/sdmmc_host.h"
#include "sdmmc_cmd.h"
#include "sd_pwr_ctrl_by_on_chip_ldo.h"

static const char *TAG = "storage";

// The card's I/O is powered from the P4's on-chip LDO channel 4 on this board; it sits on SDMMC slot 0 (4 bits).
#define SD_LDO_CHAN 4

static sdmmc_card_t *s_card;
static sd_pwr_ctrl_handle_t s_pwr;
static sdmmc_host_t s_host;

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

esp_err_t storage_mount(void)
{
    if (s_card) return ESP_OK;
    ESP_RETURN_ON_ERROR(power_up(), TAG, "SD card power");
    s_host = (sdmmc_host_t)SDMMC_HOST_DEFAULT();
    s_host.slot = SDMMC_HOST_SLOT_0;
    s_host.max_freq_khz = SDMMC_FREQ_HIGHSPEED;
    s_host.pwr_ctrl_handle = s_pwr;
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
        s_host = (sdmmc_host_t)SDMMC_HOST_DEFAULT();
        s_host.slot = SDMMC_HOST_SLOT_0;
        s_host.max_freq_khz = SDMMC_FREQ_HIGHSPEED;
        s_host.pwr_ctrl_handle = s_pwr;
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

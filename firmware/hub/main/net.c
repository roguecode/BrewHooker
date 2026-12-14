#include <stdio.h>
#include <string.h>
#include "net.h"
#include "esp_check.h"
#include "esp_event.h"
#include "esp_hosted.h"
#include "esp_log.h"
#include "esp_netif.h"
#include "esp_netif_sntp.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "nvs.h"

static const char *TAG = "net";

#define NVS_NS "net"
#define HOSTNAME "rapthooker"
// Rejoining after the network goes away: 1 s, then twice as long each time, up to this.
#define RETRY_MAX_MS 30000

static esp_netif_t *s_sta;
static esp_timer_handle_t s_retry;
static volatile bool s_connected;
static volatile bool s_synced;
static bool s_configured;
static bool s_sntp_up;
static uint32_t s_retry_ms = 1000;
static esp_ip4_addr_t s_ip;
static char s_ssid[33];
static char s_cp_fw[16];

/** Reads the saved network into `cfg`. False when there isn't one. */
static bool load_wifi(wifi_config_t *cfg)
{
    nvs_handle_t h;
    if (nvs_open(NVS_NS, NVS_READONLY, &h) != ESP_OK) return false;
    char ssid[33] = "", pass[65] = "";
    size_t n = sizeof(ssid);
    bool ok = nvs_get_str(h, "ssid", ssid, &n) == ESP_OK && ssid[0];
    n = sizeof(pass);
    if (ok && nvs_get_str(h, "pass", pass, &n) != ESP_OK) pass[0] = 0;
    nvs_close(h);
    if (!ok) return false;
    memset(cfg, 0, sizeof(*cfg));
    memcpy(cfg->sta.ssid, ssid, strnlen(ssid, sizeof(cfg->sta.ssid)));
    memcpy(cfg->sta.password, pass, strnlen(pass, sizeof(cfg->sta.password)));
    cfg->sta.scan_method = WIFI_ALL_CHANNEL_SCAN;
    cfg->sta.sort_method = WIFI_CONNECT_AP_BY_SIGNAL;
    cfg->sta.threshold.authmode = pass[0] ? WIFI_AUTH_WPA_PSK : WIFI_AUTH_OPEN;
    snprintf(s_ssid, sizeof(s_ssid), "%s", ssid);
    return true;
}

static void on_sntp(struct timeval *tv)
{
    if (!s_synced) ESP_LOGI(TAG, "clock set from the network");
    s_synced = true;
}

static void sntp_start(void)
{
    if (s_sntp_up) return;
    esp_sntp_config_t cfg = ESP_NETIF_SNTP_DEFAULT_CONFIG("pool.ntp.org");
    cfg.sync_cb = on_sntp;
    if (esp_netif_sntp_init(&cfg) == ESP_OK) s_sntp_up = true;
}

static void retry(void *arg)
{
    if (!s_connected && s_configured) esp_wifi_connect();
}

static void on_event(void *arg, esp_event_base_t base, int32_t id, void *data)
{
    if (base == WIFI_EVENT && id == WIFI_EVENT_STA_START) {
        if (s_configured) esp_wifi_connect();
    } else if (base == WIFI_EVENT && id == WIFI_EVENT_STA_DISCONNECTED) {
        const wifi_event_sta_disconnected_t *e = data;
        if (s_connected) ESP_LOGW(TAG, "lost the Wi-Fi (reason %d)", e->reason);
        else ESP_LOGW(TAG, "couldn't join %s (reason %d); trying again in %lu s", s_ssid, e->reason, (unsigned long)(s_retry_ms / 1000));
        s_connected = false;
        if (s_configured) {
            esp_timer_stop(s_retry);
            esp_timer_start_once(s_retry, (uint64_t)s_retry_ms * 1000);
            s_retry_ms = s_retry_ms * 2 > RETRY_MAX_MS ? RETRY_MAX_MS : s_retry_ms * 2;
        }
    } else if (base == IP_EVENT && id == IP_EVENT_STA_GOT_IP) {
        const ip_event_got_ip_t *e = data;
        s_ip = e->ip_info.ip;
        s_connected = true;
        s_retry_ms = 1000;
        ESP_LOGI(TAG, "on %s as " IPSTR, s_ssid, IP2STR(&s_ip));
        sntp_start();
    }
}

esp_err_t net_start(void)
{
    esp_err_t e = esp_netif_init();
    if (e != ESP_OK && e != ESP_ERR_INVALID_STATE) return e;
    e = esp_event_loop_create_default();
    if (e != ESP_OK && e != ESP_ERR_INVALID_STATE) return e;
    s_sta = esp_netif_create_default_wifi_sta();
    esp_netif_set_hostname(s_sta, HOSTNAME);
    const esp_timer_create_args_t t = {.callback = retry, .name = "wifi-retry"};
    ESP_RETURN_ON_ERROR(esp_timer_create(&t, &s_retry), TAG, "retry timer");

    wifi_init_config_t cfg = WIFI_INIT_CONFIG_DEFAULT();
    e = esp_wifi_init(&cfg);
    if (e != ESP_OK) {
        ESP_LOGE(TAG, "Wi-Fi didn't start: %s (is the ESP32-C6 answering?)", esp_err_to_name(e));
        return e;
    }
    // ESP-Hosted logs every call to the C6 at info level.
    const char *chatty[] = {"rpc_core", "rpc_rsp", "rpc_req", "rpc_evt", "RPC_WRAP", "H_API", "transport", "H_SDIO_DRV", "sdio_wrapper", "os_wrapper_esp"};
    for (size_t i = 0; i < sizeof(chatty) / sizeof(chatty[0]); i++) esp_log_level_set(chatty[i], ESP_LOG_WARN);
    esp_hosted_coprocessor_fwver_t ver = {0};
    if (esp_hosted_get_coprocessor_fwversion(&ver) == ESP_OK) {
        snprintf(s_cp_fw, sizeof(s_cp_fw), "%u.%u.%u", (unsigned)ver.major1, (unsigned)ver.minor1, (unsigned)ver.patch1);
        ESP_LOGI(TAG, "the ESP32-C6 runs ESP-Hosted %s", s_cp_fw);
    }
    ESP_RETURN_ON_ERROR(esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID, on_event, NULL), TAG, "events");
    ESP_RETURN_ON_ERROR(esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP, on_event, NULL), TAG, "events");
    esp_wifi_set_storage(WIFI_STORAGE_RAM);
    ESP_RETURN_ON_ERROR(esp_wifi_set_mode(WIFI_MODE_STA), TAG, "station mode");
    wifi_config_t wc;
    s_configured = load_wifi(&wc);
    if (s_configured) esp_wifi_set_config(WIFI_IF_STA, &wc);
    ESP_RETURN_ON_ERROR(esp_wifi_start(), TAG, "Wi-Fi start");
    // Power saving makes the hub slow to answer, and it's always plugged in.
    esp_wifi_set_ps(WIFI_PS_NONE);
    if (!s_configured) ESP_LOGW(TAG, "no Wi-Fi saved yet: set it with `wifi <name> <password>`");
    return ESP_OK;
}

esp_err_t net_set_wifi(const char *ssid, const char *password)
{
    if (!ssid || !ssid[0] || strlen(ssid) > 32 || (password && strlen(password) > 64)) return ESP_ERR_INVALID_ARG;
    nvs_handle_t h;
    ESP_RETURN_ON_ERROR(nvs_open(NVS_NS, NVS_READWRITE, &h), TAG, "settings");
    esp_err_t e = nvs_set_str(h, "ssid", ssid);
    if (e == ESP_OK) e = nvs_set_str(h, "pass", password ? password : "");
    if (e == ESP_OK) e = nvs_commit(h);
    nvs_close(h);
    ESP_RETURN_ON_ERROR(e, TAG, "saving the Wi-Fi");
    wifi_config_t wc;
    s_configured = load_wifi(&wc);
    s_retry_ms = 1000;
    esp_timer_stop(s_retry);
    if (s_connected) esp_wifi_disconnect();
    s_connected = false;
    ESP_RETURN_ON_ERROR(esp_wifi_set_config(WIFI_IF_STA, &wc), TAG, "Wi-Fi config");
    return esp_wifi_connect();
}

bool net_connected(void) { return s_connected; }

bool net_time_synced(void) { return s_synced; }

void net_ip(char *out, size_t len)
{
    if (!s_connected) {
        if (len) out[0] = 0;
        return;
    }
    snprintf(out, len, IPSTR, IP2STR(&s_ip));
}

void net_describe(char *out, size_t len)
{
    wifi_ap_record_t ap;
    char ip[16];
    net_ip(ip, sizeof(ip));
    if (s_connected && esp_wifi_sta_get_ap_info(&ap) == ESP_OK) {
        snprintf(out, len, "%s, %s, %d dBm, channel %d, C6 ESP-Hosted %s", s_ssid, ip, ap.rssi, ap.primary, s_cp_fw[0] ? s_cp_fw : "?");
    } else {
        snprintf(out, len, "%s, C6 ESP-Hosted %s", s_configured ? "not connected" : "no Wi-Fi saved", s_cp_fw[0] ? s_cp_fw : "?");
    }
}

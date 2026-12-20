#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "net.h"
#include "board.h"
#include "esp_check.h"
#include "esp_event.h"
#include "c6.h"
#include "esp_hosted.h"
#include "esp_log.h"
#include "esp_netif.h"
#include "esp_netif_sntp.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "mdns.h"
#include "nvs.h"
#include "sdkconfig.h"
#if CONFIG_RH_HAS_ETHERNET
#include "esp_eth.h"
#include "esp_eth_mac_esp.h"
#endif

static const char *TAG = "net";

#define NVS_NS "net"
// The name a board goes by until it's given one. A board set up before the default changed keeps the old one.
#define HOSTNAME "brewhooker"
#define OLD_HOSTNAME "rapthooker"
// Rejoining after the network goes away: 1 s, then twice as long each time, up to this.
#define RETRY_MAX_MS 30000

static esp_netif_t *s_sta;
static esp_timer_handle_t s_retry;
static esp_timer_handle_t s_away;
static volatile bool s_connected;
static volatile bool s_synced;
static volatile bool s_scanning;  // net_scan: joining waits
static volatile bool s_hotspot;   // on a device's open hotspot for now (net_join_hotspot)
static volatile bool s_held;      // off its network for now (net_hold_wifi)
static bool s_configured;
static bool s_sntp_up;
static uint32_t s_retry_ms = 1000;
static volatile int s_last_reason;
static esp_ip4_addr_t s_ip;
static char s_ssid[33];
static char s_cp_fw[16];
// The saved network, as in NVS (read there only at start and when it changes).
static char s_saved_ssid[33];
static char s_saved_pass[65];
// Ethernet (a board with it): an address on it, and the cable's link.
static volatile bool s_eth_up, s_eth_link;
static esp_ip4_addr_t s_eth_ip;

// The longest the hub stays on a hotspot before it goes back to its own network by itself.
#define HOTSPOT_MAX_US (10LL * 60 * 1000 * 1000)

static void away_too_long(void *arg);

static void fill_config(wifi_config_t *cfg, const char *ssid, const char *pass)
{
    memset(cfg, 0, sizeof(*cfg));
    memcpy(cfg->sta.ssid, ssid, strnlen(ssid, sizeof(cfg->sta.ssid)));
    memcpy(cfg->sta.password, pass, strnlen(pass, sizeof(cfg->sta.password)));
    cfg->sta.scan_method = WIFI_ALL_CHANNEL_SCAN;
    cfg->sta.sort_method = WIFI_CONNECT_AP_BY_SIGNAL;
    cfg->sta.threshold.authmode = pass[0] ? WIFI_AUTH_WPA_PSK : WIFI_AUTH_OPEN;
    snprintf(s_ssid, sizeof(s_ssid), "%s", ssid);
}

/** Reads the saved network into `cfg`. False when there isn't one. */
static bool load_wifi(wifi_config_t *cfg)
{
    nvs_handle_t h;
    s_saved_ssid[0] = s_saved_pass[0] = 0;
    if (nvs_open(NVS_NS, NVS_READONLY, &h) != ESP_OK) return false;
    char ssid[33] = "", pass[65] = "";
    size_t n = sizeof(ssid);
    bool ok = nvs_get_str(h, "ssid", ssid, &n) == ESP_OK && ssid[0];
    n = sizeof(pass);
    if (ok && nvs_get_str(h, "pass", pass, &n) != ESP_OK) pass[0] = 0;
    nvs_close(h);
    if (!ok) return false;
    fill_config(cfg, ssid, pass);
    snprintf(s_saved_ssid, sizeof(s_saved_ssid), "%s", ssid);
    snprintf(s_saved_pass, sizeof(s_saved_pass), "%s", pass);
    memset(pass, 0, sizeof(pass));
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

/**
 * The hub's name on the network (brewhooker.local) and its web app's address, as a Pi announces them (avahi). The
 * name is only taken when nothing else answers to it (a Pi hub, say): otherwise the hub takes `<name>-esp`, then
 * `<name>-esp-2`... so it never takes a name from another device.
 */
static char s_name[64];
static char s_asked[48];

static bool name_taken(const char *name)
{
    // Asked twice: one answer missed (just after joining the network, say) mustn't let it take another device's name.
    for (int i = 0; i < 2; i++) {
        esp_ip4_addr_t addr = {0};
        esp_err_t e = mdns_query_a(name, 2000, &addr);
        if (e == ESP_OK && addr.addr != 0 && addr.addr != s_ip.addr && addr.addr != s_eth_ip.addr) return true;
    }
    return false;
}

static void mdns_start(void)
{
    static bool up;
    if (up) return;
    if (mdns_init() != ESP_OK) return;
    char want[48];
    net_get_name(want, sizeof(want));
    snprintf(s_asked, sizeof(s_asked), "%s", want);
    snprintf(s_name, sizeof(s_name), "%s", want);
    for (int i = 1; i < 10 && name_taken(s_name); i++) {
        ESP_LOGW(TAG, "%s.local is taken on this network", s_name);
        if (i == 1) snprintf(s_name, sizeof(s_name), "%s-esp", want);
        else snprintf(s_name, sizeof(s_name), "%s-esp-%d", want, i);
    }
    mdns_hostname_set(s_name);
    mdns_instance_name_set("RaptHooker");
    mdns_service_add("RaptHooker", "_http", "_tcp", 80, NULL, 0);
    ESP_LOGI(TAG, "on the network as %s.local", s_name);
    up = true;
}

// The name saved, read from NVS once (at start, from net_start): the JavaScript engine asks for it, and its stack is in
// PSRAM, which reading the flash can take away for a moment.
static char s_want[48];
// The board's default name (also its DHCP hostname), decided on its first start with this firmware and kept.
static char s_default[16] = HOSTNAME;

static bool has_str(nvs_handle_t h, const char *key)
{
    size_t n = 0;
    return nvs_get_str(h, key, NULL, &n) == ESP_OK;
}

/** Reads the board's default name, or decides it: the old one if it has Wi-Fi or a name saved from before. */
static void load_default(void)
{
    nvs_handle_t h;
    if (nvs_open(NVS_NS, NVS_READWRITE, &h) != ESP_OK) return;
    size_t n = sizeof(s_default);
    if (nvs_get_str(h, "default", s_default, &n) != ESP_OK || !s_default[0]) {
        bool before = has_str(h, "ssid") || has_str(h, "ssid_old") || has_str(h, "name");
        snprintf(s_default, sizeof(s_default), "%s", before ? OLD_HOSTNAME : HOSTNAME);
        if (nvs_set_str(h, "default", s_default) == ESP_OK) nvs_commit(h);
    }
    nvs_close(h);
}

void net_get_name(char *out, size_t len)
{
    if (!s_want[0]) {
        nvs_handle_t h;
        if (nvs_open(NVS_NS, NVS_READONLY, &h) == ESP_OK) {
            size_t n = sizeof(s_want);
            if (nvs_get_str(h, "name", s_want, &n) != ESP_OK) s_want[0] = 0;
            nvs_close(h);
        }
        if (!s_want[0]) snprintf(s_want, sizeof(s_want), "%s", s_default);
    }
    snprintf(out, len, "%s", s_want);
}

const char *net_current_name(void) { return s_name; }

const char *net_asked_name(void) { return s_asked; }

const char *net_radio_firmware(void) { return s_cp_fw; }

bool net_is_configured(void) { return s_configured; }

void net_ssid(char *out, size_t len) { snprintf(out, len, "%s", s_configured ? s_ssid : ""); }

int net_rssi(void)
{
    wifi_ap_record_t ap;
    return s_connected && esp_wifi_sta_get_ap_info(&ap) == ESP_OK ? ap.rssi : 0;
}

/**
 * Scans (a few seconds) and gives every access point seen, in `*out` (free it). -1 when it couldn't. `only_24`: 2.4 GHz
 * only (a C5 takes far longer over both bands, off its network meanwhile).
 */
static int scan_records(wifi_ap_record_t **out, bool only_24)
{
    // Scanning fails while it's trying to join a network: stop trying meanwhile.
    s_scanning = true;
    esp_timer_stop(s_retry);
    if (!s_connected) esp_wifi_disconnect();
    wifi_scan_config_t cfg = {.show_hidden = false};
    // Bit 0: none of the band's channels.
    if (only_24 && !strcmp(c6_chip_name(), "ESP32-C5")) cfg.channel_bitmap.ghz_5_channels = 1;
    esp_err_t e = esp_wifi_scan_start(&cfg, true);
    uint16_t n = 0;
    wifi_ap_record_t *aps = NULL;
    if (e == ESP_OK && esp_wifi_scan_get_ap_num(&n) == ESP_OK && n) {
        aps = calloc(n, sizeof(*aps));
        if (!aps || esp_wifi_scan_get_ap_records(&n, aps) != ESP_OK) n = 0;
    }
    s_scanning = false;
    if (!s_connected && s_configured && !s_held) esp_wifi_connect();
    if (e != ESP_OK) {
        free(aps);
        ESP_LOGW(TAG, "couldn't look for networks: %s", esp_err_to_name(e));
        return -1;
    }
    *out = aps;
    return n;
}

static void ap_of(net_ap_t *ap, const wifi_ap_record_t *r)
{
    snprintf(ap->ssid, sizeof(ap->ssid), "%s", (const char *)r->ssid);
    ap->rssi = r->rssi;
    ap->secure = r->authmode != WIFI_AUTH_OPEN;
    ap->channel = r->primary;
    memcpy(ap->bssid, r->bssid, sizeof(ap->bssid));
}

static void strongest_first(net_ap_t *out, int count)
{
    for (int a = 1; a < count; a++) {
        net_ap_t key = out[a];
        int b = a - 1;
        while (b >= 0 && out[b].rssi < key.rssi) {
            out[b + 1] = out[b];
            b--;
        }
        out[b + 1] = key;
    }
}

int net_scan(net_ap_t *out, int max)
{
    wifi_ap_record_t *aps = NULL;
    int n = scan_records(&aps, false);
    if (n < 0) return -1;
    int count = 0;
    for (int i = 0; i < n; i++) {
        const char *ssid = (const char *)aps[i].ssid;
        if (!ssid[0]) continue;
        int j = 0;
        while (j < count && strcmp(out[j].ssid, ssid)) j++;
        if (j < count) {
            if (aps[i].rssi > out[j].rssi) ap_of(&out[j], &aps[i]);
            continue;
        }
        if (count == max) continue;
        ap_of(&out[count++], &aps[i]);
    }
    free(aps);
    strongest_first(out, count);
    return count;
}

int net_scan_devices(net_ap_t *out, int max)
{
    wifi_ap_record_t *aps = NULL;
    int n = scan_records(&aps, true);
    if (n < 0) return -1;
    int count = 0;
    for (int i = 0; i < n && count < max; i++)
        if (aps[i].ssid[0]) ap_of(&out[count++], &aps[i]);
    free(aps);
    strongest_first(out, count);
    return count;
}

void net_lookup(const char *name, int ms, char *out, size_t len)
{
    esp_ip4_addr_t addr = {0};
    out[0] = 0;
    if (mdns_query_a(name, ms, &addr) == ESP_OK && addr.addr) snprintf(out, len, IPSTR, IP2STR(&addr));
}

static void mdns_task(void *arg)
{
    mdns_start();
    vTaskDelete(NULL);
}

esp_err_t net_set_name(const char *name)
{
    size_t len = strlen(name);
    if (len < 1 || len > 40 || name[0] == '-' || name[len - 1] == '-') return ESP_ERR_INVALID_ARG;
    for (size_t i = 0; i < len; i++) {
        char c = name[i];
        if (!((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-')) return ESP_ERR_INVALID_ARG;
    }
    nvs_handle_t h;
    esp_err_t e = nvs_open(NVS_NS, NVS_READWRITE, &h);
    if (e != ESP_OK) return e;
    e = nvs_set_str(h, "name", name);
    if (e == ESP_OK) e = nvs_commit(h);
    nvs_close(h);
    if (e == ESP_OK) snprintf(s_want, sizeof(s_want), "%s", name);
    return e;
}

const char *net_reason_text(int reason)
{
    switch (reason) {
    case WIFI_REASON_4WAY_HANDSHAKE_TIMEOUT:
    case WIFI_REASON_HANDSHAKE_TIMEOUT:
    case WIFI_REASON_AUTH_FAIL:
    case WIFI_REASON_MIC_FAILURE:
        return "the password looks wrong";
    case WIFI_REASON_NO_AP_FOUND:
        return strcmp(c6_chip_name(), "ESP32-C5") ? "the network wasn't found (out of range, switched off, or 5 GHz only)"
                                                  : "the network wasn't found (out of range or switched off)";
    case WIFI_REASON_NO_AP_FOUND_W_COMPATIBLE_SECURITY:
    case WIFI_REASON_NO_AP_FOUND_IN_AUTHMODE_THRESHOLD:
        return "the network's security isn't one the hub can use";
    case WIFI_REASON_NO_AP_FOUND_IN_RSSI_THRESHOLD:
        return "the network's signal is too weak";
    case WIFI_REASON_BEACON_TIMEOUT:
        return "the signal was lost";
    case WIFI_REASON_ASSOC_TOOMANY:
        return "the router has too many devices on it";
    case WIFI_REASON_AUTH_EXPIRE:
        // What a wrong password on a WPA3 network ends in, as well as a weak signal.
        return "the router didn't let it in (is the password right?)";
    case WIFI_REASON_CONNECTION_FAIL:
    case WIFI_REASON_ASSOC_EXPIRE:
        return "the router didn't answer";
    default:
        return "the router turned it away";
    }
}

int net_last_failure(void) { return s_last_reason; }

/** On a network (either): the clock, and the hub's name on it. */
static void on_network(void)
{
    sntp_start();
    // Checking the name is free takes a moment: not on the event loop.
    static bool named;
    if (!named) named = xTaskCreate(mdns_task, "mdns-name", 4096, NULL, 4, NULL) == pdPASS;
}

static void retry(void *arg)
{
    if (!s_connected && s_configured && !s_held) esp_wifi_connect();
}

/** Points the Wi-Fi at `wc`. It leaves whatever it's on or still joining first: the C6 won't change it mid-join. */
static esp_err_t set_sta(wifi_config_t *wc)
{
    s_retry_ms = 1000;
    esp_timer_stop(s_retry);
    esp_wifi_disconnect();
    s_connected = false;
    esp_err_t e = esp_wifi_set_config(WIFI_IF_STA, wc);
    for (int i = 0; e == ESP_ERR_WIFI_STATE && i < 10; i++) {
        vTaskDelay(pdMS_TO_TICKS(100));
        e = esp_wifi_set_config(WIFI_IF_STA, wc);
    }
    if (e != ESP_OK) ESP_LOGW(TAG, "couldn't point the Wi-Fi at another network: %s", esp_err_to_name(e));
    return e;
}

static void on_event(void *arg, esp_event_base_t base, int32_t id, void *data)
{
    if (base == WIFI_EVENT && id == WIFI_EVENT_STA_START) {
        if (s_configured && !s_held) esp_wifi_connect();
    } else if (base == WIFI_EVENT && id == WIFI_EVENT_STA_CONNECTED) {
        // A join that was on its way when it was held (net_hold_wifi).
        if (s_held && !s_hotspot) esp_wifi_disconnect();
    } else if (base == WIFI_EVENT && id == WIFI_EVENT_STA_DISCONNECTED) {
        const wifi_event_sta_disconnected_t *e = data;
        // Not when it left on purpose (to try another network): that's no reason the network gave.
        bool left = e->reason == WIFI_REASON_ASSOC_LEAVE || e->reason == WIFI_REASON_STA_LEAVING;
        if (!left) s_last_reason = e->reason;
        if (s_connected) ESP_LOGW(TAG, "lost the Wi-Fi: %s (reason %d)", net_reason_text(e->reason), e->reason);
        else if (!left && s_configured && !s_scanning && !s_held)
            ESP_LOGW(TAG, "couldn't join %s: %s (reason %d); trying again in %lu s", s_ssid, net_reason_text(e->reason), e->reason,
                     (unsigned long)(s_retry_ms / 1000));
        s_connected = false;
        if (s_configured && !s_scanning && !s_held) {
            esp_timer_stop(s_retry);
            esp_timer_start_once(s_retry, (uint64_t)s_retry_ms * 1000);
            s_retry_ms = s_retry_ms * 2 > RETRY_MAX_MS ? RETRY_MAX_MS : s_retry_ms * 2;
        }
    } else if (base == IP_EVENT && id == IP_EVENT_STA_GOT_IP) {
        const ip_event_got_ip_t *e = data;
        if (s_held && !s_hotspot) {
            esp_wifi_disconnect();
            return;
        }
        s_ip = e->ip_info.ip;
        s_connected = true;
        s_retry_ms = 1000;
        s_last_reason = 0;
        ESP_LOGI(TAG, "on %s as " IPSTR, s_ssid, IP2STR(&s_ip));
        on_network();
    }
}

// ---------------------------------------------------------------- Ethernet (a board with it)

#if CONFIG_RH_HAS_ETHERNET
static esp_netif_t *s_eth;
static esp_eth_handle_t s_eth_handle;

static void on_eth(void *arg, esp_event_base_t base, int32_t id, void *data)
{
    if (base == ETH_EVENT && id == ETHERNET_EVENT_CONNECTED) {
        s_eth_link = true;
        ESP_LOGI(TAG, "Ethernet cable in");
    } else if (base == ETH_EVENT && id == ETHERNET_EVENT_DISCONNECTED) {
        if (s_eth_link) ESP_LOGW(TAG, "Ethernet cable out");
        s_eth_link = false;
        s_eth_up = false;
    } else if (base == IP_EVENT && id == IP_EVENT_ETH_GOT_IP) {
        const ip_event_got_ip_t *e = data;
        s_eth_ip = e->ip_info.ip;
        s_eth_up = true;
        ESP_LOGI(TAG, "on Ethernet as " IPSTR, IP2STR(&s_eth_ip));
        on_network();
    } else if (base == IP_EVENT && id == IP_EVENT_ETH_LOST_IP) {
        s_eth_up = false;
    }
}

/** The board's Ethernet port: with a cable in, that's the network, whatever the Wi-Fi does. */
static esp_err_t eth_start(void)
{
    eth_esp32_emac_config_t emac = ETH_ESP32_EMAC_DEFAULT_CONFIG();
    emac.smi_gpio.mdc_num = BOARD_ETH_MDC;
    emac.smi_gpio.mdio_num = BOARD_ETH_MDIO;
    emac.interface = EMAC_DATA_INTERFACE_RMII;
    emac.clock_config.rmii.clock_mode = EMAC_CLK_EXT_IN;
    emac.clock_config.rmii.clock_gpio = (emac_rmii_clock_gpio_t)BOARD_ETH_CLK_IN;
    emac.emac_dataif_gpio.rmii.tx_en_num = BOARD_ETH_TX_EN;
    emac.emac_dataif_gpio.rmii.txd0_num = BOARD_ETH_TXD0;
    emac.emac_dataif_gpio.rmii.txd1_num = BOARD_ETH_TXD1;
    emac.emac_dataif_gpio.rmii.crs_dv_num = BOARD_ETH_CRS_DV;
    emac.emac_dataif_gpio.rmii.rxd0_num = BOARD_ETH_RXD0;
    emac.emac_dataif_gpio.rmii.rxd1_num = BOARD_ETH_RXD1;
    eth_mac_config_t mac_cfg = ETH_MAC_DEFAULT_CONFIG();
    eth_phy_config_t phy_cfg = ETH_PHY_DEFAULT_CONFIG();
    phy_cfg.phy_addr = BOARD_ETH_PHY_ADDR;
    phy_cfg.reset_gpio_num = BOARD_ETH_PHY_RESET;
    esp_eth_mac_t *mac = esp_eth_mac_new_esp32(&emac, &mac_cfg);
    esp_eth_phy_t *phy = esp_eth_phy_new_ip101(&phy_cfg);
    esp_eth_config_t cfg = ETH_DEFAULT_CONFIG(mac, phy);
    esp_err_t e = mac && phy ? esp_eth_driver_install(&cfg, &s_eth_handle) : ESP_ERR_NO_MEM;
    if (e != ESP_OK) {
        if (mac) mac->del(mac);
        if (phy) phy->del(phy);
        return e;
    }
    // The cable first: the way out stays on it while the Wi-Fi's up too (or on a device's hotspot, setting it up).
    esp_netif_inherent_config_t base = ESP_NETIF_INHERENT_DEFAULT_ETH();
    base.route_prio = 150;
    esp_netif_config_t ncfg = {.base = &base, .stack = ESP_NETIF_NETSTACK_DEFAULT_ETH};
    s_eth = esp_netif_new(&ncfg);
    if (!s_eth) return ESP_ERR_NO_MEM;
    ESP_RETURN_ON_ERROR(esp_netif_attach(s_eth, esp_eth_new_netif_glue(s_eth_handle)), TAG, "Ethernet's netif");
    esp_netif_set_hostname(s_eth, s_default);
    ESP_RETURN_ON_ERROR(esp_event_handler_register(ETH_EVENT, ESP_EVENT_ANY_ID, on_eth, NULL), TAG, "events");
    ESP_RETURN_ON_ERROR(esp_event_handler_register(IP_EVENT, IP_EVENT_ETH_GOT_IP, on_eth, NULL), TAG, "events");
    ESP_RETURN_ON_ERROR(esp_event_handler_register(IP_EVENT, IP_EVENT_ETH_LOST_IP, on_eth, NULL), TAG, "events");
    return esp_eth_start(s_eth_handle);
}

void net_describe_ethernet(char *out, size_t len)
{
    if (!s_eth_handle) {
        snprintf(out, len, "didn't start");
        return;
    }
    if (!s_eth_link) {
        snprintf(out, len, "no cable");
        return;
    }
    eth_speed_t speed = ETH_SPEED_100M;
    eth_duplex_t duplex = ETH_DUPLEX_FULL;
    esp_eth_ioctl(s_eth_handle, ETH_CMD_G_SPEED, &speed);
    esp_eth_ioctl(s_eth_handle, ETH_CMD_G_DUPLEX_MODE, &duplex);
    char ip[16] = "no address yet";
    if (s_eth_up) snprintf(ip, sizeof(ip), IPSTR, IP2STR(&s_eth_ip));
    snprintf(out, len, "%s, %s Mbit/s %s duplex", ip, speed == ETH_SPEED_100M ? "100" : "10", duplex == ETH_DUPLEX_FULL ? "full" : "half");
}
#endif

bool net_ethernet(void) { return s_eth_up; }

esp_err_t net_start(void)
{
    esp_err_t e = esp_netif_init();
    if (e != ESP_OK && e != ESP_ERR_INVALID_STATE) return e;
    e = esp_event_loop_create_default();
    if (e != ESP_OK && e != ESP_ERR_INVALID_STATE) return e;
    s_sta = esp_netif_create_default_wifi_sta();
    // Read now, from this task, so later asks don't touch the flash (net_get_name).
    load_default();
    char name[48];
    net_get_name(name, sizeof(name));
    esp_netif_set_hostname(s_sta, s_default);
#if CONFIG_RH_HAS_ETHERNET
    // First: the cable works whatever the ESP32-C6 does.
    e = eth_start();
    if (e != ESP_OK) ESP_LOGE(TAG, "Ethernet didn't start: %s", esp_err_to_name(e));
#endif
    const esp_timer_create_args_t t = {.callback = retry, .name = "wifi-retry"};
    ESP_RETURN_ON_ERROR(esp_timer_create(&t, &s_retry), TAG, "retry timer");
    const esp_timer_create_args_t away = {.callback = away_too_long, .name = "wifi-hotspot"};
    ESP_RETURN_ON_ERROR(esp_timer_create(&away, &s_away), TAG, "hotspot timer");

    // Whether a network's saved, whatever the ESP32-C6 does: a hub whose Wi-Fi doesn't start isn't a new one, so its
    // screen doesn't start the set-up again (setup_needed).
    wifi_config_t wc;
    s_configured = load_wifi(&wc);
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
        ESP_LOGI(TAG, "the %s runs ESP-Hosted %s", c6_chip_name(), s_cp_fw);
    }
    // Restarts the board when it updates the C6.
    c6_update_if_older();
    ESP_RETURN_ON_ERROR(esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID, on_event, NULL), TAG, "events");
    ESP_RETURN_ON_ERROR(esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP, on_event, NULL), TAG, "events");
    esp_wifi_set_storage(WIFI_STORAGE_RAM);
    ESP_RETURN_ON_ERROR(esp_wifi_set_mode(WIFI_MODE_STA), TAG, "station mode");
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
    s_hotspot = false;
    s_held = false;
    esp_timer_stop(s_away);
    s_configured = load_wifi(&wc);
    ESP_RETURN_ON_ERROR(set_sta(&wc), TAG, "Wi-Fi config");
    return esp_wifi_connect();
}

void net_hold_wifi(bool hold)
{
    if (s_held == hold) return;
    s_held = hold;
    if (hold) {
        esp_timer_stop(s_retry);
        bool was = s_connected;
        s_connected = false;
        esp_wifi_disconnect();
        if (was) ESP_LOGI(TAG, "off %s for now", s_ssid);
    } else if (s_configured && !s_connected) {
        esp_wifi_connect();
    }
}

bool net_connected(void) { return s_connected || s_eth_up; }

bool net_wifi_connected(void) { return s_connected; }

/** Copies one NVS string from `from` to `to` (removing `from`). */
static esp_err_t move_str(nvs_handle_t h, const char *from, const char *to)
{
    char v[65];
    size_t n = sizeof(v);
    esp_err_t e = nvs_get_str(h, from, v, &n);
    if (e == ESP_OK) e = nvs_set_str(h, to, v);
    if (e == ESP_OK) e = nvs_erase_key(h, from);
    memset(v, 0, sizeof(v));
    return e;
}

esp_err_t net_forget_wifi(void)
{
    nvs_handle_t h;
    ESP_RETURN_ON_ERROR(nvs_open(NVS_NS, NVS_READWRITE, &h), TAG, "settings");
    esp_err_t e = move_str(h, "ssid", "ssid_old");
    if (e == ESP_OK) {
        e = move_str(h, "pass", "pass_old");
        if (e == ESP_ERR_NVS_NOT_FOUND) e = ESP_OK;
    }
    if (e == ESP_OK) e = nvs_commit(h);
    nvs_close(h);
    if (e == ESP_OK) {
        s_configured = false;
        s_saved_ssid[0] = s_saved_pass[0] = 0;
    }
    return e;
}

esp_err_t net_restore_wifi(void)
{
    nvs_handle_t h;
    ESP_RETURN_ON_ERROR(nvs_open(NVS_NS, NVS_READONLY, &h), TAG, "settings");
    char ssid[33] = "", pass[65] = "";
    size_t n = sizeof(ssid);
    esp_err_t e = nvs_get_str(h, "ssid_old", ssid, &n);
    n = sizeof(pass);
    if (e == ESP_OK && nvs_get_str(h, "pass_old", pass, &n) != ESP_OK) pass[0] = 0;
    nvs_close(h);
    if (e == ESP_OK) e = net_try_wifi(ssid, pass, 25000);
    memset(pass, 0, sizeof(pass));
    return e;
}

esp_err_t net_try_wifi(const char *ssid, const char *password, int timeout_ms)
{
    if (!password) password = "";
    if (!ssid || !ssid[0] || strlen(ssid) > 32 || strlen(password) > 64) return ESP_ERR_INVALID_ARG;
    wifi_config_t wc;
    fill_config(&wc, ssid, password);
    s_hotspot = false;
    s_held = false;
    esp_timer_stop(s_away);
    s_configured = true;
    s_last_reason = 0;
    esp_err_t e = set_sta(&wc);
    if (e == ESP_OK) esp_wifi_connect();
    for (int ms = 0; e == ESP_OK && !s_connected && ms < timeout_ms; ms += 250) vTaskDelay(pdMS_TO_TICKS(250));
    if (e == ESP_OK && s_connected) {
        nvs_handle_t h;
        e = nvs_open(NVS_NS, NVS_READWRITE, &h);
        if (e == ESP_OK) {
            e = nvs_set_str(h, "ssid", ssid);
            if (e == ESP_OK) e = nvs_set_str(h, "pass", password);
            if (e == ESP_OK) e = nvs_commit(h);
            nvs_close(h);
        }
        if (e != ESP_OK) ESP_LOGW(TAG, "joined %s but couldn't save it: %s", ssid, esp_err_to_name(e));
        else {
            snprintf(s_saved_ssid, sizeof(s_saved_ssid), "%s", ssid);
            snprintf(s_saved_pass, sizeof(s_saved_pass), "%s", password);
        }
        return ESP_OK;
    }
    // Back to the network that was saved (if any): a mistyped password mustn't lose the one that works.
    ESP_LOGW(TAG, "couldn't join %s; back to the saved network", ssid);
    wifi_config_t old;
    s_configured = load_wifi(&old);
    if (s_configured && set_sta(&old) == ESP_OK) esp_wifi_connect();
    if (!s_configured) {
        esp_timer_stop(s_retry);
        esp_wifi_disconnect();
        s_ssid[0] = 0;
    }
    return ESP_ERR_TIMEOUT;
}

bool net_time_synced(void) { return s_synced; }

/** Joins `wc` and waits up to `timeout_ms` for an address on it. */
static esp_err_t join_and_wait(const wifi_config_t *wc, int timeout_ms)
{
    wifi_config_t c = *wc;
    esp_err_t e = set_sta(&c);
    if (e != ESP_OK) return e;
    // An error here (already on its way) still ends in an address or a retry.
    esp_wifi_connect();
    for (int ms = 0; !s_connected && ms < timeout_ms; ms += 250) vTaskDelay(pdMS_TO_TICKS(250));
    return s_connected ? ESP_OK : ESP_ERR_TIMEOUT;
}

/** Back to the saved network (none: off any network). Waits up to `timeout_ms` when it's more than 0. */
static esp_err_t back_home(int timeout_ms)
{
    s_hotspot = false;
    esp_timer_stop(s_away);
    if (!s_saved_ssid[0]) {
        s_configured = false;
        s_ssid[0] = 0;
        esp_timer_stop(s_retry);
        esp_wifi_disconnect();
        return ESP_OK;
    }
    wifi_config_t wc;
    fill_config(&wc, s_saved_ssid, s_saved_pass);
    s_configured = true;
    ESP_LOGI(TAG, "back to %s", s_saved_ssid);
    if (timeout_ms > 0) return join_and_wait(&wc, timeout_ms);
    if (set_sta(&wc) == ESP_OK) esp_wifi_connect();
    return ESP_OK;
}

static void away_too_long(void *arg)
{
    if (!s_hotspot) return;
    ESP_LOGW(TAG, "on %s's hotspot for too long: back to the hub's own network", s_ssid);
    back_home(0);
}

esp_err_t net_join_hotspot(const char *ssid, int timeout_ms)
{
    if (!ssid || !ssid[0] || strlen(ssid) > 32) return ESP_ERR_INVALID_ARG;
    if (!s_hotspot) ESP_LOGI(TAG, "leaving %s for the hotspot %s", s_configured ? s_ssid : "no network", ssid);
    s_hotspot = true;
    s_configured = true;
    esp_timer_stop(s_away);
    esp_timer_start_once(s_away, HOTSPOT_MAX_US);
    wifi_config_t wc;
    fill_config(&wc, ssid, "");
    return join_and_wait(&wc, timeout_ms);
}

esp_err_t net_leave_hotspot(int timeout_ms)
{
    if (!s_hotspot) return ESP_OK;
    return back_home(timeout_ms);
}

bool net_on_hotspot(void) { return s_hotspot; }

bool net_saved_password(const char *ssid, char *out, size_t len)
{
    if (!s_saved_ssid[0] || !s_saved_pass[0] || strcmp(ssid, s_saved_ssid)) return false;
    snprintf(out, len, "%s", s_saved_pass);
    return true;
}

int net_channel(void)
{
    wifi_ap_record_t ap;
    return s_connected && esp_wifi_sta_get_ap_info(&ap) == ESP_OK ? ap.primary : 0;
}

void net_wifi_ip(char *out, size_t len)
{
    if (!s_connected) {
        if (len) out[0] = 0;
        return;
    }
    snprintf(out, len, IPSTR, IP2STR(&s_ip));
}

void net_ip(char *out, size_t len)
{
    // The cable's first: it's there whatever the Wi-Fi's doing (on a device's hotspot, say).
    if (s_eth_up) snprintf(out, len, IPSTR, IP2STR(&s_eth_ip));
    else net_wifi_ip(out, len);
}

void net_describe(char *out, size_t len)
{
    wifi_ap_record_t ap;
    char ip[16];
    net_wifi_ip(ip, sizeof(ip));
    if (s_connected && esp_wifi_sta_get_ap_info(&ap) == ESP_OK) {
        snprintf(out, len, "%s, %s, %d dBm, channel %d, %s ESP-Hosted %s", s_ssid, ip, ap.rssi, ap.primary, c6_chip_name(),
                 s_cp_fw[0] ? s_cp_fw : "?");
    } else {
        snprintf(out, len, "%s, %s ESP-Hosted %s", s_configured ? "not connected" : "no Wi-Fi saved", c6_chip_name(),
                 s_cp_fw[0] ? s_cp_fw : "?");
    }
}

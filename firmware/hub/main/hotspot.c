/*
 * The hub's own Wi-Fi hotspot ("BrewHooker-1A2B", WPA2, with a new password each time, shown on its screen): for
 * setting a new hub up from a phone, and later (from its sheet) for changing its Wi-Fi, putting firmware on it by hand
 * and taking its logs when it can't be reached otherwise. A phone that joins is sent to the page here whatever it asks
 * for, as hotel Wi-Fi does: a DNS server answers every name with the hub, and the web server (js_http.c) hands every
 * request that comes over the hotspot to this file. The page (hotspot.html) is in the firmware, so it works whatever
 * JavaScript is doing.
 *
 * A board without a screen has nowhere to show a password, so its hotspot's password is HOTSPOT_FIXED_PASS (in its docs)
 * until it's given its own: in Settings > Hardware, or on the page here, which warns while it's the one in the docs.
 * It's kept on the card (HOTSPOT_PASS_FILE), where it can be read on a computer if it's forgotten; without the file it's
 * HOTSPOT_FIXED_PASS again. The hotspot comes on by itself (hotspot_auto): on a new board that's on no network (no
 * Ethernet cable either) after a little while, and on one that's been off its network for a long while; and goes off
 * once the hub's on a network again.
 */
#include <errno.h>
#include <stdio.h>
#include <string.h>
#include <strings.h>
#include <unistd.h>
#include "sdkconfig.h"
#include "c6.h"
#include "cJSON.h"
#include "dhcpserver/dhcpserver.h"
#include "esp_app_desc.h"
#include "esp_app_format.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_netif.h"
#include "esp_ota_ops.h"
#include "esp_random.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "hotspot.h"
#include "js_ble.h"
#include "js_http.h"
#include "js_ota.h"
#include "log_file.h"
#include "lwip/inet.h"
#include "lwip/sockets.h"
#include "net.h"
#include "setup.h"
#include "storage.h"
#include "tz.h"

static const char *TAG = "hotspot";

#define PSRAM (MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT)
/** Opened from the sheet, it goes off by itself when nobody's used it for this long. */
#define IDLE_OFF_US (15LL * 60 * 1000 * 1000)
/** After a phone has set the hub up, long enough for its page to say so. */
#define DONE_OFF_US (90LL * 1000 * 1000)
/** A board without a screen: on by itself when it's new and on no network for this long... */
#define AUTO_NEW_US (30LL * 1000 * 1000)
/** ...or has been off its network this long. */
#define AUTO_LOST_US (10LL * 60 * 1000 * 1000)
/** On an ESP32-C5, off its network: the hotspot's on this long (when no phone comes), then off this long (quiet). */
#define C5_ON_US (5LL * 60 * 1000 * 1000)
#define C5_OFF_US (25LL * 60 * 1000 * 1000)

extern const char page_start[] asm("_binary_hotspot_html_start");
extern const char page_end[] asm("_binary_hotspot_html_end");

static struct {
    volatile hotspot_state_t state;
    bool setup;
    bool automatic;  // put on by hotspot_auto, which takes it off
    char ssid[33], pass[64], network[33], error[96];
    int phones;
    esp_netif_t *ap;
    esp_timer_handle_t off;
    char join_pass[65];
    bool events;
    // When its page was last used (or it came on): on a C5, an idle phone doesn't keep it on (auto_task).
    int64_t used_us;
} H;

// ---------------------------------------------------------------- the DNS server: every name is the hub

static void dns_task(void *arg)
{
    int s = socket(AF_INET, SOCK_DGRAM, 0);
    struct sockaddr_in a = {.sin_family = AF_INET, .sin_port = htons(53), .sin_addr.s_addr = inet_addr(HOTSPOT_IP)};
    struct timeval tv = {.tv_sec = 1};
    if (s < 0 || bind(s, (struct sockaddr *)&a, sizeof(a)) != 0) {
        ESP_LOGW(TAG, "no DNS server: phones won't open the page by themselves");
        if (s >= 0) close(s);
        vTaskDelete(NULL);
        return;
    }
    setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    uint8_t buf[512];
    const uint32_t ip = inet_addr(HOTSPOT_IP);
    while (H.state != HOTSPOT_OFF) {
        struct sockaddr_in from;
        socklen_t fl = sizeof(from);
        int n = recvfrom(s, buf, sizeof(buf) - 16, 0, (struct sockaddr *)&from, &fl);
        // A query (not an answer) with a question.
        if (n < 12 || (buf[2] & 0x80) || !(buf[4] | buf[5])) continue;
        int p = 12;
        while (p < n && buf[p]) p += buf[p] + 1;
        p += 5;
        if (p > n) continue;
        bool a_record = buf[p - 4] == 0 && buf[p - 3] == 1;
        // An answer to the first question; whatever came after it (EDNS) is left off.
        buf[2] = 0x81;
        buf[3] = 0x80;
        buf[4] = 0;
        buf[5] = 1;
        buf[6] = 0;
        buf[7] = a_record;
        memset(buf + 8, 0, 4);
        if (a_record) {
            const uint8_t answer[] = {0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 30, 0, 4};
            memcpy(buf + p, answer, sizeof(answer));
            memcpy(buf + p + sizeof(answer), &ip, 4);
            p += sizeof(answer) + 4;
        }
        sendto(s, buf, p, 0, (struct sockaddr *)&from, fl);
    }
    close(s);
    vTaskDelete(NULL);
}

// ---------------------------------------------------------------- Bluetooth, on an ESP32-C5

// The ESP32-C5 (newer ESP32-P4-NANO boards) can't take a phone onto its hotspot while it listens for Bluetooth, even a
// little, and switching its Wi-Fi's mode while it listens can stop it answering altogether (ESP-IDF's coexistence: a
// SoftAP with BLE is "unstable" on the C5). The C6 has neither problem. So on a C5 Bluetooth stops before the hotspot
// comes on and starts again after it's off: see auto_task for how readings keep coming in meanwhile. Nor can a C5 take
// a phone while it's on a network, or join one with a phone on: the hotspot and the network take turns (start,
// join_task).
static struct {
    bool held;  // our hold on Bluetooth (js_ble_hold), changed only with lock taken: it has to stay paired
    SemaphoreHandle_t lock;
} Q;

static bool shares_radio(void) { return !strcmp(c6_chip_name(), "ESP32-C5"); }

static void quiet(bool on)
{
    if (!shares_radio()) return;
    if (!Q.lock && !(Q.lock = xSemaphoreCreateMutex())) return;
    xSemaphoreTake(Q.lock, portMAX_DELAY);
    if (on != Q.held) {
        Q.held = on;
        js_ble_hold(on);
        // Its Bluetooth settles before its Wi-Fi changes.
        if (on) vTaskDelay(pdMS_TO_TICKS(500));
    }
    xSemaphoreGive(Q.lock);
}

// ---------------------------------------------------------------- the hotspot

static void on_event(void *arg, esp_event_base_t base, int32_t id, void *data)
{
    if (id == WIFI_EVENT_AP_STACONNECTED) {
        H.phones++;
        if (H.state == HOTSPOT_WAITING) H.state = HOTSPOT_PHONE;
        ESP_LOGI(TAG, "a phone joined the hotspot");
    } else if (id == WIFI_EVENT_AP_STADISCONNECTED) {
        if (H.phones > 0) H.phones--;
        if (!H.phones && H.state == HOTSPOT_PHONE) H.state = HOTSPOT_WAITING;
        ESP_LOGI(TAG, "a phone left the hotspot");
    }
}

static void stop_task(void *arg)
{
    hotspot_stop();
    vTaskDelete(NULL);
}

static void off_timer(void *arg)
{
    // Not on the timer's task: it talks to the ESP32-C6.
    xTaskCreate(stop_task, "hotspot-off", 3072, NULL, 4, NULL);
}

static void stay_on(int64_t us)
{
    esp_timer_stop(H.off);
    if (us) esp_timer_start_once(H.off, us);
}

#if CONFIG_RH_HAS_SCREEN
static void make_password(char *out, size_t n)
{
    // No 0/O or 1/l: it's read off the screen and typed.
    static const char ABC[] = "abcdefghjkmnpqrstuvwxyz23456789";
    for (size_t i = 0; i + 1 < n; i++) out[i] = ABC[esp_random() % (sizeof(ABC) - 1)];
    out[n - 1] = 0;
}
#endif

static void ssid_of(char *out, size_t len)
{
    uint8_t mac[6] = {0};
    esp_wifi_get_mac(WIFI_IF_STA, mac);
    snprintf(out, len, "BrewHooker-%02X%02X", mac[4], mac[5]);
}

// ---------------------------------------------------------------- a board without a screen: its own password

#if !CONFIG_RH_HAS_SCREEN
static char s_ssid[33];
static char s_pass[64] = HOTSPOT_FIXED_PASS;
static SemaphoreHandle_t s_pass_lock;

/** One WPA2 takes, typed on a phone and in a text file: 8 to 63 printable characters, no space at either end. */
static bool password_ok(const char *p)
{
    size_t n = p ? strlen(p) : 0;
    if (n < 8 || n > 63 || p[0] == ' ' || p[n - 1] == ' ') return false;
    for (size_t i = 0; i < n; i++)
        if ((unsigned char)p[i] < 0x20 || (unsigned char)p[i] > 0x7e) return false;
    return true;
}

/** The password in the card's file: 1, or 0 when there's no file, -1 when it can't be read, -2 when it has none usable. */
static int read_password(char *out, size_t len)
{
    FILE *f = fopen(HOTSPOT_PASS_FILE, "r");
    if (!f) return errno == ENOENT ? 0 : -1;
    char line[160];
    int r = -2;
    while (r == -2 && fgets(line, sizeof(line), f)) {
        char *p = line;
        // A byte-order mark (Notepad's), then the "Password:" line, whatever its case.
        if (!memcmp(p, "\xef\xbb\xbf", 3)) p += 3;
        p += strspn(p, " \t");
        if (strncasecmp(p, "password:", 9)) continue;
        p += 9;
        p += strspn(p, " \t");
        size_t n = strcspn(p, "\r\n");
        while (n && (p[n - 1] == ' ' || p[n - 1] == '\t')) n--;
        p[n] = 0;
        if (!password_ok(p)) break;
        snprintf(out, len, "%s", p);
        r = 1;
    }
    if (ferror(f)) r = -1;
    fclose(f);
    return r;
}

static esp_err_t write_password(const char *pass)
{
    if (!storage_mounted()) return ESP_ERR_INVALID_STATE;
    static const char TMP[] = HOTSPOT_PASS_FILE ".partial";
    storage_clear(TMP);
    FILE *f = fopen(TMP, "w");
    if (!f) return ESP_FAIL;
    // For reading on any computer (so \r\n).
    fprintf(f,
            "%s is the hub's own Wi-Fi. It comes on when the hub is off its network, for a phone to set it up.\r\n\r\n"
            "Password: %s\r\n\r\n"
            "Change it in the app (Settings > Hardware) or on the hotspot's page. Without this file it's " HOTSPOT_FIXED_PASS ".\r\n",
            s_ssid, pass);
    bool ok = fflush(f) == 0 && fsync(fileno(f)) == 0;
    ok = fclose(f) == 0 && ok;
    if (!ok || storage_replace(TMP, HOTSPOT_PASS_FILE) != 0) {
        storage_unlink(TMP);
        return ESP_FAIL;
    }
    return ESP_OK;
}

/** At the start: the card's password, or HOTSPOT_FIXED_PASS (written down, when there's no file or nothing usable in it). */
static void load_password(void)
{
    char p[64];
    int r = storage_mounted() ? read_password(p, sizeof(p)) : -1;
    if (r == 1) {
        snprintf(s_pass, sizeof(s_pass), "%s", p);
        return;
    }
    snprintf(s_pass, sizeof(s_pass), "%s", HOTSPOT_FIXED_PASS);
    if (r == -1 && storage_mounted()) ESP_LOGW(TAG, HOTSPOT_PASS_FILE " can't be read: the hotspot's password is " HOTSPOT_FIXED_PASS " for now");
    if (r == -2) ESP_LOGW(TAG, HOTSPOT_PASS_FILE " has no password the hotspot can use (8 to 63 characters): it's " HOTSPOT_FIXED_PASS);
    if (r == 0 || r == -2) write_password(s_pass);
}

/** The hotspot, on: back with its new password, a moment from now (once whoever changed it has heard). */
static void repass_task(void *arg)
{
    vTaskDelay(pdMS_TO_TICKS(2000));
    wifi_config_t ap;
    if (H.state != HOTSPOT_OFF && esp_wifi_get_config(WIFI_IF_AP, &ap) == ESP_OK) {
        xSemaphoreTake(s_pass_lock, portMAX_DELAY);
        snprintf(H.pass, sizeof(H.pass), "%s", s_pass);
        xSemaphoreGive(s_pass_lock);
        memset(ap.ap.password, 0, sizeof(ap.ap.password));
        memcpy(ap.ap.password, H.pass, strlen(H.pass));
        esp_err_t e = esp_wifi_set_config(WIFI_IF_AP, &ap);
        if (e == ESP_OK) ESP_LOGI(TAG, "%s has its new password", H.ssid);
        else ESP_LOGW(TAG, "%s keeps its old password until it next comes on: %s", H.ssid, esp_err_to_name(e));
    }
    vTaskDelete(NULL);
}
#endif

const char *hotspot_ssid(void)
{
#if CONFIG_RH_HAS_SCREEN
    return "";
#else
    return s_ssid;
#endif
}

bool hotspot_password_default(void)
{
#if CONFIG_RH_HAS_SCREEN
    return false;
#else
    return !strcmp(s_pass, HOTSPOT_FIXED_PASS);
#endif
}

esp_err_t hotspot_set_password(const char *password)
{
#if CONFIG_RH_HAS_SCREEN
    return ESP_ERR_NOT_SUPPORTED;
#else
    if (!password_ok(password)) return ESP_ERR_INVALID_ARG;
    if (!s_pass_lock) return ESP_ERR_INVALID_STATE;
    xSemaphoreTake(s_pass_lock, portMAX_DELAY);
    esp_err_t e = write_password(password);
    if (e == ESP_OK) snprintf(s_pass, sizeof(s_pass), "%s", password);
    xSemaphoreGive(s_pass_lock);
    if (e != ESP_OK) return e;
    ESP_LOGI(TAG, "the hotspot has a new password (in " HOTSPOT_PASS_FILE ")");
    if (H.state != HOTSPOT_OFF && xTaskCreate(repass_task, "hotspot-pass", 3072, NULL, 4, NULL) != pdPASS)
        ESP_LOGW(TAG, "the hotspot keeps its old password until it next comes on");
    return ESP_OK;
#endif
}

static esp_err_t start(bool setup, bool automatic)
{
    if (H.state != HOTSPOT_OFF) {
        H.setup = setup;
        H.automatic = H.automatic && automatic;
        stay_on(setup || H.automatic ? 0 : IDLE_OFF_US);
        return ESP_OK;
    }
    if (!H.off) {
        const esp_timer_create_args_t t = {.callback = off_timer, .name = "hotspot"};
        if (esp_timer_create(&t, &H.off) != ESP_OK) return ESP_ERR_NO_MEM;
    }
    if (!H.ap) {
        H.ap = esp_netif_create_default_wifi_ap();
        if (!H.ap) return ESP_FAIL;
    }
    if (!H.events) {
        esp_event_handler_register(WIFI_EVENT, WIFI_EVENT_AP_STACONNECTED, on_event, NULL);
        esp_event_handler_register(WIFI_EVENT, WIFI_EVENT_AP_STADISCONNECTED, on_event, NULL);
        H.events = true;
    }
    ssid_of(H.ssid, sizeof(H.ssid));
#if CONFIG_RH_HAS_SCREEN
    make_password(H.pass, 11);
#else
    // (The console can start it before hotspot_auto has read the card: it's HOTSPOT_FIXED_PASS then.)
    if (s_pass_lock) xSemaphoreTake(s_pass_lock, portMAX_DELAY);
    snprintf(H.pass, sizeof(H.pass), "%s", s_pass);
    if (s_pass_lock) xSemaphoreGive(s_pass_lock);
#endif
    H.setup = setup;
    H.automatic = automatic;
    H.phones = 0;
    H.used_us = esp_timer_get_time();
    H.network[0] = H.error[0] = 0;

    // Phones are told the hub is their DNS server, and where the page is (RFC 8910).
    esp_netif_dhcps_stop(H.ap);
    esp_netif_dns_info_t dns = {.ip.type = ESP_IPADDR_TYPE_V4};
    dns.ip.u_addr.ip4.addr = inet_addr(HOTSPOT_IP);
    esp_netif_set_dns_info(H.ap, ESP_NETIF_DNS_MAIN, &dns);
    uint8_t offer = OFFER_DNS;
    esp_netif_dhcps_option(H.ap, ESP_NETIF_OP_SET, ESP_NETIF_DOMAIN_NAME_SERVER, &offer, sizeof(offer));
    static const char URI[] = "http://" HOTSPOT_IP "/";
    esp_netif_dhcps_option(H.ap, ESP_NETIF_OP_SET, ESP_NETIF_CAPTIVEPORTAL_URI, (void *)URI, sizeof(URI) - 1);
    esp_netif_dhcps_start(H.ap);

    wifi_config_t ap = {0};
    memcpy(ap.ap.ssid, H.ssid, strlen(H.ssid));
    ap.ap.ssid_len = strlen(H.ssid);
    memcpy(ap.ap.password, H.pass, strlen(H.pass));
    ap.ap.authmode = WIFI_AUTH_WPA2_PSK;
    ap.ap.max_connection = 4;
    // On the hub's network's channel, which a hotspot beside it has to share. A C5 leaves its network meanwhile: it
    // can't take a phone while it's on one (see join_task).
    bool c5 = shares_radio();
    ap.ap.channel = net_channel() && !c5 ? net_channel() : 6;
    // On a C5, Bluetooth stops first (quiet).
    quiet(true);
    if (c5) net_hold_wifi(true);
    esp_err_t e = esp_wifi_set_mode(WIFI_MODE_APSTA);
    if (e == ESP_OK) e = esp_wifi_set_config(WIFI_IF_AP, &ap);
    if (e != ESP_OK) {
        ESP_LOGE(TAG, "the hotspot didn't start: %s", esp_err_to_name(e));
        esp_wifi_set_mode(WIFI_MODE_STA);
        quiet(false);
        if (c5) net_hold_wifi(false);
        return e;
    }
    H.state = HOTSPOT_WAITING;
    if (xTaskCreate(dns_task, "hotspot-dns", 3072, NULL, 4, NULL) != pdPASS) ESP_LOGW(TAG, "no DNS server");
    e = js_http_start();
    if (e != ESP_OK) ESP_LOGW(TAG, "the web server didn't start: %s", esp_err_to_name(e));
    stay_on(setup || automatic ? 0 : IDLE_OFF_US);
    ESP_LOGI(TAG, "%s is on, for %s", H.ssid, setup ? "setting the hub up" : "firmware, logs and Wi-Fi");
    return ESP_OK;
}

esp_err_t hotspot_start(bool setup) { return start(setup, false); }

void hotspot_stop(void)
{
    if (H.state == HOTSPOT_OFF) return;
    H.state = HOTSPOT_OFF;
    H.automatic = false;
    esp_timer_stop(H.off);
    esp_wifi_set_mode(WIFI_MODE_STA);
    // After the mode's changed (quiet).
    quiet(false);
    if (shares_radio()) net_hold_wifi(false);
    ESP_LOGI(TAG, "%s is off", H.ssid);
}

void hotspot_info(hotspot_info_t *out)
{
    out->state = H.state;
    out->setup = H.setup;
    snprintf(out->ssid, sizeof(out->ssid), "%s", H.ssid);
    snprintf(out->pass, sizeof(out->pass), "%s", H.pass);
    snprintf(out->network, sizeof(out->network), "%s", H.network);
    snprintf(out->error, sizeof(out->error), "%s", H.error);
}

// ---------------------------------------------------------------- joining the network the phone picked

static void join_task(void *arg)
{
    // A C5 can't join a network while a phone's on its hotspot, nor take a phone while it's on one: the hotspot's off
    // while it joins, and back if it couldn't, off the network again (quiet keeps Bluetooth stopped meanwhile).
    bool c5 = shares_radio();
    wifi_config_t ap;
    if (c5 && esp_wifi_get_config(WIFI_IF_AP, &ap) == ESP_OK) {
        // Once the page has heard it's joining, and where the hub will be.
        vTaskDelay(pdMS_TO_TICKS(2000));
        esp_wifi_set_mode(WIFI_MODE_STA);
        // Off with it, whether or not each phone's leaving was heard.
        H.phones = 0;
    } else {
        c5 = false;
    }
    // A C5 looks on both bands, which takes it longer.
    esp_err_t e = net_try_wifi(H.network, H.join_pass, c5 ? 45000 : 30000);
    memset(H.join_pass, 0, sizeof(H.join_pass));
    // The hotspot was put off meanwhile: it stays off.
    if (H.state != HOTSPOT_JOINING) {
        vTaskDelete(NULL);
        return;
    }
    if (e == ESP_OK) {
        H.state = HOTSPOT_JOINED;
        ESP_LOGI(TAG, "the phone put the hub on %s", H.network);
        if (c5) hotspot_stop();
        else stay_on(H.setup || H.automatic ? DONE_OFF_US : IDLE_OFF_US);
    } else {
        int why = net_last_failure();
        snprintf(H.error, sizeof(H.error), "Couldn't join %s: %s.", H.network, why ? net_reason_text(why) : "it didn't answer");
        if (c5) {
            net_hold_wifi(true);
            if (esp_wifi_set_mode(WIFI_MODE_APSTA) != ESP_OK || esp_wifi_set_config(WIFI_IF_AP, &ap) != ESP_OK)
                ESP_LOGE(TAG, "the hotspot didn't come back");
            // Time for the phone to come back to it and see why.
            H.used_us = esp_timer_get_time();
        }
        H.state = HOTSPOT_FAILED;
        ESP_LOGW(TAG, "%s", H.error);
    }
    vTaskDelete(NULL);
}

// ---------------------------------------------------------------- the page

bool hotspot_owns(httpd_req_t *req)
{
    if (H.state == HOTSPOT_OFF) return false;
    struct sockaddr_storage a;
    socklen_t l = sizeof(a);
    if (getsockname(httpd_req_to_sockfd(req), (struct sockaddr *)&a, &l) != 0) return false;
    uint32_t ip;
    if (a.ss_family == AF_INET) {
        ip = ((struct sockaddr_in *)&a)->sin_addr.s_addr;
    } else if (a.ss_family == AF_INET6) {
        // An IPv4 address the dual-stack socket took as ::ffff:a.b.c.d.
        const uint8_t *b = ((struct sockaddr_in6 *)&a)->sin6_addr.s6_addr;
        static const uint8_t MAPPED[12] = {0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff};
        if (memcmp(b, MAPPED, 12)) return false;
        memcpy(&ip, b + 12, 4);
    } else {
        return false;
    }
    return ip == inet_addr(HOTSPOT_IP);
}

static esp_err_t send_json(httpd_req_t *req, cJSON *o)
{
    char *text = cJSON_PrintUnformatted(o);
    cJSON_Delete(o);
    httpd_resp_set_type(req, "application/json");
    httpd_resp_set_hdr(req, "Cache-Control", "no-store");
    esp_err_t e = httpd_resp_sendstr(req, text ? text : "{}");
    cJSON_free(text);
    return e;
}

static esp_err_t send_error(httpd_req_t *req, const char *status, const char *error)
{
    httpd_resp_set_status(req, status);
    cJSON *o = cJSON_CreateObject();
    cJSON_AddStringToObject(o, "error", error);
    return send_json(req, o);
}

static const char *state_name(hotspot_state_t s)
{
    return s == HOTSPOT_JOINING ? "joining" : s == HOTSPOT_JOINED ? "joined" : s == HOTSPOT_FAILED ? "failed" : "waiting";
}

static esp_err_t get_info(httpd_req_t *req)
{
    cJSON *o = cJSON_CreateObject();
    char name[48], ssid[33], asset[80];
    setup_name(name, sizeof(name));
    net_ssid(ssid, sizeof(ssid));
    bool plato, fahrenheit;
    setup_units(&plato, &fahrenheit);
    cJSON_AddBoolToObject(o, "setup", H.setup);
#if CONFIG_RH_HAS_SCREEN
    cJSON_AddBoolToObject(o, "screen", true);
#else
    cJSON_AddBoolToObject(o, "screen", false);
#endif
    cJSON_AddStringToObject(o, "ssid", H.ssid);
    cJSON_AddBoolToObject(o, "defaultPassword", hotspot_password_default());
    // The card the hub keeps everything on: without a usable one it can't start.
    cJSON_AddStringToObject(o, "card", storage_mounted() ? "ok" : storage_unformatted() ? "unformatted" : "none");
    cJSON_AddBoolToObject(o, "fiveGhz", !strcmp(c6_chip_name(), "ESP32-C5"));
    cJSON_AddBoolToObject(o, "offWhileJoining", shares_radio());
    cJSON_AddStringToObject(o, "state", state_name(H.state));
    cJSON_AddStringToObject(o, "name", name[0] ? name : "BrewHooker");
    cJSON_AddStringToObject(o, "zone", tz_name()[0] ? tz_name() : "UTC");
    cJSON_AddStringToObject(o, "network", ssid);
    cJSON_AddBoolToObject(o, "connected", net_connected());
    cJSON_AddStringToObject(o, "version", esp_app_get_description()->version);
    snprintf(asset, sizeof(asset), "rapthooker-<version>-%s.bin", ota_asset());
    cJSON_AddStringToObject(o, "asset", asset);
    cJSON *u = cJSON_AddObjectToObject(o, "units");
    cJSON_AddStringToObject(u, "gravity", plato ? "plato" : "sg");
    cJSON_AddStringToObject(u, "temperature", fahrenheit ? "F" : "C");
    return send_json(req, o);
}

static esp_err_t get_networks(httpd_req_t *req)
{
    net_ap_t *aps = heap_caps_calloc(24, sizeof(net_ap_t), PSRAM);
    int n = aps ? net_scan(aps, 24) : -1;
    cJSON *list = cJSON_CreateArray();
    for (int i = 0; i < n; i++) {
        cJSON *a = cJSON_CreateObject();
        cJSON_AddStringToObject(a, "ssid", aps[i].ssid);
        cJSON_AddNumberToObject(a, "rssi", aps[i].rssi);
        cJSON_AddBoolToObject(a, "secure", aps[i].secure);
        cJSON_AddItemToArray(list, a);
    }
    heap_caps_free(aps);
    return send_json(req, list);
}

static esp_err_t get_zones(httpd_req_t *req)
{
    httpd_resp_set_type(req, "application/json");
    httpd_resp_set_hdr(req, "Cache-Control", "max-age=3600");
    char chunk[1024];
    size_t n = 0;
    chunk[n++] = '[';
    for (int i = 0; i < SETUP_ZONE_COUNT; i++) {
        size_t len = strlen(SETUP_ZONES[i].name) + 4;
        if (n + len > sizeof(chunk)) {
            if (httpd_resp_send_chunk(req, chunk, n) != ESP_OK) return ESP_FAIL;
            n = 0;
        }
        n += snprintf(chunk + n, sizeof(chunk) - n, "%s\"%s\"", i ? "," : "", SETUP_ZONES[i].name);
    }
    chunk[n++] = ']';
    httpd_resp_send_chunk(req, chunk, n);
    return httpd_resp_send_chunk(req, NULL, 0);
}

/** The hub's web app's address on the network (the name it has there, or the one it'll ask for). */
static void hub_url(char *out, size_t len)
{
    char name[48];
    net_get_name(name, sizeof(name));
    const char *has = net_current_name();
    snprintf(out, len, "http://%s.local", has[0] ? has : name);
}

static esp_err_t get_status(httpd_req_t *req)
{
    cJSON *o = cJSON_CreateObject();
    char url[80], ip[20];
    hub_url(url, sizeof(url));
    net_wifi_ip(ip, sizeof(ip));
    cJSON_AddStringToObject(o, "state", state_name(H.state));
    cJSON_AddStringToObject(o, "network", H.network);
    cJSON_AddStringToObject(o, "error", H.error);
    cJSON_AddStringToObject(o, "url", url);
    cJSON_AddStringToObject(o, "ip", ip);
    return send_json(req, o);
}

static const char *str_of(const cJSON *o, const char *key)
{
    const cJSON *v = cJSON_GetObjectItemCaseSensitive(o, key);
    return cJSON_IsString(v) ? v->valuestring : NULL;
}

/** The request's body into `body` (room for content_len and its end), whole. */
static bool read_body(httpd_req_t *req, char *body)
{
    int got = 0;
    while (got < (int)req->content_len) {
        int n = httpd_req_recv(req, body + got, req->content_len - got);
        if (n <= 0) return false;
        got += n;
    }
    body[got] = 0;
    return true;
}

static esp_err_t post_password(httpd_req_t *req)
{
    if (req->content_len > 256) return send_error(req, "413 Payload Too Large", "That's too much.");
    char body[257];
    if (!read_body(req, body)) return send_error(req, "400 Bad Request", "The page's request didn't arrive whole.");
    cJSON *o = cJSON_Parse(body);
    const char *password = str_of(o, "password");
    esp_err_t e = password ? hotspot_set_password(password) : ESP_ERR_INVALID_ARG;
    cJSON_Delete(o);
    memset(body, 0, sizeof(body));
    if (e == ESP_ERR_NOT_SUPPORTED) return send_error(req, "404 Not Found", "Not here.");
    if (e == ESP_ERR_INVALID_ARG) return send_error(req, "400 Bad Request", "Use 8 to 63 letters, digits or symbols (no space at either end).");
    if (e != ESP_OK) return send_error(req, "500 Internal Server Error", "Couldn't keep it on the microSD card.");
    cJSON *r = cJSON_CreateObject();
    cJSON_AddBoolToObject(r, "ok", true);
    return send_json(req, r);
}

static esp_err_t post_save(httpd_req_t *req)
{
    if (H.state == HOTSPOT_JOINING) return send_error(req, "409 Conflict", "It's joining a network already.");
    if (req->content_len > 2048) return send_error(req, "413 Payload Too Large", "That's too much.");
    char body[2049];
    if (!read_body(req, body)) return send_error(req, "400 Bad Request", "The page's request didn't arrive whole.");
    cJSON *o = cJSON_Parse(body);
    memset(body, 0, sizeof(body));
    if (!o) return send_error(req, "400 Bad Request", "The page's request didn't make sense.");
    const char *ssid = str_of(o, "ssid"), *pass = str_of(o, "password"), *name = str_of(o, "name"), *zone = str_of(o, "zone");
    const char *gravity = str_of(o, "gravity"), *temperature = str_of(o, "temperature");
    const char *problem = NULL;
    if (!ssid || !ssid[0] || strlen(ssid) > 32) problem = "Pick a Wi-Fi network.";
    else if (pass && strlen(pass) > 64) problem = "That password is too long.";
    else if (H.setup && name && setup_set_name(name) != ESP_OK) problem = "Give the hub a name (up to 40 letters).";
    if (!problem && H.setup) {
        if (zone) setup_set_zone(zone);
        if (gravity && temperature) setup_set_units(!strcmp(gravity, "plato"), !strcmp(temperature, "F"));
    }
    if (!problem) {
        snprintf(H.network, sizeof(H.network), "%s", ssid);
        snprintf(H.join_pass, sizeof(H.join_pass), "%s", pass ? pass : "");
    }
    cJSON_Delete(o);
    if (problem) return send_error(req, "400 Bad Request", problem);
    H.error[0] = 0;
    H.state = HOTSPOT_JOINING;
    if (xTaskCreate(join_task, "hotspot-join", 4096, NULL, 4, NULL) != pdPASS) {
        H.state = HOTSPOT_FAILED;
        return send_error(req, "500 Internal Server Error", "No memory to join the network.");
    }
    cJSON *r = cJSON_CreateObject();
    cJSON_AddBoolToObject(r, "ok", true);
    // Where to find it once it's on the network: the phone may hear nothing more from it (a C5 puts its hotspot off).
    char url[80];
    hub_url(url, sizeof(url));
    cJSON_AddStringToObject(r, "url", url);
    return send_json(req, r);
}

/** Sends a file from the card, if it's there. */
static void send_file(httpd_req_t *req, const char *path, char *buf, size_t len)
{
    FILE *f = fopen(path, "rb");
    if (!f) return;
    size_t n;
    while ((n = fread(buf, 1, len, f)) > 0)
        if (httpd_resp_send_chunk(req, buf, n) != ESP_OK) break;
    fclose(f);
}

static esp_err_t get_logs(httpd_req_t *req)
{
    httpd_resp_set_type(req, "text/plain; charset=utf-8");
    httpd_resp_set_hdr(req, "Content-Disposition", "attachment; filename=\"brewhooker-logs.txt\"");
    httpd_resp_set_hdr(req, "Cache-Control", "no-store");
    const size_t len = 64 * 1024;
    char *buf = heap_caps_malloc(len, PSRAM);
    if (!buf) return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "No memory");
    if (storage_mounted()) {
        log_file_flush(1000);
        char path[40];
        // Oldest first.
        for (int i = 7; i >= 1; i--) {
            snprintf(path, sizeof(path), LOG_DIR "/hub.%d.log", i);
            send_file(req, path, buf, len);
        }
        send_file(req, LOG_DIR "/hub.log", buf, len);
    } else {
        // No card: what's still in memory.
        size_t n = log_file_recent(buf, len);
        httpd_resp_send_chunk(req, buf, n);
    }
    heap_caps_free(buf);
    return httpd_resp_send_chunk(req, NULL, 0);
}

static void restart(void *arg)
{
    log_file_flush(500);
    esp_restart();
}

/** In a moment: the page hears it's done first. */
static void restart_soon(void)
{
    static esp_timer_handle_t t;
    const esp_timer_create_args_t a = {.callback = restart, .name = "restart"};
    if (!t && esp_timer_create(&a, &t) != ESP_OK) restart(NULL);
    esp_timer_start_once(t, 1500 * 1000);
}

/** A card the hub can't read (no FAT file system): formatted FAT32, then the hub starts again with it. */
static esp_err_t post_format(httpd_req_t *req)
{
    if (!storage_unformatted()) return send_error(req, "409 Conflict", "The card doesn't need formatting.");
    if (req->content_len > 256) return send_error(req, "413 Payload Too Large", "That's too much.");
    char body[257];
    if (!read_body(req, body)) return send_error(req, "400 Bad Request", "The page's request didn't arrive whole.");
    cJSON *o = cJSON_Parse(body);
    const char *confirm = str_of(o, "confirm");
    bool sure = confirm && !strcmp(confirm, "format");
    cJSON_Delete(o);
    if (!sure) return send_error(req, "400 Bad Request", "Send { \"confirm\": \"format\" }");
    ESP_LOGW(TAG, "formatting the microSD card, from a phone");
    js_ble_hold(true);
    esp_err_t e = storage_format();
    js_ble_hold(false);
    if (e != ESP_OK) {
        ESP_LOGE(TAG, "the microSD card couldn't be formatted: %s", esp_err_to_name(e));
        return send_error(req, "500 Internal Server Error", "The card couldn't be formatted: try another card.");
    }
    cJSON *r = cJSON_CreateObject();
    cJSON_AddBoolToObject(r, "ok", true);
    send_json(req, r);
    restart_soon();
    return ESP_OK;
}

static esp_err_t post_firmware(httpd_req_t *req)
{
    const esp_partition_t *slot = esp_ota_get_next_update_partition(NULL);
    if (!slot) return send_error(req, "500 Internal Server Error", "There's no slot for new firmware.");
    if (req->content_len < 1024 || req->content_len > slot->size) return send_error(req, "400 Bad Request", "That isn't a firmware file for this hub.");
    // In internal RAM: the flash is written from it.
    const size_t len = 4096;
    uint8_t *buf = heap_caps_malloc(len, MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    if (!buf) return send_error(req, "500 Internal Server Error", "No memory to take it.");
    const size_t head = sizeof(esp_image_header_t) + sizeof(esp_image_segment_header_t) + sizeof(esp_app_desc_t);
    esp_ota_handle_t ota = 0;
    esp_app_desc_t desc = {0};
    size_t done = 0, have = 0;
    int waits = 0;
    const char *problem = NULL;
    // Listening for Bluetooth slows the Wi-Fi down.
    js_ble_hold(true);
    while (!problem && done < req->content_len) {
        int n = httpd_req_recv(req, (char *)buf + have, len - have);
        // 10 s each: a phone that's gone mustn't hold the web server (and Bluetooth) for ever.
        if (n == HTTPD_SOCK_ERR_TIMEOUT && ++waits < 3) continue;
        if (n <= 0) {
            problem = "The file stopped arriving part way.";
            break;
        }
        waits = 0;
        have += n;
        // The firmware's description, before anything is written: it has to be this hub's.
        if (!ota && have < head && done + have < req->content_len) continue;
        if (!ota) {
            memcpy(&desc, buf + sizeof(esp_image_header_t) + sizeof(esp_image_segment_header_t), sizeof(desc));
            if (buf[0] != ESP_IMAGE_HEADER_MAGIC || desc.magic_word != ESP_APP_DESC_MAGIC_WORD ||
                strcmp(desc.project_name, esp_app_get_description()->project_name)) {
                problem = "That isn't BrewHooker's firmware for this board.";
                break;
            }
            if (esp_ota_begin(slot, OTA_WITH_SEQUENTIAL_WRITES, &ota) != ESP_OK) {
                problem = "Couldn't make room for it.";
                ota = 0;
                break;
            }
            ESP_LOGI(TAG, "taking firmware %s from a phone", desc.version);
        }
        if (esp_ota_write(ota, buf, have) != ESP_OK) problem = "Couldn't write it.";
        done += have;
        have = 0;
    }
    js_ble_hold(false);
    heap_caps_free(buf);
    if (ota) {
        if (problem) esp_ota_abort(ota);
        else {
            // Checks the image (the chip it's for, its revision, its hash).
            esp_err_t e = esp_ota_end(ota);
            if (e == ESP_ERR_OTA_VALIDATE_FAILED) problem = "It didn't check out: is it for this board and chip?";
            else if (e != ESP_OK) problem = "Couldn't finish writing it.";
            else if (!ota_image_for_board(slot, done)) problem = "That's BrewHooker's firmware for another board.";
            else if (esp_ota_set_boot_partition(slot) != ESP_OK) problem = "Couldn't make it the one to start.";
        }
    }
    if (problem) {
        ESP_LOGW(TAG, "firmware from a phone: %s", problem);
        return send_error(req, "400 Bad Request", problem);
    }
    ESP_LOGW(TAG, "firmware %s from a phone is in place: restarting with it", desc.version);
    cJSON *r = cJSON_CreateObject();
    cJSON_AddBoolToObject(r, "ok", true);
    cJSON_AddStringToObject(r, "version", desc.version);
    send_json(req, r);
    restart_soon();
    return ESP_OK;
}

esp_err_t hotspot_handle(httpd_req_t *req)
{
    if (!H.setup && !H.automatic) stay_on(IDLE_OFF_US);
    char host[64] = "";
    httpd_req_get_hdr_value_str(req, "Host", host, sizeof(host));
    char path[48];
    snprintf(path, sizeof(path), "%.*s", (int)strcspn(req->uri, "?"), req->uri);
    // A phone checking for a captive portal (it asks for its maker's page): sent to this one.
    if (strcmp(host, HOTSPOT_IP)) {
        httpd_resp_set_status(req, "302 Found");
        httpd_resp_set_hdr(req, "Location", "http://" HOTSPOT_IP "/");
        httpd_resp_set_hdr(req, "Cache-Control", "no-store");
        return httpd_resp_send(req, NULL, 0);
    }
    // Someone's on the page (not just a phone checking for a captive portal, which it does by itself).
    H.used_us = esp_timer_get_time();
    if (req->method == HTTP_POST) {
        // Only from this page: not from a website the phone has open over its mobile data.
        char origin[64] = "";
        if (httpd_req_get_hdr_value_str(req, "Origin", origin, sizeof(origin)) != ESP_ERR_NOT_FOUND &&
            strcmp(origin, "http://" HOTSPOT_IP))
            return send_error(req, "403 Forbidden", "Not from another page.");
        if (!strcmp(path, "/setup/save")) return post_save(req);
        if (!strcmp(path, "/setup/password")) return post_password(req);
        if (!strcmp(path, "/setup/format")) return post_format(req);
        if (!strcmp(path, "/setup/firmware")) return post_firmware(req);
        return send_error(req, "404 Not Found", "Not here.");
    }
    if (!strcmp(path, "/setup/info")) return get_info(req);
    if (!strcmp(path, "/setup/networks")) return get_networks(req);
    if (!strcmp(path, "/setup/zones")) return get_zones(req);
    if (!strcmp(path, "/setup/status")) return get_status(req);
    if (!strcmp(path, "/setup/logs")) return get_logs(req);
    httpd_resp_set_type(req, "text/html; charset=utf-8");
    httpd_resp_set_hdr(req, "Cache-Control", "no-store");
    return httpd_resp_send(req, page_start, page_end - page_start - 1);
}

// ---------------------------------------------------------------- a board without a screen

static void auto_task(void *arg)
{
    int64_t offline_since = esp_timer_get_time(), next = 0;
    bool cycle = false;
    // Without a card it can use the hub can't start: the hotspot's page says why (and formats one that needs it), on a
    // network or not.
    bool card = storage_mounted();
    for (;;) {
        vTaskDelay(pdMS_TO_TICKS(2000));
        int64_t now = esp_timer_get_time();
        if (net_connected()) setup_online();
        if (net_connected() && card) {
            offline_since = now;
            // On a network again (a cable, the router back): off, unless a phone's on it.
            if (H.automatic && (H.state == HOTSPOT_WAITING || (H.state == HOTSPOT_FAILED && !H.phones))) hotspot_stop();
            continue;
        }
        if (H.state != HOTSPOT_OFF) {
            // On a C5 it listens for no Bluetooth and is off its network while the hotspot's on (quiet, start): off its
            // network with pills to listen for, the hotspot's on until its page has gone unused for a few minutes (a
            // phone left on it doesn't count), then off a while.
            if (cycle && H.automatic && (H.state == HOTSPOT_WAITING || H.state == HOTSPOT_PHONE || H.state == HOTSPOT_FAILED) &&
                now - H.used_us > C5_ON_US) {
                ESP_LOGI(TAG, "its page went unused: the hotspot's off for a while, for Bluetooth and the network");
                hotspot_stop();
                next = now + C5_OFF_US;
            }
            continue;
        }
        bool fresh = !setup_was_online();
        if (now - offline_since < (fresh || !card ? AUTO_NEW_US : AUTO_LOST_US)) continue;
        cycle = card && !fresh && shares_radio();
        if (cycle && now < next) continue;
        ESP_LOGW(TAG, "%s: the hotspot's on, for a phone",
                 !card ? "no microSD card it can use" : fresh ? "new and on no network" : "off its network for a while");
        start(fresh && card, true);
    }
}

void hotspot_auto(void)
{
#if !CONFIG_RH_HAS_SCREEN
    ssid_of(s_ssid, sizeof(s_ssid));
    s_pass_lock = xSemaphoreCreateMutex();
    load_password();
    if (!s_pass_lock) ESP_LOGE(TAG, "no memory: the hotspot's password can't be changed");
#endif
    if (xTaskCreate(auto_task, "hotspot-auto", 3072, NULL, 3, NULL) != pdPASS) ESP_LOGE(TAG, "the hotspot won't come on by itself");
}

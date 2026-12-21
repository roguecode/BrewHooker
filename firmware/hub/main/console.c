#include <dirent.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include "sdkconfig.h"
#include "console.h"
#include "display.h"
#include "esp_app_desc.h"
#include "esp_chip_info.h"
#include "esp_console.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "hotspot.h"
#include "js_host.h"
#include "mbedtls/base64.h"
#include "net.h"
#include "scrypt.h"
#include "sqlite_esp.h"
#include "storage.h"
#include "usb_serial.h"

static int cmd_wifi(int argc, char **argv)
{
    if (argc == 2 && !strcmp(argv[1], "forget")) {
        esp_err_t e = net_forget_wifi();
        printf(e == ESP_OK ? "Forgotten (wifi restore puts it back). Restart for the first-start set-up.\n" : "Couldn't: %s\n", esp_err_to_name(e));
        return e == ESP_OK ? 0 : 1;
    }
    if (argc == 2 && !strcmp(argv[1], "restore")) {
        printf("Joining the network wifi forget put aside...\n");
        esp_err_t e = net_restore_wifi();
        printf(e == ESP_OK ? "On it, and saved.\n" : "Couldn't: %s\n", esp_err_to_name(e));
        return e == ESP_OK ? 0 : 1;
    }
    if (argc < 2 || argc > 3) {
        printf("wifi <name> [password]   (quote a name with spaces: wifi \"My network\" secret)\n");
        printf("wifi forget | wifi restore\n");
        return 1;
    }
    esp_err_t e = net_set_wifi(argv[1], argc == 3 ? argv[2] : "");
    if (e != ESP_OK) {
        printf("Couldn't: %s\n", esp_err_to_name(e));
        return 1;
    }
    printf("Saved. Joining %s...\n", argv[1]);
    return 0;
}

#if CONFIG_RH_HAS_USB_DRIVE
static int cmd_usb(int argc, char **argv)
{
    usb_serial_describe();
    return 0;
}
#endif

static int cmd_hotspot(int argc, char **argv)
{
    if (argc == 2 && !strcmp(argv[1], "off")) {
        hotspot_stop();
        printf("Off.\n");
        return 0;
    }
    bool setup = argc == 2 && !strcmp(argv[1], "setup");
    if (argc > 2 || (argc == 2 && !setup)) {
        printf("hotspot [setup|off]   (setup: as for a new hub's set-up from a phone)\n");
        return 1;
    }
    esp_err_t e = hotspot_start(setup);
    if (e != ESP_OK) {
        printf("Couldn't: %s\n", esp_err_to_name(e));
        return 1;
    }
    hotspot_info_t h;
    hotspot_info(&h);
    printf("hotspot: %s password: %s page: http://" HOTSPOT_IP "/\n", h.ssid, h.pass);
    return 0;
}

static int cmd_info(int argc, char **argv)
{
    esp_chip_info_t chip;
    esp_chip_info(&chip);
    const esp_app_desc_t *app = esp_app_get_description();
    char line[160];
    printf("BrewHooker hub %s (built %s %s), ESP-IDF %s\n", app->version, app->date, app->time, app->idf_ver);
    printf("ESP32-P4 rev v%d.%d, %d cores, up %llu s\n", chip.revision / 100, chip.revision % 100, chip.cores,
           (unsigned long long)(esp_timer_get_time() / 1000000));
    printf("memory: internal %u free (lowest %u), PSRAM %u free of %u\n",
           (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL), (unsigned)heap_caps_get_minimum_free_size(MALLOC_CAP_INTERNAL),
           (unsigned)heap_caps_get_free_size(MALLOC_CAP_SPIRAM), (unsigned)heap_caps_get_total_size(MALLOC_CAP_SPIRAM));
    printf("SQLite: %lld KB\n", (long long)(sqlite_esp_memory() / 1024));
    storage_describe(line, sizeof(line));
    printf("microSD: %s\n", line);
    net_describe(line, sizeof(line));
    printf("Wi-Fi: %s\n", line);
#if CONFIG_RH_HAS_ETHERNET
    net_describe_ethernet(line, sizeof(line));
    printf("Ethernet: %s\n", line);
#endif
    printf("clock: %s\n", net_time_synced() ? "set from the network" : "not set yet");
    return 0;
}

static int cmd_sd(int argc, char **argv)
{
    if (argc == 3 && !strcmp(argv[1], "format") && !strcmp(argv[2], "yes")) {
        esp_err_t e = storage_format();
        printf(e == ESP_OK ? "Formatted.\n" : "Couldn't format it: %s\n", esp_err_to_name(e));
        return e == ESP_OK ? 0 : 1;
    }
    if (argc == 2 && !strcmp(argv[1], "mount")) {
        esp_err_t e = storage_mount();
        printf(e == ESP_OK ? "Mounted.\n" : "Couldn't mount it: %s\n", esp_err_to_name(e));
        return e == ESP_OK ? 0 : 1;
    }
    if ((argc == 2 || argc == 3) && !strcmp(argv[1], "ls")) {
        char path[256];
        snprintf(path, sizeof(path), "%s/%s", STORAGE_ROOT, argc == 3 ? argv[2] : "");
        DIR *d = opendir(path);
        if (!d) {
            printf("Can't open %s\n", path);
            return 1;
        }
        struct dirent *e;
        while ((e = readdir(d))) {
            char full[512];
            struct stat st;
            snprintf(full, sizeof(full), "%s/%s", path, e->d_name);
            if (stat(full, &st) == 0 && S_ISDIR(st.st_mode)) printf("  %s/\n", e->d_name);
            else printf("  %s  (%ld bytes)\n", e->d_name, stat(full, &st) == 0 ? (long)st.st_size : -1L);
        }
        closedir(d);
        return 0;
    }
    if (argc == 3 && !strcmp(argv[1], "dump")) {
        // The file as base64 between markers, for copying it off the board over the serial port.
        char path[256];
        snprintf(path, sizeof(path), "%s/%s", STORAGE_ROOT, argv[2][0] == '/' ? argv[2] + 1 : argv[2]);
        FILE *f = fopen(path, "rb");
        if (!f) {
            printf("Can't open %s\n", path);
            return 1;
        }
        printf("-----BEGIN %s-----\n", path);
        unsigned char in[57];
        unsigned char out[80];
        size_t n, olen;
        while ((n = fread(in, 1, sizeof(in), f)) > 0) {
            mbedtls_base64_encode(out, sizeof(out), &olen, in, n);
            out[olen] = 0;
            printf("%s\n", out);
        }
        fclose(f);
        printf("-----END %s-----\n", path);
        return 0;
    }
    printf("sd ls [folder]      lists what's on the card\n");
    printf("sd dump <file>      prints a file as base64\n");
    printf("sd mount            mounts the card\n");
    printf("sd format yes       formats the card: everything on it is lost\n");
    return 1;
}

static int cmd_js(int argc, char **argv)
{
    if (argc < 2) {
        printf("js <code>   runs JavaScript in the hub's engine and prints the result\n");
        return 1;
    }
    size_t len = 0;
    for (int i = 1; i < argc; i++) len += strlen(argv[i]) + 1;
    char *code = malloc(len);
    if (!code) return 1;
    code[0] = 0;
    for (int i = 1; i < argc; i++) {
        strcat(code, argv[i]);
        if (i + 1 < argc) strcat(code, " ");
    }
    if (!js_host_eval_async(code)) {
        printf("The engine is busy\n");
        free(code);
        return 1;
    }
    return 0;
}

static int cmd_restart(int argc, char **argv)
{
    esp_restart();
    return 0;
}

static int cmd_lookup(int argc, char **argv)
{
    if (argc < 2) {
        printf("lookup <name>   asks the network who <name>.local is\n");
        return 1;
    }
    char ip[20];
    net_lookup(argv[1], 3000, ip, sizeof(ip));
    printf("%s.local: %s\n", argv[1], ip[0] ? ip : "nothing answered");
    return 0;
}

static int cmd_name(int argc, char **argv)
{
    char want[48];
    net_get_name(want, sizeof(want));
    if (argc < 2) {
        printf("wants %s.local, has %s.local\n", want, net_current_name()[0] ? net_current_name() : "(none yet)");
        return 0;
    }
    esp_err_t e = net_set_name(argv[1]);
    printf(e == ESP_OK ? "saved: %s.local from the next start\n" : "not a name: lower-case letters, digits and -\n", argv[1]);
    return e == ESP_OK ? 0 : 1;
}

/** scrypt with all, a quarter and an eighth of its memory: the three must agree (and with Node's). */
static int cmd_scrypt_check(int argc, char **argv)
{
    for (uint32_t skip = 1; skip <= 8; skip *= skip == 1 ? 4 : 2) {
        uint8_t out[32];
        int64_t t0 = esp_timer_get_time();
        int rc = scrypt_derive_kept((const uint8_t *)"1234", 4, (const uint8_t *)"salt", 4, 16384, 8, 1, out, sizeof(out), skip);
        printf("keeping 1/%lu: %s ", (unsigned long)skip, rc ? "failed" : "");
        for (int i = 0; !rc && i < 32; i++) printf("%02x", out[i]);
        printf(" (%lld ms)\n", (esp_timer_get_time() - t0) / 1000);
    }
    return 0;
}

#if CONFIG_RH_HAS_SCREEN
static int cmd_shot(int argc, char **argv)
{
    display_shot();
    return 0;
}

/** tap x y | tap x1 y1 x2 y2 [ms]: a finger on the screen, for checking the UI from here. */
static int cmd_tap(int argc, char **argv)
{
    if (argc != 3 && argc < 5) {
        printf("tap x y   or   tap x1 y1 x2 y2 [ms]\n");
        return 1;
    }
    int x1 = atoi(argv[1]), y1 = atoi(argv[2]);
    if (argc == 3) display_press(x1, y1, x1, y1, 120);
    else display_press(x1, y1, atoi(argv[3]), atoi(argv[4]), argc > 5 ? atoi(argv[5]) : 300);
    return 0;
}

/** fps on|off: how long the screen's frames take to draw, logged each second something moves. */
static int cmd_fps(int argc, char **argv)
{
    display_fps_log(argc < 2 || strcmp(argv[1], "off"));
    return 0;
}
#endif

esp_err_t console_start(void)
{
    esp_console_repl_t *repl = NULL;
    esp_console_repl_config_t cfg = ESP_CONSOLE_REPL_CONFIG_DEFAULT();
    cfg.prompt = "hub>";
    cfg.max_cmdline_length = 1024;
#if CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG
    esp_console_dev_usb_serial_jtag_config_t dev = ESP_CONSOLE_DEV_USB_SERIAL_JTAG_CONFIG_DEFAULT();
    esp_err_t e = esp_console_new_repl_usb_serial_jtag(&dev, &cfg, &repl);
#else
    // A board whose USB port is a USB-UART (sdkconfig.<board>).
    esp_console_dev_uart_config_t dev = ESP_CONSOLE_DEV_UART_CONFIG_DEFAULT();
    esp_err_t e = esp_console_new_repl_uart(&dev, &cfg, &repl);
#endif
    if (e != ESP_OK) return e;
    esp_console_register_help_command();
    const esp_console_cmd_t cmds[] = {
        {.command = "wifi", .help = "Join a Wi-Fi network: wifi <name> [password]", .func = cmd_wifi},
        {.command = "info", .help = "The hub's version, memory, card, Wi-Fi and clock", .func = cmd_info},
        {.command = "sd", .help = "The microSD card: sd ls [folder] | sd dump <file> | sd mount | sd format yes", .func = cmd_sd},
        {.command = "js", .help = "Run JavaScript: js <code>", .func = cmd_js},
        {.command = "restart", .help = "Restart the hub", .func = cmd_restart},
        {.command = "scrypt-check", .help = "Check scrypt with less memory gives the same result", .func = cmd_scrypt_check},
        {.command = "lookup", .help = "Ask the network who <name>.local is: lookup <name>", .func = cmd_lookup},
        {.command = "name", .help = "The hub's name on the network: name [new-name]", .func = cmd_name},
        {.command = "hotspot", .help = "The hub's own Wi-Fi, for a phone: hotspot [setup|off]", .func = cmd_hotspot},
#if CONFIG_RH_HAS_USB_DRIVE
        {.command = "usb", .help = "What's plugged into the USB host port", .func = cmd_usb},
#endif
#if CONFIG_RH_HAS_SCREEN
        {.command = "shot", .help = "Print what the screen shows (for tools/screen_shot.py)", .func = cmd_shot},
        {.command = "tap", .help = "Touch the screen: tap x y | tap x1 y1 x2 y2 [ms]", .func = cmd_tap},
        {.command = "fps", .help = "Log how long the screen's frames take to draw: fps [on|off]", .func = cmd_fps},
#endif
    };
    for (size_t i = 0; i < sizeof(cmds) / sizeof(cmds[0]); i++) esp_console_cmd_register(&cmds[i]);
    return esp_console_start_repl(repl);
}

#include <dirent.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include "console.h"
#include "esp_app_desc.h"
#include "esp_chip_info.h"
#include "esp_console.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "js_host.h"
#include "mbedtls/base64.h"
#include "net.h"
#include "storage.h"

static int cmd_wifi(int argc, char **argv)
{
    if (argc < 2 || argc > 3) {
        printf("wifi <name> [password]   (quote a name with spaces: wifi \"My network\" secret)\n");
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

static int cmd_info(int argc, char **argv)
{
    esp_chip_info_t chip;
    esp_chip_info(&chip);
    const esp_app_desc_t *app = esp_app_get_description();
    char line[160];
    printf("RaptHooker hub %s (built %s %s), ESP-IDF %s\n", app->version, app->date, app->time, app->idf_ver);
    printf("ESP32-P4 rev v%d.%d, %d cores, up %llu s\n", chip.revision / 100, chip.revision % 100, chip.cores,
           (unsigned long long)(esp_timer_get_time() / 1000000));
    printf("memory: internal %u free (lowest %u), PSRAM %u free of %u\n",
           (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL), (unsigned)heap_caps_get_minimum_free_size(MALLOC_CAP_INTERNAL),
           (unsigned)heap_caps_get_free_size(MALLOC_CAP_SPIRAM), (unsigned)heap_caps_get_total_size(MALLOC_CAP_SPIRAM));
    storage_describe(line, sizeof(line));
    printf("microSD: %s\n", line);
    net_describe(line, sizeof(line));
    printf("Wi-Fi: %s\n", line);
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

esp_err_t console_start(void)
{
    esp_console_repl_t *repl = NULL;
    esp_console_repl_config_t cfg = ESP_CONSOLE_REPL_CONFIG_DEFAULT();
    cfg.prompt = "hub>";
    cfg.max_cmdline_length = 1024;
    esp_console_dev_usb_serial_jtag_config_t dev = ESP_CONSOLE_DEV_USB_SERIAL_JTAG_CONFIG_DEFAULT();
    esp_err_t e = esp_console_new_repl_usb_serial_jtag(&dev, &cfg, &repl);
    if (e != ESP_OK) return e;
    esp_console_register_help_command();
    const esp_console_cmd_t cmds[] = {
        {.command = "wifi", .help = "Join a Wi-Fi network: wifi <name> [password]", .func = cmd_wifi},
        {.command = "info", .help = "The hub's version, memory, card, Wi-Fi and clock", .func = cmd_info},
        {.command = "sd", .help = "The microSD card: sd ls [folder] | sd dump <file> | sd mount | sd format yes", .func = cmd_sd},
        {.command = "js", .help = "Run JavaScript: js <code>", .func = cmd_js},
        {.command = "restart", .help = "Restart the hub", .func = cmd_restart},
    };
    for (size_t i = 0; i < sizeof(cmds) / sizeof(cmds[0]); i++) esp_console_cmd_register(&cmds[i]);
    return esp_console_start_repl(repl);
}

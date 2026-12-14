# RaptHooker on an ESP32-P4 (work in progress)

The hub running on an ESP32-P4 board instead of a Raspberry Pi. It runs the same TypeScript as the Pi
(`src/server`, `src/shared`) in a JavaScript engine (QuickJS) on the board, with the parts that need the hardware, or
speed, done in C. Nothing here changes the Pi or Docker builds.

So far it starts, mounts the microSD card, joins Wi-Fi through the ESP32-C6 and runs a benchmark of the hub's own code.

## Board

[Guition JC4880P443C](https://github.com/bigbag/JC4880P443C-examples/blob/main/docs/device-specs.md): ESP32-P4, 32 MB
PSRAM, 16 MB flash, ESP32-C6 for Wi-Fi and Bluetooth, microSD, 4.3" touch screen. P4 chips of revision v1.x and v3.x
need different builds: `sdkconfig.rev1` or `sdkconfig.rev3` (esptool prints the revision).

## Build and flash

Needs ESP-IDF v5.5 and Node.js (the build bundles the TypeScript with `js/build.mjs`).

```powershell
C:\esp\esp-idf\export.ps1
idf.py -DSDKCONFIG_DEFAULTS="sdkconfig.defaults;sdkconfig.rev1" set-target esp32p4 build
idf.py -p COM6 flash monitor
```

Use the USB-C port that shows up as "USB Serial Device" (USB-Serial/JTAG). On its console, `help` lists the commands:
`wifi <name> <password>` to join a network, `info`, `js <code>` and `js bench()` for the benchmark.
`node js/bench-node.mjs [--jitless]` runs the same benchmark on a computer to compare.

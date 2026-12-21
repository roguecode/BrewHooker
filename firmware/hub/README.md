# BrewHooker on an ESP32-P4 (work in progress)

The hub running on an ESP32-P4 board instead of a Raspberry Pi. It runs the same TypeScript as the Pi
(`src/server`, `src/shared`) in a JavaScript engine (QuickJS) on the board, with the parts that need the hardware, or
speed, done in C. Nothing here changes the Pi or Docker builds.

So far the hub starts and records on the microSD card, and the web app and API work over Wi-Fi (http://<its address>/). Its Bluetooth (through the ESP32-C6) hears pills and thermometers, and its screen sets it up and shows the pills. MQTT (Home Assistant too), email, backups, updates, pictures for screens and setting screens and iSpindels up over Wi-Fi work as on a Pi. Setting screens up over USB is written, but the board's second USB-C port hasn't seen any device yet (a CYD and others: the console's `usb` shows what it sees), so that and USB sticks are still to come.

- `main/`: the C side: the SD card, Wi-Fi, SQLite, the web server, HTTP requests, the JavaScript engine, the screen
  (`display.c`, and `ui*.c` for what it shows, fed by `js/esp/screen-feed.ts`), and pictures for screens (`pictures.c`,
  drawn with ThorVG after `js/esp/pictures.ts` lays the text out as a Pi would).
- `js/`: Node's modules for the board (`js/node`), and the board's versions of the few parts of the hub that are
  Linux's own (`js/esp`). `js/build.mjs` bundles them with `src/server`. Run `npm ci` in `js/` once.

## Boards

- [Guition JC4880P443C](https://github.com/bigbag/JC4880P443C-examples/blob/main/docs/device-specs.md): ESP32-P4, 32 MB
  PSRAM, 16 MB flash, ESP32-C6 for Wi-Fi and Bluetooth, microSD, 4.3" touch screen.
- [Waveshare ESP32-P4-NANO](https://www.waveshare.com/wiki/ESP32-P4-NANO): the same without a screen, with Ethernet
  (IP101) and a USB-A port. Its USB-C port is a USB-UART (CH343P), and the console is on it. Newer boards have an
  ESP32-C5 in place of the C6, which has 5 GHz Wi-Fi too: the same firmware runs on both (ESP-Hosted is told to take
  either, in `CMakeLists.txt`, and the board carries both chips' firmware).

P4 chips of revision v1.x and v3.x need different builds: `sdkconfig.rev1` or `sdkconfig.rev3` (esptool prints the
revision).

## Installing

For people setting a board up: [docs/esp32-setup.md](../../docs/esp32-setup.md), with the installer in `site/`
(published by `.github/workflows/site.yml`). By hand: put a microSD card in, plug the board's console port (on the
JC4880P443C the one that shows up as "USB Serial Device", on the ESP32-P4-NANO its USB-C port) into a computer and
flash the release's full image for the board and its chip, `p4rev1` or `p4rev3`:

```sh
python -m esptool write_flash 0x2000 rapthooker-<version>-jc4880p443c-p4rev1-full.bin
python -m esptool write_flash 0x2000 rapthooker-<version>-esp32-p4-nano-p4rev3-full.bin
```

The full image starts with the bootloader, at 0x2000, so esptool (and the installer) check it's for the chip's revision.
Its screen then sets it up (one without a screen: see below). The ESP32-C6 (or C5) is updated by the board itself the
first time. Firmware put on a board, by an update or by hand, has to be that board's (`ota_image_for_board` in
`main/js_ota.c`).

## Setting it up

A new board (or one after a factory reset) welcomes you on its screen, and is set up there or from a phone: its name
(and so its address, `name.local`), the Wi-Fi, the time zone and the units, then a QR code for the app. From a phone,
the board starts its own Wi-Fi (`BrewHooker-XXXX`, with a new password each time, both on the screen) and the phone
gets a page that asks for the same (`main/hotspot.c`, `hotspot.html`). The same page, from the screen's sheet (Phone
access), changes the Wi-Fi, takes a firmware file and gives the logs, for when the app can't reach the board.

Settings > Danger zone in the app, and a button held down on the screen, put the board back as it came: the card is
emptied and every setting goes, at the next start (`main/factory_reset.c`). The firmware stays.

A board without a screen (the ESP32-P4-NANO) can't show the hotspot's password, so it's `brewhooker` until you give it
your own: in the app (Settings > Hardware), or on the hotspot's page, which warns until you do. It's kept on the card in
`hotspot-password.txt`, to read on a computer if it's forgotten; without that file it's `brewhooker` again. With an
Ethernet cable in, it's on the network straight away (at `brewhooker.local`) and is set up in the app. Otherwise its
hotspot comes on by itself: on a new board after 30 seconds on no network, and on one that's been off its network for
10 minutes; it goes off once the hub's on a network again (`hotspot_auto` in `main/hotspot.c`). Without a microSD card
it can use, it comes on after 30 seconds whatever the network, and its page says what's wrong: a card that isn't FAT32
(cards over 32 GB come as exFAT) can be formatted there.

With an ESP32-C5 the hotspot and the network take turns, as the C5 can't take a phone while it's on a network (or join
one with a phone on), and its hotspot can't share the radio with Bluetooth. While the hotspot's on, the board is off its
network and listens for no Bluetooth; when it joins the network picked on the page, the hotspot goes off, and comes back
if it couldn't. Off its network, the hotspot stays on until its page has gone unused for 5 minutes, then is off for 25,
so devices keep recording.

## Power cuts

Every commit is synced to the card before it's acknowledged, and a file that replaces another (backups, settings) is
moved in so a cut leaves the old one or the new one: the next start finishes or undoes it. Temporary files are removed
at each start. If the card doesn't answer after a restart (one in the middle of a transfer can leave the card's
controller stuck), the whole board is reset, as its reset button would; without a card the screen says so.

## Logs

The hub keeps its log on the card, in `logs/hub.log` (older lines in `hub.1.log` to `hub.7.log`, 8 MB in all): why it
started, Wi-Fi it couldn't join and why, errors, and a summary of any crash. When something's wrong, the card can be
taken out and those files sent in. Why it last started, and the crash summary, are in Settings → Logs too.

## Screens

The firmware the hub puts on screens doesn't fit in its image, so the board fetches it from GitHub (the commit it was
built from) onto the card a little after it starts, and checks it against the hashes it was built with
(`js/esp/screen-firmware.ts`). To set a screen or an iSpindel up, the board joins its hotspot for a while and comes
back to its own network (by itself after 10 minutes at the most). A screen that needs USB (a CYD) goes in the board's
other USB-C port, which powers it too (`main/usb_serial.c`).

## Updates

Each release has the firmware for each board and both chip revisions (`.github/workflows/esp32-hub.yml`): `-full.bin` for flashing a
new board (from 0x2000), the other for updates. Settings > Updates works as on a Pi. The new firmware goes in the other app slot and
is kept once the hub runs on it; if it doesn't start, the board goes back to the one before. A build made here is a
development build, which can switch to the latest release.

## Build and flash

Needs ESP-IDF v5.5 and Node.js (the build bundles the TypeScript with `js/build.mjs`, and the web app from
`src/web/dist`, building it if it isn't). `RH_DEBUG=1` keeps names in the bundle, for readable stacks.

```powershell
C:\esp\esp-idf\export.ps1
idf.py -DSDKCONFIG_DEFAULTS="sdkconfig.defaults;sdkconfig.rev1" set-target esp32p4 build
idf.py -p COM6 flash monitor
```

That's the JC4880P443C. Another board builds into a folder of its own, with its `sdkconfig.<board>`:

```powershell
idf.py -B build-nano -DSDKCONFIG=build-nano/sdkconfig -DSDKCONFIG_DEFAULTS="sdkconfig.defaults;sdkconfig.esp32-p4-nano;sdkconfig.rev3" set-target esp32p4 build
```

Use the console port (see Installing). On its console, `help` lists the commands:
`wifi <name> <password>` to join a network (or use the screen), `wifi forget` and `wifi restore` to try the first-start
set-up, `hotspot [setup|off]` for the phone page, `usb` for what's plugged into the other USB-C port, `info`,
`js <code>` and `js bench()` for the benchmark.
`node js/bench-node.mjs [--jitless]` runs the same benchmark on a computer to compare.

After an update (or firmware from a phone) the board starts the other app slot: `idf.py -p COM6 erase-otadata` makes it
start the one `flash` wrote.

`python tools/screen_shot.py COM6 shot.png [--do "tap 240 400"]` saves what the screen shows; `tap x y` and
`tap x1 y1 x2 y2` (a swipe) on the console touch it, and `fps` logs how long its frames take.

## Its screen

Pages slide as pictures of themselves, copied into the frame by the P4's PPA: drawing them as they move would be too
slow. What the screen shows (the view, page turns, the charts' range, demo mode, the brightness, the theme) is kept on
the board, not in backups. Demo mode's devices (`js/esp/screen-demo.ts`) are the development seed's, made up as they're
shown: nothing of them is recorded.

Its colours are the web app's palettes, dark and light, taken from `src/web/app/styles.css` and `palettes.css` when it's
built (`js/ui-palettes.mjs`). Changing the theme builds the whole UI again in it.

## Other boards

Each board has its own image: `main/Kconfig.projbuild` says which, and what it has (a screen, pictures for screens, a
USB stick, Ethernet), `sdkconfig.<board>` picks it, and `main/board.h` has its name and pins. `js/esp/platform.ts` says
which of the hub's features it has, for Settings > Hardware, and `.github/workflows/esp32-hub.yml` builds it.

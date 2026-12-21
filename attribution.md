# Attribution

BrewHooker builds on other people's work. Thank you to all of them.

## RAPT Pill Bluetooth format

- **KegLand / RAPT**, [Pill Hydrometer Bluetooth Transmissions](https://gitlab.com/rapt.io/public/-/wikis/Pill-Hydrometer-Bluetooth-Transmissions)
  (public wiki): the advert layout (v1/v2 metrics, firmware and device-type adverts, and how the RAPT MAC relates to
  the Bluetooth address) that [src/server/ble/rapt.ts](src/server/ble/rapt.ts) decodes.
- **[sairon/rapt-ble](https://github.com/sairon/rapt-ble)** (MIT), the parser used by Home Assistant's `rapt_ble`
  integration: used to cross-check the byte layout and scaling. No code was copied.
- **KegLand**, [RAPT Pill Bluetooth operation](https://docs.rapt.io/): how to put a pill into Bluetooth telemetry mode.
- The tilt angle is the usual floating-hydrometer formula (angle between the accelerometer's long axis and gravity), as
  used by the iSpindel and GravityMon projects.

## iSpindel

- **[universam1/iSpindel](https://github.com/universam1/iSpindel)** firmware source and documentation, read only to
  work with iSpindels: what its HTTP service posts (field names, units, `temp_units`, `gravity-unit`), its setup
  portal (the WiFiManager form at `/wifi`, how it encodes values, saving through `/wifisave`, the service list), its
  hotspot's name and how the chip id relates to its MAC address. No iSpindel code was copied: [src/server/ispindel](src/server/ispindel)
  was written for BrewHooker and checked against a real iSpindel on firmware 6.5.1. The test fixtures are that
  iSpindel's posts (with a made-up token) and its configuration form (without the firmware's scripts and styles, with
  made-up settings).
- The battery percentage is estimated from the voltage an iSpindel sends with a typical single-cell Li-ion discharge
  curve; the iSpindel itself only sends volts.

## RAPT Laser Level

KegLand doesn't publish the Laser Level's Bluetooth format. [src/server/ble/rapt.ts](src/server/ble/rapt.ts) reads it
the way these community projects found it; no code was copied from either.

- **YDraig, [rapt-laser-level-display](https://github.com/YDraig/rapt-laser-level-display)**, an ESPHome keg monitor
  for the Laser Level (an unofficial community project; its repository has no licence, so it was only read): its
  [BLE guide](https://github.com/YDraig/rapt-laser-level-display/blob/main/docs/ble.md) and scanner tool gave the
  packet layout (the "PT" prefix under company id 0x4152, the A1 type byte, the embedded MAC, distance, remaining
  height, version, battery × 10, temperature × 100 and status, little-endian), and its configuration KegLand's keg
  figures used as the default keg (19 L, 560 mm to the bottom, full at 26 mm; 290 mm for 9.5 L) and the fill
  calculation from the distance.
- **splitice, [homeassistant-rapt-keglaser](https://github.com/splitice/homeassistant-rapt-keglaser)** (MIT), a Home
  Assistant integration: its [protocol notes](https://github.com/splitice/homeassistant-rapt-keglaser/blob/main/docs/BLE_PROTOCOL.md)
  cross-checked the layout and added the older firmware's shorter adverts, the values meaning "none" (FFFF, 8000), the
  firmware version in tenths and the 1–6000 mm range.
- **thewolf-oz, [rapt-laser-level](https://github.com/thewolf-oz/rapt-laser-level)**, an unofficial community project
  (its repository has no licence, so it was only read): its captures of a Laser Level were checked against this
  reading of the layout. In them bytes 9 and 11 add up to 48 when byte 12 is 2, and to 304 when it's 1: what the
  little-endian distance and remaining height give when together they're 560 mm, the depth of KegLand's 19 L keg. A
  test in [devices.test.ts](src/server/test/devices.test.ts) decodes frames like those. Its own curve, fitted to byte 9
  alone, isn't used.

## Tilt

- **[Bluetooth-Devices/tilt-ble](https://github.com/Bluetooth-Devices/tilt-ble)** (MIT), the parser Home Assistant's
  Tilt integration uses: the Tilts' iBeacon UUIDs and their colours, °F and SG in the major and minor, and telling a
  Tilt Pro by its minor of 5000 or more. [src/server/ble/tilt.ts](src/server/ble/tilt.ts) was written for BrewHooker
  from it; no code was copied. Not yet tried with a real Tilt.

## Passive Bluetooth scanning and relays

- **BlueZ**'s [AdvertisementMonitor](https://github.com/bluez/bluez/blob/master/doc/org.bluez.AdvertisementMonitor.rst)
  and [AdvertisementMonitorManager](https://github.com/bluez/bluez/blob/master/doc/org.bluez.AdvertisementMonitorManager.rst)
  API documentation, and its source (`src/adv_monitor.c` for how monitors are registered, read and activated, and which
  RSSI values mean "unset"; `src/shared/ad.c` for how manufacturer data patterns include the company id): the passive
  scanning in [src/server/ble/bluez.ts](src/server/ble/bluez.ts).
- **[Bleak](https://github.com/hbldh/bleak)** (MIT), the Python Bluetooth library Home Assistant uses: its BlueZ backend
  (`advertisement_monitor.py`, `manager.py`) showed that an "or_patterns" monitor with the RSSI properties left out is
  how to listen passively for adverts, and what to tell users when BlueZ lacks it. No code was copied.
- **[ESPHome](https://esphome.io)** documentation for [esp32_ble_tracker](https://esphome.io/components/esp32_ble_tracker/)
  and [http_request](https://esphome.io/components/http_request/): the relay configuration in
  [docs/esphome-relay.yaml](docs/esphome-relay.yaml).

## Webhook targets

The presets in [src/shared/presets.ts](src/shared/presets.ts) follow each service's own documentation where it exists:

- [Brewfather Custom Stream](https://docs.brewfather.app/integrations/custom-stream)
- [Brewer's Friend device streams](https://docs.brewersfriend.com/api/stream) and
  [iSpindel notes](https://docs.brewersfriend.com/devices/ispindel)
- [Bricks / BierBot: RaptPill](https://docs.bierbot.com/hardware/hardware/raptpill)
- [MeadTools API: RAPT Pill log](https://meadtools.com/api#tag/hydrometer-logging/POST/hydrometer/rapt-pill), and the
  fields its [server](https://github.com/ljreaux/MeadTools) stores. No code was copied.
- [BrewSpy: setting up iSpindel](https://brewspy.app/)
- [Home Assistant webhook triggers](https://www.home-assistant.io/docs/automation/trigger/#webhook-trigger),
  [Ubidots HTTP API](https://docs.ubidots.com/reference/http), [ThingSpeak](https://www.mathworks.com/help/thingspeak/writedata.html),
  [Discord webhooks](https://support.discord.com/hc/en-us/articles/228383668-Intro-to-Webhooks), [Fermentrack](https://docs.fermentrack.com/)
- **[mp-se/GravityMon](https://github.com/mp-se/gravitymon)** [service integration docs](https://mp-se.github.io/gravitymon/services.html):
  the Grainfather and BrewSpy endpoints and their iSpindel-format payloads, and the 15-minute limits. No code was copied.
- The iSpindel JSON field names (`name`, `ID`, `token`, `angle`, `temperature`, `temp_units`, `battery`, `gravity`,
  `interval`, `RSSI`) are the de facto format accepted by these services, as sent by the
  [iSpindel](https://github.com/universam1/iSpindel) firmware. No iSpindel code was copied.

## Home Assistant

- [Home Assistant MQTT discovery](https://www.home-assistant.io/integrations/mqtt/#mqtt-discovery), and its
  [MQTT sensor](https://www.home-assistant.io/integrations/sensor.mqtt/) and
  [binary sensor](https://www.home-assistant.io/integrations/binary_sensor.mqtt/) docs: the discovery topics, payload
  keys, availability and birth message that [src/server/mqtt.ts](src/server/mqtt.ts) follows.
- The [Mosquitto broker add-on](https://github.com/home-assistant/addons/blob/master/mosquitto/DOCS.md) docs, for the
  setup steps in [docs/home-assistant.md](docs/home-assistant.md).

## Brewing maths

- The standard ABV formula, (OG − FG) × 131.25, is common homebrewing knowledge. The alternative one for strong beers,
  76.08 × (OG − FG) / (1.775 − OG) × FG / 0.794, is the widely used formula attributed to Ray Daniels
  (_Designing Great Beers_) and Michael L. Hall ("Brew by the Numbers", _Zymurgy_).
- The fermentation curve in [src/shared/fermentation.ts](src/shared/fermentation.ts) is the textbook four-parameter
  logistic (sigmoid) curve used to describe fermentation kinetics, fitted by BrewHooker's own least-squares code (the
  "variable projection" idea of solving the linear parameters exactly is from Golub and Pereyra, 1973). No code was
  copied.

## Backups

- **Amazon Web Services**, [Authenticating requests: AWS Signature Version 4](https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html)
  (Amazon S3 API reference) and the [ListObjectsV2](https://docs.aws.amazon.com/AmazonS3/latest/API/API_ListObjectsV2.html),
  [PutObject](https://docs.aws.amazon.com/AmazonS3/latest/API/API_PutObject.html) and
  [DeleteObject](https://docs.aws.amazon.com/AmazonS3/latest/API/API_DeleteObject.html) references: the request signing
  in [src/server/backup/s3.ts](src/server/backup/s3.ts) follows them, and its tests check it against the worked examples
  (with the documentation's example key `AKIAIOSFODNN7EXAMPLE`) on the first page. No AWS SDK code is used.
- The S3-compatible endpoints in [docs/backups.md](docs/backups.md) come from each provider's documentation:
  [Cloudflare R2](https://developers.cloudflare.com/r2/api/s3/api/), [Backblaze B2](https://www.backblaze.com/docs/cloud-storage-s3-compatible-api),
  [Wasabi](https://docs.wasabi.com/) and [MinIO](https://min.io/docs/minio/linux/index.html).
- USB sticks are mounted with systemd's [automount support in fstab](https://www.freedesktop.org/software/systemd/man/latest/systemd.mount.html).
- Backups use SQLite's [online backup API](https://www.sqlite.org/backup.html) through Node.js's `node:sqlite`.

## Alert notifications

The channels in [src/server/channels.ts](src/server/channels.ts) follow each service's own documentation:

- [ntfy: publishing](https://docs.ntfy.sh/publish/) (the `X-Title`, `X-Priority`, `X-Tags` and `X-Click` headers,
  access tokens, and RFC 2047 encoded header values)
- [Pushover Message API](https://pushover.net/api) (form fields and message priorities)
- [Telegram Bot API: sendMessage](https://core.telegram.org/bots/api#sendmessage) (HTML formatting) and
  [@BotFather](https://core.telegram.org/bots/tutorial)
- [Discord webhooks: execute webhook](https://discord.com/developers/docs/resources/webhook#execute-webhook) (embeds
  and allowed mentions)
- Email is sent with [Nodemailer](https://nodemailer.com) (MIT No Attribution); the setup notes link to its
  [SMTP options](https://nodemailer.com/smtp/) and to Google's [app passwords](https://support.google.com/accounts/answer/185833) help.

## Icons and images

- **[Lucide](https://lucide.dev)** (ISC licence: [src/web/public/LICENSE-lucide.txt](src/web/public/LICENSE-lucide.txt)):
  most interface icons in [src/web/app/components/Icon.tsx](src/web/app/components/Icon.tsx) are adapted from Lucide,
  as are the service icons in [src/web/app/pages/alerts/ChannelIcon.tsx](src/web/app/pages/alerts/ChannelIcon.tsx).
- **[Simple Icons](https://simpleicons.org)** (CC0): the GitHub and Discord logos in the top bar's Help menu
  ([src/web/app/components/HelpMenu.tsx](src/web/app/components/HelpMenu.tsx)). The logos are trademarks of GitHub and
  Discord, used only to link to BrewHooker's pages there.
- The BrewHooker logo and the pill illustration were drawn for this project.
- Preset badges are standard Unicode emoji, rendered by your device's emoji font.

## Screen images

- **[Inter](https://rsms.me/inter/)** by the Inter Project Authors (SIL Open Font License 1.1:
  [src/server/screen/fonts/OFL.txt](src/server/screen/fonts/OFL.txt)): the typeface the hub draws screen images in. The
  fonts in [src/server/screen/fonts](src/server/screen/fonts) are Inter 4.1 cut down to Latin, Greek and Cyrillic with
  [fontTools](https://github.com/fonttools/fonttools)' `pyftsubset` (keeping the licence in each font's name table), and
  are built into the server.
- **[resvg](https://github.com/linebender/resvg)**, through [@resvg/resvg-wasm](https://github.com/yisibl/resvg-js)
  (MPL-2.0, unmodified): turns the picture's SVG into pixels. It's WebAssembly, so the hub still only needs Node.
- **[jpeg-js](https://github.com/jpeg-js/jpeg-js)** (BSD-3-Clause): the baseline JPEG encoder, for screens such as
  GeekMagic's that decode JPEG but not PNG.
- The layout, colours, pill figure and icons are the app's own (see above), drawn again as SVG.

## Screen firmware

- **[TFT_eSPI](https://github.com/Bodmer/TFT_eSPI)** by Bodmer (FreeBSD licence, with Adafruit's BSD-licensed GFX
  parts): drives the weather clocks' and ESP32 boards' panels. Its fonts 2 and 4 are copied, unchanged, into
  [firmware/screen/src/fonts](firmware/screen/src/fonts) (with the licence) for the SDC2, which TFT_eSPI doesn't support:
  [lcd.cpp](firmware/screen/src/lcd.cpp) draws them the same way over ESP-IDF's `esp_lcd`.
- **[yanirta/sdc2-stock-clock](https://github.com/yanirta/sdc2-stock-clock)**, a community firmware for the SDC2 (its
  repository has no licence, so it was only read): its README gave the SDC2's chip, crystal, flash, layout and panel
  wiring as read from the stock firmware, and the stock update page's file names and size. No code was copied.
- The SD Pro clock's own firmware (V1.0.6, from its maker's download page) was taken apart to see what its update page
  does with a file (it installs anything, whatever its name) and how much room it makes, which the SDC2's is a port of.

## Libraries and tools

- Server: [Fastify](https://fastify.dev) with [@fastify/cookie](https://github.com/fastify/fastify-cookie),
  [@fastify/static](https://github.com/fastify/fastify-static) and [@fastify/websocket](https://github.com/fastify/fastify-websocket),
  [dbus-next](https://github.com/dbusjs/node-dbus-next) (talking to BlueZ), [web-push](https://github.com/web-push-libs/web-push),
  [MQTT.js](https://github.com/mqttjs/MQTT.js) (publishing to MQTT brokers and Home Assistant),
  [node-qrcode](https://github.com/soldair/node-qrcode) (MIT; the QR codes of the hub's addresses),
  [Nodemailer](https://nodemailer.com) (email alerts),
  [Zod](https://zod.dev), [pino](https://getpino.io), and Node.js's built-in `node:sqlite`.
- Web app: [React](https://react.dev), [uPlot](https://github.com/leeoniya/uPlot), [Vite](https://vite.dev),
  [vite-plugin-pwa](https://github.com/vite-pwa/vite-plugin-pwa) and [Workbox](https://github.com/GoogleChrome/workbox).
- Build and tests: [TypeScript](https://www.typescriptlang.org), [Vitest](https://vitest.dev), [Testing Library](https://testing-library.com)
  and [happy-dom](https://github.com/capricorn86/happy-dom) (component tests), [Playwright](https://playwright.dev)
  (end-to-end tests), [ESLint](https://eslint.org), [Prettier](https://prettier.io), [tsup](https://github.com/egoist/tsup),
  [tsx](https://tsx.is). The PNG app icons were rendered from the SVG logo with [resvg-js](https://github.com/yisibl/resvg-js).
  [Aedes](https://github.com/moscajs/aedes) runs an MQTT broker inside the MQTT tests (it isn't part of the app).
- On the Pi: [Raspberry Pi OS](https://www.raspberrypi.com/software/), [BlueZ](http://www.bluez.org/), Avahi,
  [systemd](https://systemd.io) (the service, its watchdog and `systemd-notify`),
  [Node.js from NodeSource](https://github.com/nodesource/distributions) and optionally [Tailscale](https://tailscale.com).
- In Docker: the official [Node.js images](https://hub.docker.com/_/node).
- Translations: plural forms follow the [Unicode CLDR plural rules](https://cldr.unicode.org/index/cldr-spec/plural-rules)
  (through the browser's `Intl.PluralRules`). The translations were drafted with AI help; corrections from native
  speakers are welcome.

## Releases, installing and updating

- **[usimd/pi-gen-action](https://github.com/usimd/pi-gen-action)** (MIT) runs **[pi-gen](https://github.com/RPi-Distro/pi-gen)**
  (BSD-3-Clause), the Raspberry Pi OS image builder, to make the experimental Raspberry Pi image. The custom stage in
  [deploy/pi-image](deploy/pi-image) follows pi-gen's stage conventions.
- **[softprops/action-gh-release](https://github.com/softprops/action-gh-release)** (MIT) publishes the GitHub releases,
  with GitHub's own [checkout](https://github.com/actions/checkout), [setup-node](https://github.com/actions/setup-node)
  and [upload-artifact](https://github.com/actions/upload-artifact) actions and the [GitHub CLI](https://cli.github.com).
- **[Renovate](https://github.com/renovatebot/renovate)** keeps the dependencies up to date.
- **[ShellCheck](https://www.shellcheck.net)** checks the shell scripts in CI.
- The changelog follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow
  [Semantic Versioning](https://semver.org); BrewHooker's own code compares versions and shows the changelog (no
  library).
- The self-update runs through a [systemd path unit](https://www.freedesktop.org/software/systemd/man/latest/systemd.path.html),
  and checks for releases with GitHub's [REST API](https://docs.github.com/en/rest/releases/releases#get-the-latest-release).

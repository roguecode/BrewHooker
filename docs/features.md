# Features

Everything BrewHooker does, in more detail than the [README](../README.md).

## Devices

- **Every pill, recorded around the clock.** Add as many pills as you like; each is recorded on its own, whether or not
  a brew is running. Readings are stored in SQLite on the Pi.
- **RAPT Bluetooth Thermometers too.** A RAPT Bluetooth Thermometer (KL24334) is found and added like a pill, and
  recorded once a minute: its temperature and signal on the dashboard, its own page, charts, TV mode, CSV export,
  webhooks, MQTT and Home Assistant, and temperature and "gone quiet" alerts. It has no gravity, battery or brews. Its
  Bluetooth format isn't published by KegLand; BrewHooker's decoding was worked out against the RAPT app's readings.
- **iSpindels.** An [iSpindel](./ispindel.md), the DIY Wi-Fi hydrometer, sends its readings straight to
  the hub over your Wi-Fi: gravity (from its own formula), temperature, tilt, battery voltage and Wi-Fi signal, with
  brews, charts, calibration, webhooks, MQTT and alerts like a pill. **Add device → iSpindel** can set one up for you:
  the hub finds it in setup mode, joins its hotspot for a minute and fills in its settings (only the ones it needs). Or
  set it up by hand, with every value to type (including the token the hub has made) on the same screen.
- **Tilts (experimental).** A [Tilt](./tilt.md) hydrometer of any colour (and a Tilt Pro) is found and added like a pill,
  and recorded once a minute: gravity and temperature, with brews, charts, calibration, webhooks, MQTT and alerts. Not
  tried with a real Tilt yet.
- **RAPT Laser Levels (experimental).** A [RAPT Laser Level](./laser-level.md) on a keg says how far down the beer is;
  BrewHooker turns that into litres left and how full the keg is, from the keg's size (set on its page). Its card has a
  bar, its page a chart of the volume, and webhooks, MQTT and Home Assistant get the volume, fill and distance. Not
  tried with a real one yet: its format comes from community projects.
- **RAPT Pressure Controllers.** KegLand's digital spunding valve and regulator, added with its thingName from
  brew.rapt.io like a Temperature Controller, and recorded once a minute: its pressure, with charts, CSV export,
  webhooks, MQTT and Home Assistant. Its temperature is its own, warmed by its electronics, so it's only on its page.
  Pressures can be shown in psi, kPa or bar, picked next to °C/°F. Its format was worked out from a recording of one
  regulating a keg.
- **RogueBrew Scales (new).** A [RogueBrew Scale](./roguebrew-scale.md) weighs your CO2 cylinders and kegs (up to four
  on one scale) so you can see what's left. The hub sets it up for you: plug it into the hub's USB and it downloads the
  firmware for its board and puts it on, or pick it up from its setup hotspot or your network. After that the scale
  updates itself when you press **Update** on its page. Each platform becomes a device showing what's left in kg or lb
  (a keg's in litres), how full it is, and its pours, refills and leaks. Its chart fills itself in from the scale's own
  log if the hub was away, and it has **Running low** and **CO2 leaking** alerts, webhooks, MQTT and Home Assistant,
  screens and CSV. It can be a Bluetooth relay as well, if you switch that on.
- **Keg up.** Keg a beer up under a Laser Level (or on a scale), with its name, style and ABV (filled in from a brew if
  you like), and its card shows how much of that beer went in, is left and has been poured. Its chart starts from when
  it was kegged, and earlier kegs are listed on its page. On a scale you pick the keg you're using and see live what the
  reading means with it, and CO2 has **New cylinder**. Kegs can be shown in litres, US gallons, UK or US pints, or a
  unit of each device's own (330 ml cans, say), picked next to °C/°F.
- **Add device.** One dialog for every kind of device, with a tab each: pills, thermometers, Laser Levels and Tilts
  heard nearby, ready to add, iSpindels sending to the hub or in setup mode, and RogueBrew Scales to set up.
- **Kind to Wi-Fi, with room to reach further.** The hub listens passively (BlueZ advertisement monitor), which leaves a
  Pi's shared Wi-Fi/Bluetooth radio far more time for Wi-Fi than ordinary scanning. It can listen with several adapters
  at once (a USB dongle closer to the fermenter) and take adverts from ESP32 relays running ESPHome (or a RogueBrew
  Scale), and shows how many of each pill's readings it catches. On a machine without Bluetooth (a container, say),
  switch it off and the hub hears devices through relays and iSpindels over Wi-Fi. See
  [docs/pi-setup.md](./pi-setup.md#7-bluetooth-passive-scanning-usb-dongles-and-relays) and [docs/relay.md](./relay.md).
- **Name your pills**, pick colours, fine-tune calibration offsets (or let the calibration wizard work them out from
  plain water and a thermometer you trust), archive or remove them.

## Brews

- **Brews.** Start a brew on a pill (now, or back-dated to when you pitched), and end it when you're done. Each brew
  keeps its own chart, OG (typed in, or taken from the pill once it has settled), current/final gravity, ABV (standard
  or strong-beer formula), attenuation, temperature range and notes. Brews can be edited, resumed and exported.
  See [docs/brewing.md](./brewing.md).
- **Predictions.** A fermentation curve fitted to each running brew shows its stage (lag, fermenting, finishing, done),
  the expected final gravity and when it should get there. The final ABV is called once the gravity stops moving.
- **Brew timeline.** Log dry hops, temperature changes, cold crashes, additions and notes; they show on the charts.
  Give one an end (now or planned) and the charts shade how long it lasts; hide any you don't want on the charts.
  Plan events ahead in a running brew (a dry hop on day 3) and be reminded when they start and end.
- **Alerts for one brew** and **profiles.** Give a brew alerts of its own (when fermentation starts, a gravity or
  attenuation to dry hop at, a day to take a sample), and make profiles of alerts and planned events, like a RAPT Pill
  profile, from scratch or from a brew, to start the next brew of its kind with.
- **Compare brews** side by side: overlay up to eight brews' gravity and temperature by days since they started.
- **Batch summary** for each brew: a one-page, printable (or save-as-PDF) summary, or copy it as plain text to share.

## Readings and charts

- **Every value the pill sends:** gravity, temperature, gravity velocity (points/day), battery, signal strength (in
  words, from Excellent to Very weak, with the dBm alongside), tilt, raw accelerometer, firmware and device type, plus
  the interval the hub has learned for each pill.
- **The pill's numbers, or BrewHooker's: your choice per pill.** By default everything is the pill's own. You can
  switch on gravity worked out by BrewHooker from the tilt (with your own calibration points), BrewHooker's own
  velocity (a straight line through the last 6–72 hours) and light or strong smoothing, and compare both side by side
  before you switch. Readings where the pill doesn't look like it's floating are flagged, greyed out on the charts and
  left out of brew stats and gravity alerts. See [docs/calibration.md](./calibration.md).
- **Charts you can explore:** point at a line (or tap it) to see the readings there in a box beside the pointer, drag
  across them or pinch to zoom, pan with the overview strip, double-tap to see it all; ranges from 6 hours to
  everything (or pick dates), brew events marked, the pill's own values as a dotted line when BrewHooker's are in use,
  smoothing for the eye (**Smoothing − / +**, which changes only the drawing) and PNG export. Knocked the pill while
  adding hops? Zoom in on the spike and **Exclude this range**: the charts draw a dashed curve through it from the
  readings either side (point at it to see the range, or put it back), while the readings themselves are kept. The
  dashboard's cards, TV mode and image links draw the same curve. **Exclusions** under the chart switches back to the
  readings in that browser.
- **CSV export** of a pill's readings or a brew.

## Webhooks, MQTT and alerts

- **Webhooks** with presets for popular brewing services (each marked verified or untested), a `{{variable}}` template
  with live preview, custom headers, methods and body formats, per-webhook frequency, on/off switch, choice of pills,
  "only while brewing", skipping readings that look wrong, "only send when something changes", all pills in one
  request, pause, duplicate, import/export, optional catch-up after an outage, test sends, retries and a delivery log.
  See [docs/webhooks.md](./webhooks.md).
- **Read-only API** with API tokens for your own scripts and dashboards. See [docs/api.md](./api.md).
- **MQTT and Home Assistant.** Publish every reading to an MQTT broker. With Home Assistant discovery each pill shows up
  as a device with gravity, temperature, battery and brew sensors, no YAML needed. Without MQTT, the Home Assistant
  webhook preset feeds automations, or sensors you define in YAML. See [docs/home-assistant.md](./home-assistant.md).
- **Alerts**: too warm/cold, target gravity reached, fermentation starting, slowing down or speeding up (points a day),
  an attenuation or a day of the brew reached, fermentation finished (gravity stable), low battery, pill gone quiet,
  marked on the pill's and the brew's charts where they went off and cleared. Each can say what to do and note itself
  on the brew's timeline. Sent as browser notifications and through ntfy, Pushover, Telegram, Discord or email, chosen
  per alert. The bell in the top bar glows until they're acknowledged (which happens by itself when their brew ends), and
  screens show a warning sign. See [docs/alerts.md](./alerts.md).

## Screens

- **TV mode** (`#/kiosk`): big, full-screen readings for a spare screen or TV, rotating through the pills when they don't
  all fit, keeping the screen awake where the browser allows it.
- **Pictures for small screens.** **Image link**, on the dashboard and on each pill's page, makes a web address for a
  picture of every pill (or of one) that a screen showing images from the web can load: a GeekMagic mini screen, an
  ESPHome display, an e-paper frame. Pick the screen's size (or a preset), what's on it (readings, the brew and its
  progress, a graph, battery and signal), dark or light in any of the colours, and PNG, JPEG or BMP, with a live
  preview. The hub draws a fresh picture, in the app's look, each time the screen loads it. See
  [docs/screens.md](./screens.md).
- **BrewHooker screens.** Plug in a Smart weather clock or a GeekMagic Ultra (a little 240 × 240 Wi-Fi desk screen),
  or plug an
  ESP32-2432S028 2.8" board (320 × 240) into the hub's USB, press **Add a screen** under **Screens**, and the hub puts its
  own firmware on it, connects it to your Wi-Fi and shows a pill (or all of
  them) on it, designed like an image link. It looks after the screens from then on: their status, new firmware with
  **Update all**, finding them again on the network, and putting their original firmware back. A pill's page shows the
  screens showing it. A hub that can't switch Wi-Fi (in Docker) sets them up from a browser instead. See
  [docs/rapthooker-screens.md](./rapthooker-screens.md).

## The app

- **Installable app** (PWA) on phones and computers. SG/°P and °C/°F per browser (or the hub's defaults), an Auto,
  Dark or Light theme in your choice of colours: Violet, Ocean, Hops, Amber, Rosé or Graphite, and on a big or
  ultrawide screen, Wide or Full width pages with bigger charts (Settings → Hub → This browser, or the top bar menu).
  Opens offline with the last readings this browser saw, clearly marked as saved.
- **Your dashboard, your way.** Drag the cards into your own order (press and hold one first on a phone), or use
  Arrange's arrow buttons, switch to a compact list, or show only the pills with a brew on the go. A step-by-step guide
  gets a new hub going, ticking itself off as you create the PIN and add your first pill. Each card's small chart covers
  its brew (or the beer on tap) from the start, or else the last 24 hours, and TV mode's do the same.
- **Open it on your phone** by scanning a QR code of the hub's address (Settings → Open on another device).
- **Name your hub** and pick its default units, how many decimals readings are shown with (SG to 3 or 4 decimals, °P
  and temperatures to 1 or 2) and the ABV formula (the standard one or one for strong beers). Problems
  the hub notices (a full SD card, Bluetooth trouble) show as a banner at the top.
- **In your language:** English, Deutsch, Español, Français, Italiano, Nederlands, Polski and Português (Brasil),
  following the browser or picked per browser. See [docs/translations.md](./translations.md) to improve one.
- **Help** is a click away: the **?** in the top bar links to the BrewHooker Discord server and GitHub.
- **Accessible:** works with the keyboard and screen readers, with large touch targets on phones and less motion for
  people who ask their device for it.
- **Owner PIN** for changes; anyone on your network can look. Works with Tailscale for HTTPS and access away from home.

## Looking after itself

- **Nothing gets lost to restarts.** Crashes, power cuts, reboots and updates don't stop a brew: the hub picks up where
  it left off and the downtime simply shows as a gap in the chart. The Pi has no clock battery, so readings are held
  until the clock has been set from the network.
- **Looks after itself.** A systemd watchdog restarts the hub if it ever hangs, and Bluetooth is switched off and on if
  it gets stuck. It warns about low storage, a stopped
  Bluetooth, an unsynced clock or a failed backup (with what to do), compacts its database now and then, and trims old
  logs if the disk nearly fills up. A log viewer, a restart button and a diagnostics file (with addresses, names and
  secrets taken out) to attach to an issue are under Settings. See
  [docs/pi-setup.md](./pi-setup.md#troubleshooting).
- **Backups.** A copy of everything every night, kept on the Pi and copied to a USB stick and/or S3-compatible storage
  (Amazon S3, Cloudflare R2, Backblaze B2, MinIO...), plus a weekly CSV export of your brews. Download a copy any time
  and restore one from the app. See [docs/backups.md](./backups.md).
- **One-line install, and updates from the app**, which go back to the version you had if the new one doesn't start.
  A "What's new" note after each update.

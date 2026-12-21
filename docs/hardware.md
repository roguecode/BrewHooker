# What to run RaptHooker on

RaptHooker runs on a Raspberry Pi, any Linux machine or Docker, and (in progress) an ESP32-P4 board, with a touch
screen or with Ethernet. Settings > Hardware shows what yours runs on and which of these it has.

| Feature                                   | Raspberry Pi | Linux PC | Docker | ESP32-P4, screen | ESP32-P4-NANO |
| ----------------------------------------- | :----------: | :------: | :----: | :--------------: | :-----------: |
| Bluetooth: pills, thermometers, Tilts     |      ✅      |    ✅    |  ✅¹   |        ✅        |      ✅       |
| Bluetooth relays                          |      ✅      |    ✅    |   ✅   |        ✅        |      ✅       |
| Recording a new Bluetooth device          |      ✅      |    ✅    |  ✅¹   |   relays only    |  relays only  |
| iSpindels sending readings                |      ✅      |    ✅    |   ✅   |        ✅        |      ✅       |
| Webhooks                                  |      ✅      |    ✅    |   ✅   |        ✅        |      ✅       |
| MQTT and Home Assistant                   |      ✅      |    ✅    |   ✅   |        ✅        |      ✅       |
| Email notifications                       |      ✅      |    ✅    |   ✅   |        ✅        |      ✅       |
| Browser notifications (needs HTTPS)       |      ✅      |    ✅    |   ✅   |     not yet      |    not yet    |
| Pictures for screens                      |      ✅      |    ✅    |   ✅   |        ✅        |      ✅       |
| Setting screens and iSpindels up for you  |      ✅      |   ✅²    |   ❌   |       ✅⁴        |      ✅⁴      |
| Backups on the hub and to S3 storage      |      ✅      |    ✅    |   ✅   |        ✅        |      ✅       |
| Backups to a USB stick                    |      ✅      |    ✅    |   ❌   |     not yet      |    not yet    |
| Updating itself from the app              |      ✅      |    ✅    |  ❌³   |        ✅        |      ✅       |
| Access away from home (Tailscale)         |      ✅      |    ✅    |   ✅   |     not yet      |    not yet    |
| Its own screen                            |      ❌      |    ❌    |   ❌   |        ✅        |      ❌       |
| Moving your data to another of these hubs |      ✅      |    ✅    |   ✅   |        ✅        |      ✅       |

1. Through the host's Bluetooth (BlueZ): see [docker.md](docker.md).
2. With NetworkManager, or on Windows.
3. Pull the new image instead.
4. Over Wi-Fi. Not over USB yet, which the ESP32-2432S028 board needs the first time.

## Raspberry Pi

The best supported, and what the installer sets up: a Pi 3B+, 4, 5 or Zero 2 W with Raspberry Pi OS Lite. See
[pi-setup.md](pi-setup.md).

## ESP32-P4 board

A small board that runs the hub by itself, with no SD card image to flash or Linux to look after, and keeps working
through power cuts. It's being built for the
[Guition JC4880P443C](https://www.aliexpress.com/item/1005009618259341.html) (ESP32-P4, 32 MB of RAM, a microSD card for
the data, Wi-Fi and Bluetooth through an ESP32-C6, and a 4.3" touch screen). Backups move between it and a Pi either way.
To set one up: [esp32-setup.md](esp32-setup.md).

The first time you plug it in, its screen sets it up: its name, the Wi-Fi, the time zone and the units. A phone can do
that instead, on the board's own Wi-Fi. Then it shows your pills one to a page, as a grid or as a
list: swipe between pages, or tap a pill for its chart and readings. The sliders button shows the hub's address (with a
QR code) and its status, and sets what the screen shows, how often it turns the page, the charts' range, the
brightness and its colours: dark or light, in any of the app's palettes. It also changes the Wi-Fi, and has a demo
mode: made-up brews to show the screen off, while your own
devices keep recording. Settings > Danger zone, or a button held down on its screen, puts it back as it came, for when
it goes to someone else.

Boards come with a v1.3 or a v3 ESP32-P4 chip. Both work, each with its own firmware, which the hub picks itself when
it updates. Newer boards have v3, which is a little faster.

The [Waveshare ESP32-P4-NANO](https://www.waveshare.com/wiki/ESP32-P4-NANO) is the same without a screen, with an
Ethernet port. Newer ones have an ESP32-C5 in place of the C6, with 5 GHz Wi-Fi too; the same firmware runs on both.
With a cable in it's on your network straight away: open `brewhooker.local` and set it up in the app. Without one, its
own Wi-Fi (`BrewHooker-XXXX`, password `brewhooker` until you change it in Settings > Hardware) comes on after half a
minute for a phone to set it up, and again if it's been off its network for 10 minutes. The password is also in
`hotspot-password.txt` on its microSD card. If the card isn't FAT32 (cards over 32 GB come as exFAT), its Wi-Fi comes
on too, and its page formats the card. With a C5, the board is off your network and doesn't record while its own Wi-Fi
is on, and your phone loses it while the board joins your Wi-Fi: the page tells you where to find it after.

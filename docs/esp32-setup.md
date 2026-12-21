# Setting up an ESP32-P4 board

BrewHooker can run on a small ESP32-P4 board instead of a Raspberry Pi. There's no Linux to look after, and power cuts
don't hurt it. What it can and can't do next to a Pi: [hardware.md](hardware.md).

## What you need

- One of these boards:
  - [Guition JC4880P443C](https://www.aliexpress.com/item/1005009618259341.html), with a 4.3" touch screen
  - [Waveshare ESP32-P4-NANO](https://www.waveshare.com/wiki/ESP32-P4-NANO), with Ethernet and no screen
- A microSD card of 32 GB or less, for the data. Bigger cards come as exFAT, which the board can't use until it's
  formatted.
- A 5 V power supply of 2 A or more, and a short USB-C cable. A weak supply can make the board restart.
- A computer with Chrome or Edge, to install it.

## Installing

1. Put the card in the board.
2. Plug the board into the computer with a USB-C cable that carries data. The JC4880P443C has two USB-C ports and only
   one works for this: if the board isn't listed in the next step, try the other.
3. Open the [installer](https://roguecode.github.io/BrewHooker/), pick your board, press **Connect**, choose the
   board's port and press **Install**. It takes a couple of minutes, then the board starts BrewHooker.

After that it updates from the app, in Settings → Updates, as a Pi does. Installing again keeps everything, as the data
is on the card.

### Without the installer

Each [release](https://github.com/roguecode/BrewHooker/releases/latest) has a file ending in `-full.bin` for each board
and chip revision. Install [esptool](https://github.com/espressif/esptool) (`pip install esptool`) and ask the board
which revision it has, with its port (`COM5`, say, on Windows, or `/dev/ttyACM0` on Linux):

```bash
python -m esptool --port COM5 chip_id
```

It prints `ESP32-P4 (revision v1.3)`, or v3.something. v1 takes the `p4rev1` file and v3 the `p4rev3` one:

```bash
python -m esptool --port COM5 write_flash 0x2000 rapthooker-<version>-jc4880p443c-p4rev1-full.bin
```

esptool won't write a file meant for the other revision.

## The first start

- **JC4880P443C**: its screen asks for a name, your Wi-Fi, the time zone and the units. **Set it up from a phone** does
  the same on your phone instead, over the board's own Wi-Fi.
- **ESP32-P4-NANO**: with an Ethernet cable in, it's on your network straight away. Without one, after half a minute it
  starts its own Wi-Fi, `BrewHooker-XXXX`, with the password `brewhooker`. Join it from a phone and a page asks for your
  Wi-Fi. Change that password afterwards in Settings → Hardware. It's also in `hotspot-password.txt` on the card.

Then open `http://brewhooker.local` (or the name you gave it), set an owner PIN and add your devices.

## Moving from a Pi

On the Pi, press **Download a copy now** in Settings → Backups. On the board, press **Restore…** there and upload it
([backups.md](backups.md#restore)). It works the other way round too.

Switch the Pi off and give the board the Pi's name (`brewhooker`, or `rapthooker` for hubs set up before the rename),
so bookmarks and Home Assistant find it. The board answers on port 80, not 8080 like a Pi, so relays, iSpindels and
anything else you pointed at `:8080` need the address without it.

## If something's wrong

- **It stays dark after installing**: check the power supply and cable, then install again.
- **It restarts by itself**: Settings → Logs says why it last started. "A power dip" means the supply or cable is too
  weak.
- **It won't join your Wi-Fi, or anything else**: the board keeps a log on the card, in the `logs` folder. Take the
  card out and send those files with an [issue](https://github.com/roguecode/BrewHooker/issues). On the JC4880P443C,
  **Phone access** in its settings has a page that downloads them too.

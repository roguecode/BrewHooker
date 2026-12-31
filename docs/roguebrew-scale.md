# RogueBrew Scales

A RogueBrew Scale sits under a CO2 cylinder or a keg and weighs it all day (up to four of them on one scale), so you can
see how much is left without lifting anything. It can be a Bluetooth relay for the hub too.

The scale is its own project, and BrewHooker is one of the things it works with. Its firmware is
[RogueBrewScaleFirmware](https://github.com/roguecode/RogueBrewScaleFirmware), whose README is the scale's own
documentation: its lights and buttons, its web page, its API and the webhooks it can send by itself. Its releases have
the firmware for each board it runs on.

This page is about using one with the hub.

## Adding it to the hub

Each scale has a **setup code**: ten letters and digits, on a label on the scale with a QR code. It's the password of
the scale's setup network, and with it the hub can take a scale over from another hub without anyone pressing anything.
Type it in, or paste what the QR code says. Where the browser can read QR codes (Chrome or Edge over HTTPS), **Scan the
label** reads it from a photo. The hub keeps the code of each scale it has set up.

On the dashboard, press **Add device** and open the **RogueBrew Scale** tab. The hub looks for scales in four places
and lists whatever it finds:

- **Plugged into this hub.** Plug the scale into one of the hub's USB ports. Pick it, choose the Wi-Fi it should join
  (the hub suggests its own) and give it a name, then press **Set it up**. A scale that runs its firmware already just
  gets the Wi-Fi details and the hub's key over USB, and keeps its calibration. That works for a scale another hub has
  too, and for one closed in its base.

  A brand new board gets its firmware first: hold its **BOOT** button while you plug it in (only the first time). The
  hub works out which board it is from its chip, downloads the firmware for that board from the newest release of the
  [firmware](https://github.com/roguecode/RogueBrewScaleFirmware/releases) (a pre-release only if nothing else has been
  released yet), checks it (its size, MD5 and SHA-256, that it's for that board and chip, and the flash layout) and puts
  it on. Then it waits for the board to start, hands it the Wi-Fi details over USB and finds it on your network. The
  hub keeps the firmware it downloaded (in `scale-firmware` in its data folder), so it can set up another board of the
  same kind without the internet. If the firmware runs on more than one board with the same chip, the hub asks which it
  is. This needs esptool on the hub, which the Pi installer adds for you.

  Once it's set up, the hub shows the scale's setup code, to write down or print on a label. Putting the firmware on
  leaves a board's setup code alone.

  A scale on newer firmware also has **Open its setup hotspot** (for 15 minutes) and **Factory reset** here, for when
  its BOOT button is out of reach.

- **In setup mode nearby.** A scale that isn't on Wi-Fi opens its own network, called `RogueBrew-Scale-XXXXXX`, with its
  setup code as the password. The hub joins that network for about a minute to set the scale up, just as it does for
  screens and iSpindels. If Wi-Fi is
  the hub's only connection it drops off your network while it does this, and the page reconnects by itself when it's
  back. To open it again on a scale that's on Wi-Fi, unplug it and plug it back in three times, a few seconds unplugged
  each time, or hold BOOT for 3 seconds. A scale also opens it for 2 minutes each time it starts, so the hub doesn't
  list one it already has, or one that's on your network.
- **On your network.** A scale that's on your Wi-Fi already (set up from its own page, say) is found by its name,
  `rb-scale-xxxxxx` (the end of its MAC address). If no other hub has it, it's added straight away. If another hub has
  it, or it has an admin password, press **Take it over** and enter its setup code. Without the code, its light blinks
  (purple, or yellow and green taking turns on the RogueBrew Scale board) and you have 2 minutes to press its BOOT
  button briefly.
- **By its address.** Type in its IP address if the hub can't find it by itself, with its setup code if another hub has
  it.

Scales only use 2.4 GHz Wi-Fi, and the network has to reach the hub. Guest and IoT networks often keep devices apart, so
a scale on one may join fine but never get through to the hub.

## Its platforms are devices

Each platform that's switched on becomes a device, named after the platform. Open its page from its card on the
dashboard; everything about the scale is under **Scale**:

1. **Zero and calibrate it**, once: press **Start** under **Zero and calibrate**, take everything off and press
   **Zero**, then put on something you know the weight of, type in its weight and press **Calibrate**.
2. **Tell it what's on it**: a CO2 cylinder, a keg or something else, what the container weighs empty and how much it
   holds when full (or put it on empty and press **It's on, empty**, then full and **It's on, full**).
3. **Choose when to warn you**: running low (15 % to start with) and a cylinder's leak rate.

The scale keeps these settings itself, and the hub keeps a copy. You can switch the scale's other platforms on and off
there too, and **Find it** blinks its light.

## What it reports

The scale sends the hub what it logs (the weight on each platform, averaged over a minute) and whatever it notices:
pours from a keg, refills, a container taken off and put back, running low, empty, a leak and load cell faults. If the
hub was switched off or couldn't reach it for a while, the hub fills in the gap from the scale's own log (up to a week),
and on newer firmware adds what the scale noticed then too.

What's stored is the weight on the platform. What's left is worked out from it when it's shown, with the settings of the
keg or cylinder that was on then, or for a beer [from its pours](#whats-left). A platform shows what's left in kg or lb (a keg's in litres, pints or a unit of your
own), how full it is, its chart, what it noticed, how fast it's been losing weight and how much went today. It works like
any other device:

- [Alerts](alerts.md): **Running low** and **CO2 leaking**.
- [Webhooks](webhooks.md): `weight_g`, `contents_g` (and their `_kg` versions), `fill_percent`, a keg's `volume_l` and
  the beer in it (`keg_name`, `keg_left_l` and so on). A scale doesn't measure temperature, so `temperature` is null.
- [MQTT and Home Assistant](home-assistant.md): what's left, the weight, how full it is, the loss rate and a keg's
  volume.
- [Screens](screens.md), the CSV export and the [API](api.md) (devices of kind `scale`).

## Passing on Bluetooth

If a RAPT device or Tilt is too far from the hub but near the scale, the scale can pass on what it hears, like an
[ESPHome relay](relay.md). That's off until you turn it on: open the scale's page and switch on **Pass on what it hears
over Bluetooth** under **Scale**. It stays as you set it, also through updates and setting the scale up again. Removing
the scale and adding it back starts with it off.

It leaves a RogueBrew Scale board short of memory. While it's on, the board can't check for updates or send webhooks of
its own to `https` addresses, like Discord. The hub's webhooks work as usual. To update the scale, switch it off first. A
SuperMini has more memory and does it all.

The hub gives each scale a relay token of its own for this, listed under **Settings → API tokens**.

## Keg up

Put the keg on the platform and press **Keg up** on its page.

1. **Pick the keg you're using.** A live reading shows what's on the scale means with that keg, like **18.0 L, 95% full**,
   with the sum behind it and whether it has settled. If it doesn't make sense, like 130% full or lighter than the empty
   keg, it says so. That usually means it's another type.
2. **Say what the beer is**: its name, style and ABV, or fill them in from a brew. They're all optional. If it was kegged
   a while ago, tick **It was kegged earlier** and say when.
3. Press **Keg up**. The scale is set up for that keg too.

From then on its card and its chart are about that beer, starting from when it was kegged. The chart marks when each beer
was kegged up. When it runs out, press **Keg empty**, or just keg up the next one.

You can keg up before or after filling the keg: **Went in** is the fullest it reads in the next 6 hours.

Each keg keeps its own empty weight, size and density. So if the next beer goes in a different keg, the last one's chart
stays right. If you got the keg wrong, press **Edit** on it, on tap or under **Earlier kegs**. Changing **What's on it**
under **Scale** changes the keg that's on too, unless you tick **It's a different keg**: then that one is
marked empty and stays as it was.

### What's left

A load cell wanders. In the first days after a keg goes on, its weight can drift by half a kilo with nothing poured. A
pour only takes seconds, so the scale still measures that well.

So on newer scale firmware, what's left in a beer is what went in, less everything poured, purges too. That's the figure
on its page and card, on screens, and in alerts, webhooks and Home Assistant. It still counts when the keg is lifted off.

The keg's panel says what the scale itself reads next to it. On the chart, what's left goes down in steps, and **By
weight** adds a line of what the scale read. The CSV has both. If the hub only hears of a pour later, after an outage
say, the chart is put right.

Beer that goes without being poured, like while the scale is off, comes off too, but isn't listed as a pour. Beer you put
in later counts from then on. Something that only rests on the keg for a while doesn't count. If you calibrate the scale
with a keg or a cylinder on, its whole chart and CSV go by the new calibration.

If a keg goes back on a few hundred grams lighter or heavier, the scale's own page asks if it's a new one. Keg up here, or
say **Same keg as before** there. What's left stays as it was until you do.

CO2 cylinders, platforms with nothing kegged up and scales on older firmware go by the weight.

### Pours

A glass is often filled in several goes, with a purge first or a top-up after. The scale works out which go together, and
**What it noticed** lists each drink once: how much it came to, each go, and what was run off to purge the line, which
isn't counted.

More is the same drink if it starts within 60 seconds of the tap closing and the glass stays within 600 ml. If you pour
differently, change that under **Scale**, in **How pours are counted**. Most people won't need to, and it only affects
pours from then on:

- how soon the next pour has to start to be the same drink
- the biggest drink
- a small pour (100 ml or less): it tops up a drink, or purges the line before one
- the smallest amount that counts at all

Scales on older firmware list every go on its own.

### New cylinder

A CO2 cylinder has the same thing, called **New cylinder**. Press it whenever you change the cylinder to see how much gas
you've used from each one. Its empty weight is stamped on it, often after **TW** or **TARE**.

### On the scale as well

A scale on newer firmware keeps its kegs itself. Keg up here or on the scale's own page, and it's in both. The same goes
for changing one, marking it empty and deleting it. If the scale is off, the hub gives it the change once it's back. Only
the hub knows which brew a beer came from.

Once a hub has the scale, its own page only lets you change things with its password. If you want to keg up there, set one
on its page first, under **Settings → This device → Password**.

- **Adding a scale that has kegs already** brings them in, with the last week of readings for what's on it. If the same
  beer was kegged up on both within a day (the same name, or one without), that's one keg: the scale's, with whatever it
  leaves out from the hub's. Otherwise the one kegged up last is what's on, and the other ended then.
- **If both were changed while they couldn't reach each other**, each detail changed on one side goes to the other. If
  both changed the same one, the scale's is kept.
- **If the scale is reset**, the hub keeps its kegs and gives the scale back the one that's on, once its platform is
  switched on and set to a keg (or CO2) again.
- The scale keeps its last 100 kegs. The hub keeps them all.

On older firmware the kegs are only in the hub, and the scale has to be on when you change which keg it's weighing.

### Your kegs and cylinders

A type is a name, how much it holds and what it weighs empty. A few common ones are built in, but their weights are
approximate. Kegs vary by a few hundred grams, so weigh yours empty if you can. A type without an empty weight is one
nobody gives a reliable figure for: weigh it.

Add your own while kegging up (**Add a keg type…**, which can take the empty weight from the scale) or under **Settings →
Kegs and cylinders**. Changing or deleting a type doesn't change kegs you've already kegged up.

Scales on newer firmware have your types too, so you can pick them on the scale's page. A scale keeps 12, each with an
empty weight; the rest stay in the hub. If you add a scale with a type of the same name, the hub's is kept.

## Updates

The scale updates itself, from its firmware's releases on GitHub, so the hub doesn't need new firmware of its own. It
looks for a newer version every day, and its platforms' pages say when it has found one (**1.1.0 available**). A
RogueBrew Scale board can't look or update while it's [passing on Bluetooth](#passing-on-bluetooth).

- **Update to …** has the scale download and install it, then restart on it. The hub waits for it to come back on the
  new version. Its settings, calibration and log stay as they were.
- **Check for updates** has it look now.
- **Include betas** offers it pre-releases of its firmware too, for trying out what's coming. Switch it off to go back
  to releases only (it moves to the next release once there's one newer than the beta it's on).

## Removing it

- **Remove platform**, under **Platform settings**, deletes that platform's device and its readings, and switches the
  platform off on the scale. If it's the scale's only one, the scale is removed too.
- **Remove scale**, under **Scale**, takes every one of its platforms off the hub along with their readings, and tells
  the scale to forget the hub. If the scale is offline, it's told the next time it reports.

To keep the readings, archive the platforms instead.

## If something's not right

- **"The hub couldn't get the scale firmware from GitHub"** when setting a new board up over USB: the hub needs the
  internet to download the firmware the first time. Once it has, it keeps it for the next board. If it says the
  firmware's releases aren't public, there's nothing to download yet: a board that already runs the firmware can still
  be set up over USB.
- **"Not calibrated"**: until it's calibrated, the numbers don't mean much. See [Its platforms](#its-platforms-are-devices).
- **Its clock isn't set**: a scale only logs once it knows the time. It normally gets it from the internet, and if it
  can't, the hub gives it the time as soon as it reports.
- **It doesn't come back after setting up over USB**: a board put in its boot loader by holding BOOT stays there until
  it's reset. Press its RESET button, or unplug it and plug it back in.
- Anything else about the scale itself (its lights, wiring, load cells): see the
  [firmware's README](https://github.com/roguecode/RogueBrewScaleFirmware#readme).

## Trying it without one

In development mode (`npm run dev:server` without a config file), the hub has three pretend scales to play with: one in
setup mode, one already on the network with two platforms (a CO2 cylinder and a keg), and one another hub (Shed) has.
Their setup code is `BREWDAY234`, and Shed's BOOT is pressed by itself 10 seconds after the hub asks for it. They all
have a pretend newer firmware to update themselves to. There's a pretend board on USB too, with pretend firmware, so
nothing is downloaded. They all know the Wi-Fi `Brewery` (password
`hops-and-barley`). See [development.md](development.md), which also says how to try firmware you've built yourself.

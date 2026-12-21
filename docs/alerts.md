# Alerts

Alerts tell you when something needs your attention: the beer gets too warm or too cold, it reaches its target
gravity, fermentation starts, slows down or looks finished, a pill's battery is low or a pill goes quiet. Add them under
**Alerts → New alert**, and choose under **Where alerts go** how they reach you. A brew can also have
[alerts of its own](#alerts-for-one-brew), and [planned events](#reminders-of-planned-events) that remind you.

## Kinds of alert

| Alert                      | Fires when                                                                                                                             |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| **Temperature above**      | The temperature goes over the threshold. It clears once it's 0.5 °C below again.                                                       |
| **Temperature below**      | The temperature drops under the threshold. It clears once it's 0.5 °C above again.                                                     |
| **Gravity reaches**        | The gravity drops to the target (it clears if it rises 3 points above it).                                                             |
| **Fermentation stable**    | The gravity has moved less than _N_ points over the window (48 hours unless you change it).                                            |
| **Fermentation slows**     | The gravity drops fewer than _N_ points a day. It clears once it's dropping a point a day faster (or half _N_ faster, if that's less). |
| **Fermentation speeds up** | The gravity drops more than _N_ points a day. It clears once it's dropping a point a day slower (or half _N_ slower, if that's less).  |
| **Fermentation starts**    | Once a brew: the gravity has dropped _N_ points from where the pill started (3 unless you change it).                                  |
| **Attenuation reaches**    | Once a brew: it's _N_ % attenuated, from the brew's OG (50 % is about when a dry hop goes in for biotransformation).                   |
| **Days into the brew**     | Once a brew: _N_ days after it started (a reminder: take a sample on day 10, say).                                                     |
| **Battery below**          | The battery drops under the percentage (it clears 5% above it).                                                                        |
| **Pill goes quiet**        | Nothing has been heard from the pill for _N_ minutes.                                                                                  |
| **Running low**            | A keg or CO2 cylinder (on a [scale](./roguebrew-scale.md), or under a Laser Level) gets less full than the percentage.                 |
| **CO2 leaking**            | A cylinder on a [scale](./roguebrew-scale.md) loses more than _N_ grams an hour while it's just sitting there.                         |

**Running low** and **CO2 leaking** are about the container, not a brew, so they go off whether you're brewing or not.

A gravity point is 0.001: 1.012 is 12 points above water (1.000), and 1.050 to 1.038 is a drop of 12 points.
"Fermentation slows" and "Fermentation speeds up" go by the pill's velocity, the one its page shows (the pill's own, or
BrewHooker's if you've picked that: see [calibration](./calibration.md)). The threshold is how many points a day the
gravity is dropping, so a velocity of −12 /day is 12 points (0.012) a day, and it has to be more than 0. For example,
"Fermentation slows" at 10 tells you fermentation is nearing its end, so you can plan the next step. A gravity that
isn't dropping at all, or is rising, counts as slower than any threshold. Right after pitching the gravity isn't
dropping yet either, but a velocity can still say it is: a tenth of a point in an hour is 2.4 points a day, and the
velocity can include readings from before the brew. So while a brew is running, both wait until the gravity is 2 points
below where the pill started (what it read in its first hours in the wort, as for **Fermentation starts**), and a
"Fermentation speeds up" that went off before then clears while the gravity is within a point of the start. While one
waits, the brew's page and the Alerts page say which gravity it's waiting for. If the velocity is already past the
threshold when the wait ends, it goes off straight away, at whatever speed the gravity is dropping by then (3.2 points a
day for one set at 0.1, say), and the notification says it waited. Either velocity is a trend over hours, so these
alerts follow a change a little late, and a small threshold (a few points a day) can be set off by the pill's normal
drift. To be told when fermentation gets going, use **Fermentation starts** rather than a small "Fermentation speeds
up".

### Steps in a brew

**Fermentation starts**, **Attenuation reaches** and **Days into the brew** are steps in a brew. They only watch a
running brew (whatever **only while a brew is running** says), go off once in each brew and don't clear, so there's no
"back to normal" and no **Don't repeat for**. The next brew on the pill gets them afresh.

"Fermentation starts" measures the drop from what the pill read in its first hours in the wort (the automatic OG, see
[Brewing](./brewing.md#original-gravity-og)), even when you've typed in an OG: a hydrometer's OG can be a few points
off the pill's, which would look like a drop straight away. "Attenuation reaches" goes by the brew's OG, the one you
typed in or the pill's, as the brew page's attenuation does.

### What to do, and the brew's timeline

Any alert can say **what to do** ("Add the dry hops"): it goes first in the notification, before what happened
("Add the dry hops — Hazy IPA is 50% attenuated: Kveik is at 1.0250, from an OG of 1.0500"). And any alert can be set
to **note it on the brew's timeline**: each time it goes off during a brew, it's added to the brew's timeline as a
note, marked _From an alert_, which stays with the brew (the list of recent alerts only keeps the latest 500). The
alert itself is marked on the charts: the eye next to its note takes it off and puts it back, and deleting the note takes
it off too. The note is left out of profiles saved from the brew, as it says what happened in that brew. The steps in a
brew start with it on.

As you type a threshold for these alerts and "Fermentation stable", the alert editor says what it means in SG
("Alerts when the gravity drops by less than 0.0005 in a day (that's 1.0500 to 1.0495)", for 0.5), where it clears,
and what else decides when it goes off.

Each alert can watch all pills or just some, and can be limited to **only while a brew is running**. **Don't repeat
for** stops an alert that clears and fires again from notifying you more often than that.

Gravity alerts ignore readings that look wrong: a pill lying on its side out of the beer still sends a gravity worked
out from its tilt, which can be nonsense like 0.2. "Gravity reaches", "Fermentation stable", "Fermentation slows",
"Fermentation speeds up", "Fermentation starts" and "Attenuation reaches" wait for a real reading instead. Temperature,
battery and "goes quiet" alerts still use those readings.

## Alerts for one brew

A brew's page has **Alerts for this brew**: alerts that watch that brew alone, from the moment it starts, with
values for that recipe (dry hop at 1.020 for this IPA, a lager that mustn't go over 12 °C). They're any of the kinds
above, with **what to do** and **Send to** like any alert, but no pills to pick: they watch the brew's pill while the
brew runs, and stop when it ends. They're kept with the brew (in its [profile](./brewing.md#profiles) too, if you save
one) and deleted with it. The section also lists the alerts from the Alerts page that watch the brew too.

## Reminders of planned events

An event on a running brew's timeline can be planned ahead (a dry hop on day 3, a cold crash next Monday): its time can
be in the future. Tick **Remind me at its start and end** and the hub notifies you everywhere alerts go when its
time comes ("Hazy IPA: Dry hop. Time for the dry hop: 100 g Citra"), and again at its end if it has one ("Time to
finish the dry hop"). Each time is reminded of once; move the event and it reminds you at its new time. A reminder
that couldn't go out within 6 hours of its time (the hub was off) is let go, and one whose start and end have both
passed only tells you the end. Reminders also show in the app with the other alerts.

## What you get

- **In the app**, always: a pop-up while the app is open, the **bell** in the top bar until you
  [acknowledge it](#alerts-to-acknowledge), and the **Recent** list on the Alerts page.
- **On the pill's chart**, and on a brew's chart for what went off during it: a mark where each alert went off
  (**Alert: Too warm**) and where it cleared (**OK: Too warm**). **Alerts**, under the chart, hides them in this
  browser. The hub keeps the latest 500 alerts of all the pills, so ones from long ago may no longer be marked.
- **A notification** when an alert fires, sent to the places the alert's **Send to** picks. "Pill goes quiet" also
  tells you when the pill is heard again.
- The notification's title is the alert's name ("Too warm") and the text says what happened ("Kveik is at 24.6 °C,
  above 24.0 °C"), in the hub's units (Settings), after what to do if the alert says. A brew's own alerts and reminders
  open the brew's page.
- **On a [small screen](./screens.md)**, a warning sign on the device's card until you acknowledge it.

## Alerts to acknowledge

Every alert that goes off, and every reminder, waits for you to look at it: the **bell** in the top bar glows, with how
many are waiting. Open it for the list, newest first. Each one opens what it's about: the brew it went off in (a brew's
own alerts and reminders, and any alert that went off while a brew was running on the device), else the device's page.
The owner acknowledges them with **✓**, or all at once with **Acknowledge all**; anyone can look. An alert stays in the
list after it clears, until it's acknowledged: it may have been too warm for an hour while you were out.

They're acknowledged by themselves when the brew they went off in ends or is deleted, and when their device is removed.
Alerts that went off before the hub had the bell count as seen. The hub keeps the latest 500 alerts, so the oldest of
many go from the list too.

[Screens](./screens.md) the hub looks after show a warning sign on a device's card while it has one waiting, unless
switched off under **Alert sign** in the screen's settings; so can [image links](./screens.md#whats-in-the-link).

## Where alerts go

Every alert has a **Send to** choice:

- **Everywhere** (the default): browser notifications plus every service under **Where alerts go** that's switched on.
  Services you add later are included.
- Or pick any mix of **Browser notifications** and your services. Pick none and the alert only shows in the app.

Alerts made before services existed send everywhere. Deleting a service takes it out of the alerts that used it.

Each service shows its last result (**Sent** or **Failed**, when, and why). **Test** sends _"BrewHooker test:
notifications from (your hub's name) work"_. Sends to different services happen at the same time, and one failing
doesn't hold up the others. A service that doesn't answer within 10 seconds counts as failed; failed notifications
aren't retried.

How urgent each notification is:

| Service  | Alert fires                   | Pill heard again, and tests  |
| -------- | ----------------------------- | ---------------------------- |
| ntfy     | Priority **high**, ⚠️ tag     | Default priority             |
| Pushover | Priority **1** (high)         | Priority 0 (normal)          |
| Telegram | A message (bold title)        | The same                     |
| Discord  | An amber card from BrewHooker | A green (tests: purple) card |
| Email    | Marked high priority          | Normal                       |

### Browser notifications

Switch them on under **Notifications on this device** on each phone or computer that should get them. They need the
app opened over HTTPS (for example through Tailscale), and on an iPhone the app must be added to the Home Screen first.
The other services work without HTTPS.

### ntfy

[ntfy](https://ntfy.sh) is free and needs no account.

1. Install the ntfy app on your phone (or open ntfy.sh in a browser).
2. Pick a topic name that's hard to guess (**Make one up** in BrewHooker does this) and subscribe to it in the app.
   Anyone who knows the topic can read your alerts.
3. Under **Where alerts go → Add → ntfy**, type the same topic and send a test.

Running your own ntfy server? Change **Server**, and fill in an **access token** (or a username and password) for a
protected topic. BrewHooker posts the text to `<server>/<topic>` with the `X-Title`, `X-Priority` and `X-Tags` headers
([ntfy publishing docs](https://docs.ntfy.sh/publish/)).

### Pushover

[Pushover](https://pushover.net) is a reliable paid app (a one-off purchase per platform after a free trial).

1. Sign up at pushover.net and install the app. Your **user key** is on the dashboard.
2. [Create an application](https://pushover.net/apps/build) (call it BrewHooker) and copy its **API token**.
3. Paste both into BrewHooker and send a test. Fill in **Device** only to send to one of your devices.

High priority (alerts firing) gets past Pushover's quiet hours.

### Telegram

1. In Telegram, talk to [@BotFather](https://t.me/BotFather): send `/newbot` and follow the steps. Copy the **bot
   token** it gives you.
2. Open a chat with your new bot and send it any message (or add the bot to a group).
3. In a browser, open `https://api.telegram.org/bot<your token>/getUpdates` and copy the number after
   `"chat":{"id":`. That's the **chat ID** (group chat IDs start with `-`). For a public channel, use `@channelname`
   and make the bot an admin of the channel.
4. Paste the token and chat ID into BrewHooker and send a test.

### Discord

1. In Discord: **Server Settings → Integrations → Webhooks → New Webhook**.
2. Pick the channel it posts to, then **Copy Webhook URL**.
3. Paste it into BrewHooker and send a test.

Alerts are posted as a card from "BrewHooker". They never ping anyone (`@everyone` and mentions are switched off).

### Email

BrewHooker sends email through your mail provider's SMTP server. Look up its settings; for example Gmail uses
`smtp.gmail.com`, port 587 with STARTTLS (or 465 with TLS), your address as the username and an
[app password](https://support.google.com/accounts/answer/185833).

- **Security**: STARTTLS (usually port 587) or TLS (usually port 465). "None" is only for a mail server on your own
  network.
- **Username** and **password**: leave both empty if the server needs no login.
- **From**: most providers only accept your own address. `BrewHooker <you@example.com>` shows a nicer name.
- **To**: one or more addresses, separated by commas.

## Privacy

Keys, tokens, passwords, ntfy topics, webhook URLs and email addresses are only shown to the owner. Anyone else sees
each service's name and kind and whether its last send worked. Error messages never include keys or tokens. The
settings are kept in the hub's database, so they're in its backups too: keep backups somewhere safe.

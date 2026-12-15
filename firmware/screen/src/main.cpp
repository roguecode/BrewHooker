#include <Arduino.h>
#include <ArduinoJson.h>

#include "app.h"
#include "display.h"
#include "fetch.h"
#include "hw.h"
#include "log.h"
#include "net.h"
#include "platform.h"
#include "store.h"
#include "version.h"

#if defined(RH_BOARD_SDC2)
#include <esp_system.h>
#endif
// Firmware for a small Wi-Fi screen that shows a picture from RaptHooker. RaptHooker sets it up (over the screen's
// hotspot, or over USB with the settings written straight into flash), then manages it over the network: see
// /api/info and web.cpp.

static const char BUILD_P[] PROGMEM = "RHSCREEN-FW:" RH_MODEL ":" FW_VERSION;

bool app::safeMode = false;
String app::id, app::mac;

static uint32_t rebootAt = 0, identifyUntil = 0, infoUntil = 0, lastUi = 0, pairingUntil = 0, testUntil = 0;
static bool identifying = false, pictureOnScreen = false, stable = false, pairing = false, testing = false;
static uint32_t drawsSeen = 0;
static String drawnInfo, drawnBanner, pairingCode;
static bool buttonArmed = false, buttonWasDown = false;
static uint32_t buttonAt = 0;

// Until a deadline (0: none). Without the 0 check, a deadline never set would count as ahead for the second half of every
// 49.7 days of millis().
static bool before(uint32_t until, uint32_t now) { return until && (int32_t)(until - now) > 0; }

void app::rebootIn(uint32_t ms) { rebootAt = millis() + ms; }
void app::identify() { identifyUntil = millis() + 10000; }
void app::showTestPattern(uint32_t ms) {
  testUntil = millis() + ms;
  testing = false;
}
void app::showPairing(const String& code, uint32_t ms) {
  pairingCode = code;
  pairingUntil = millis() + ms;
  pairing = false;
}
void app::endPairing() { pairingUntil = millis(); }

// While the screen shows something of its own (a pairing code, "this screen"), a new picture mustn't cover it.
bool app::screenBusy() {
  uint32_t now = millis();
  return before(pairingUntil, now) || before(identifyUntil, now) || before(testUntil, now);
}
#if defined(RH_BOARD_CYD)
bool app::buttonDown() { return digitalRead(PIN_BUTTON) == LOW || digitalRead(PIN_TOUCH_IRQ) == LOW; }
#else
bool app::buttonDown() { return digitalRead(PIN_BUTTON) == LOW; }
#endif
const char* app::resetReason() { return plat::resetReason(); }

void app::settingsChanged(bool network, bool picture) {
  if (network) {
    rebootIn(1000);
    return;
  }
  drawnInfo = "";  // the details show the name and Wi-Fi: draw them again if they're up
  if (picture) pictureOnScreen = false;
}

void app::panelChanged() {
  testing = false;  // the test pattern, if it's up, is drawn again the new way round
  identifying = false;
  pairing = false;
  drawnBanner = "";
  settingsChanged(false, true);
}

static void markStable() {
  plat::markGood();
  stable = true;
}

void app::clearCrashes() { plat::clearCrashes(); }

// A start counts as good once it has run past the point the fallback hotspot opens, with a way in over
// the network. Until then crashes add up, and three in a row start in safe mode. New firmware on trial (ESP32) has
// proved itself sooner, once it's on the network and has drawn a picture (if it has one to draw).
static bool runningWell() {
  if (app::safeMode) return false;
#if defined(RH_BOARD_SDC2)
  // Its own trial is all that takes broken firmware back (platform.cpp): only something that has reached it over the
  // network shows its Wi-Fi works.
  if (plat::onTrial() && !web::reached()) return false;
#endif
  uint32_t up = millis();
  if (plat::onTrial() && up > 30000 && net::online() && (fetch::draws() > 0 || !store::settings().imageUrl.length()))
    return true;
  if (up < 6 * 60 * 1000) return false;
  return net::online() || net::apActive();
}

static String duration(uint32_t ms) {
  uint32_t m = ms / 60000;
  if (m < 1) return String(ms / 1000) + "s";
  if (m < 60) return String(m) + "m";
  if (m < 48 * 60) return String(m / 60) + "h " + String(m % 60) + "m";
  return String(m / 1440) + "d " + String(m / 60 % 24) + "h";
}

static String hubOf(const String& url) {
  int start = url.indexOf("://");
  if (start < 0) return "-";
  start += 3;
  int end = url.indexOf('/', start);
  return url.substring(start, end < 0 ? url.length() : end);
}

static void showDetails() {
  Settings& c = store::settings();
  display::Line lines[6];
  size_t n = 0;
  String title, status;
  uint16_t color = display::VIOLET;
  if (net::state() == net::State::Setup) {
    title = "Set up";
    lines[n++] = {"Set up", "BrewHooker > Screens"};
    lines[n++] = {"Wi-Fi", net::apName()};
    lines[n++] = {"MAC", app::mac};
    lines[n++] = {"Firmware", FW_VERSION};
#if defined(RH_BOARD_SDC2)
    // Why it restarted during set-up (a crash, say), and what it was doing: on screen, as joining its hotspot to read
    // the log might be what did it. After a crash, where it was instead of the usual lines.
    esp_reset_reason_t why = esp_reset_reason();
    const plat::Crash& k = plat::crash();
    if (k.what.length()) {
      n = 0;
      lines[n++] = {"Wi-Fi", net::apName()};
      lines[n++] = {"Crash", k.what};
      lines[n++] = {"Task", k.task};
      lines[n++] = {"At", k.at};
      lines[n++] = {"Stack", k.stack.length() ? k.stack : String("-")};
    } else if (*logBefore() || (why != ESP_RST_POWERON && why != ESP_RST_SW && why != ESP_RST_UNKNOWN)) {
      lines[n++] = {"Restart", app::resetReason()};
    }
    if (*logBefore()) lines[n++] = {"Before", logBefore()};
#endif
    switch (net::trial()) {
      case net::Trial::Idle: status = "Waiting for BrewHooker"; break;
      case net::Trial::Testing: status = "Joining Wi-Fi..."; color = display::AMBER; break;
      case net::Trial::Connected:
        status = "Joined: " + net::trialIp().toString();
        color = display::GREEN;
        break;
      default:
        status = "Couldn't join: " + net::trialError();
        color = display::RED;
    }
  } else {
    title = c.name.length() ? c.name : String("Screen");
    bool up = WiFi.status() == WL_CONNECTED;
    lines[n++] = {"Wi-Fi", c.ssid};
    lines[n++] = {"IP", up ? WiFi.localIP().toString() : String("-")};
    lines[n++] = {"MAC", app::mac};
    lines[n++] = {"Hub", c.imageUrl.length() ? hubOf(c.imageUrl) : String("-")};
    lines[n++] = {"Firmware", FW_VERSION};
    if (net::apActive()) lines[n++] = {"Hotspot", net::apName()};
    if (net::state() == net::State::Connecting) {
      bool stuck = net::downFor() > 20000 && net::reason().length();
      status = stuck ? "Can't join: " + net::reason() : "Joining " + c.ssid + "...";
      color = stuck ? display::RED : display::AMBER;
    } else if (net::state() == net::State::Offline) {
      status = "Reconnecting to " + c.ssid + "...";
      color = display::AMBER;
    } else if (!c.imageUrl.length()) {
      status = "Ready: pick a picture in BrewHooker";
      color = display::GREEN;
    } else if (fetch::failures()) {
      status = "Picture: " + fetch::brief();
      color = display::RED;
    } else {
      status = "Loading the picture...";
    }
  }
  String sig = title + status;
  for (size_t i = 0; i < n; i++) sig += lines[i].value;
  if (sig == drawnInfo) return;
  drawnInfo = sig;
  drawnBanner = "";
  pictureOnScreen = false;
  display::showInfo(title, lines, n, status, color);
}

static void showBanner() {
  String text;
  uint16_t color = display::AMBER;
  if (!net::online()) {
    uint32_t down = net::downFor();
    if (down > 10000) {
      text = down > 120000 && net::reason().length() ? "Wi-Fi: " + net::reason() + " (" + duration(down) + ")"
                                                    : "Wi-Fi lost, reconnecting...";
      color = down > 120000 ? display::RED : display::AMBER;
    }
  } else {
    uint32_t stale = max<uint32_t>(fetch::interval() * 3, 300) * 1000;
    if (fetch::failures() >= 3 || fetch::sinceGood() > stale) {
      String why = fetch::brief();
      if (why.length()) {
        why.setCharAt(0, toupper(why[0]));
        text = why + " (" + duration(fetch::sinceGood()) + ")";
      } else {
        text = "No new picture for " + duration(fetch::sinceGood());
      }
      color = display::RED;
    }
  }
  if (text == drawnBanner) return;
  if (!text.length()) {
    fetch::now();  // the picture under the old line comes back with the next one
  } else {
    display::showBanner(text, color);
  }
  drawnBanner = text;
}

static void ui() {
  uint32_t now = millis();
  if (now - lastUi < 500 || web::updating()) return;
  lastUi = now;
  if (before(pairingUntil, now)) {
    if (!pairing) display::showPairing(pairingCode);
    pairing = true;
    return;
  }
  if (pairing) {
    pairing = false;
    app::settingsChanged(false, true);
  }
  if (before(identifyUntil, now)) {
    if (!identifying) display::showIdentify(store::settings().name);
    identifying = true;
    return;
  }
  if (identifying) {
    identifying = false;
    app::settingsChanged(false, true);
  }
  if (before(testUntil, now)) {
    if (!testing) display::showTest();
    testing = true;
    return;
  }
  if (testing) {
    testing = false;
    app::settingsChanged(false, true);
  }
  bool want = net::state() != net::State::Setup && store::settings().imageUrl.length() && !before(infoUntil, now);
  if (fetch::draws() != drawsSeen) {
    drawsSeen = fetch::draws();
    pictureOnScreen = true;
    drawnBanner = "";
    drawnInfo = "";  // if the details are wanted, the picture just covered them
  }
  // A picture is wanted and none is showing (just started, or something covered it): get one now, whenever the
  // last one was fetched.
  if (want && !pictureOnScreen) fetch::now();
  if (want && pictureOnScreen) {
    drawnInfo = "";
    showBanner();
  } else {
    showDetails();
  }
}

// RaptHooker asks a board on its USB which screen it is with "?RHSCREEN" on a line of its own, without restarting it;
// the answer is a line of its own too: "RHSCREEN-ID " and JSON. Never the key.
static void answerWho() {
  Settings& c = store::settings();
  JsonDocument d;
  d["id"] = app::id;
  d["model"] = RH_MODEL;
  d["fw"] = FW_VERSION;
  d["name"] = c.name;
  d["hub"] = c.hub;
  d["claimed"] = c.token.length() > 0;
  d["state"] = net::stateName();
  if (net::online()) d["ip"] = WiFi.localIP().toString();
  Serial.print("\nRHSCREEN-ID ");
  serializeJson(d, Serial);
  Serial.println();
}

static void serialQuery() {
  static char line[16];
  static uint8_t len = 0;
  static bool skipping = false;  // a line too long to be the question: ignored to its end
  while (Serial.available()) {
    char ch = Serial.read();
    if (ch == '\n' || ch == '\r') {
      line[len] = 0;
      if (!skipping && !strcmp(line, "?RHSCREEN")) answerWho();
      len = 0;
      skipping = false;
    } else if (len < sizeof(line) - 1) {
      line[len++] = ch;
    } else {
      skipping = true;
    }
  }
}

static void button() {
  bool down = app::buttonDown();
  uint32_t now = millis();
  if (!down) buttonArmed = true;
  if (!buttonArmed) return;
  if (down && !buttonWasDown) buttonAt = now;
  if (!down && buttonWasDown && now - buttonAt > 50 && now - buttonAt < 3000) {
    infoUntil = now + 30000;
    drawnInfo = "";
    logf("button: showing details");
  }
  buttonWasDown = down;
}

void setup() {
#if defined(RH_BOARD_SDC2)
  logKeep();
#endif
  Serial.begin(115200);
  Serial.println();
  char build[96];
  strncpy_P(build, BUILD_P, sizeof(build) - 1);
  build[sizeof(build) - 1] = 0;
  logf("%s", build);
  plat::begin();
  app::safeMode = plat::safeMode();
  pinMode(PIN_BUTTON, INPUT_PULLUP);
#if defined(RH_BOARD_CYD)
  pinMode(PIN_TOUCH_IRQ, INPUT);
#endif
  uint8_t m[6];
  plat::stationMac(m);
  char buf[18];
  snprintf(buf, sizeof(buf), "%02x%02x%02x%02x%02x%02x", m[0], m[1], m[2], m[3], m[4], m[5]);
  app::id = buf;
  snprintf(buf, sizeof(buf), "%02X:%02X:%02X:%02X:%02X:%02X", m[0], m[1], m[2], m[3], m[4], m[5]);
  app::mac = buf;
  store::begin();
  // The network and the update endpoint come first, so even firmware that goes wrong later on can be
  // replaced over the network.
  net::begin();
  web::begin();
  fetch::begin(app::id);
  if (!app::safeMode) display::begin(store::settings().brightness);
}

void loop() {
#if defined(RH_CRASH_TEST)
  if (millis() > 20000) abort();
#endif
  serialQuery();
  web::loop();
  net::loop();
  if (!app::safeMode) {
    fetch::loop();
    ui();
    button();
  }
  if (!stable && runningWell()) markStable();
#if defined(RH_BOARD_SDC2)
  // How much memory there is, for the log: every minute at first, then every half hour. With how close each task has
  // come to the end of its stack (bytes it has never used).
  static uint32_t heapAt = 0;
  if (!heapAt || millis() - heapAt >= (millis() < 15 * 60 * 1000 ? 60000u : 30 * 60 * 1000u)) {
    heapAt = millis();
    logf("heap: %u free, %u at the least, %u in one piece", (unsigned)ESP.getFreeHeap(), (unsigned)ESP.getMinFreeHeap(),
         (unsigned)ESP.getMaxAllocHeap());
    static const char* const tasks[] = {"loopTask", "arduino_events", "sys_evt", "tiT", "wifi", "esp_timer"};
    char line[140];
    size_t len = snprintf(line, sizeof(line), "stacks:");
    for (const char* name : tasks) {
      TaskHandle_t t = xTaskGetHandle(name);
      if (t && len < sizeof(line)) len += snprintf(line + len, sizeof(line) - len, " %s %u", name, (unsigned)uxTaskGetStackHighWaterMark(t));
    }
    logf("%s", line);
  }
#endif
  if (rebootAt && (int32_t)(millis() - rebootAt) >= 0) {
    // Asked to restart (new settings, say) by someone who reached it: new firmware on trial works well enough to keep,
    // and would otherwise be taken back by the restart. Not after installing an update, though: that would keep the
    // update, which hasn't run yet.
    if (plat::onTrial() && !web::installed() && (net::online() || net::apActive())) plat::markGood();
    logf("restarting");
    delay(100);
    ESP.restart();
  }
  delay(2);
}

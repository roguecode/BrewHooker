/**
 * Setting screens and iSpindels up over Wi-Fi from the ESP32 hub, in place of NetworkManager
 * (src/server/screens/wifi/networkmanager.ts) when it's bundled for the board: the board joins a device's open hotspot
 * for now and goes back to its own network after (main/net.c, through main/js_wifi.c). The hotspot is never saved, so
 * a restart in the middle puts the hub back on its own network, and it goes back by itself after 10 minutes.
 */
import { hotspotKind, type WifiNetwork, type WifiStatus } from '@rapthooker/shared';
import type { Logger } from '../../../../src/server/log.js';
import { tidyNetworks, type HotspotLink, type WifiController } from '../../../../src/server/screens/wifi/types.js';

/** Where both the stock and RaptHooker firmware answer on their hotspots. */
const SCREEN_ADDRESS = '192.168.4.1';
/** A scan takes the radio for a few seconds: a "cached" one uses one this recent, as NetworkManager scans by itself. */
const CACHED_MS = 2 * 60_000;
/** How long the hub stays on its network after it's asked to join a hotspot. */
const LEAVE_AFTER_MS = 1500;

/** Signal strength in percent from dBm, as NetworkManager gives it. */
const percent = (dbm: number): number => Math.max(0, Math.min(100, 2 * (dbm + 100)));
/** 2.4 GHz channels go up to 14. */
const bandOf = (channel: number): 2.4 | 5 => (channel > 14 ? 5 : 2.4);

export class NetworkManagerWifi implements WifiController {
  readonly name = 'esp32';
  private last: { at: number; list: WifiNetwork[] } | null = null;
  private scanning: Promise<WifiNetwork[]> | null = null;

  constructor(private readonly log: Logger) {}

  async status(): Promise<WifiStatus> {
    const s = __wifi.status();
    const ssid = s.connected && s.ssid ? s.ssid : null;
    return {
      canSetUp: true,
      reason: null,
      ssid,
      channel: ssid && s.channel ? s.channel : null,
      // The ESP32-C6 has 2.4 GHz only; the ESP32-C5 (newer ESP32-P4-NANO boards) 5 GHz too.
      band: ssid ? bandOf(s.channel) : null,
      // On a cable too, the hub stays on the network while its Wi-Fi is on a device's hotspot.
      goesOffline: ssid !== null && !s.ethernet,
      knowsPassword: ssid !== null && s.knowsPassword,
    };
  }

  scan(opts: { cached?: boolean } = {}): Promise<WifiNetwork[]> {
    if (opts.cached && this.last && Date.now() - this.last.at < CACHED_MS) return Promise.resolve(this.last.list);
    this.scanning ??= (async () => {
      try {
        const s = __wifi.status();
        const aps = await __wifi.scan();
        const list = tidyNetworks(
          aps.map((a) => ({
            ssid: a.ssid,
            bssid: a.bssid,
            signal: percent(a.rssi),
            channel: a.channel,
            band: bandOf(a.channel),
            secure: a.secure,
            kind: hotspotKind(a.ssid),
            current: s.connected && a.ssid === s.ssid,
          })),
        );
        this.last = { at: Date.now(), list };
        return list;
      } finally {
        this.scanning = null;
      }
    })();
    return this.scanning;
  }

  async join(ssid: string, timeoutMs: number, password?: string): Promise<HotspotLink> {
    // The board's own Wi-Fi joins open hotspots only, for now.
    if (password) throw new Error("This hub can't join a network with a password yet");
    if (!__wifi.status().hotspot) {
      this.log.info({ ssid }, 'leaving the Wi-Fi network for a hotspot');
      // The answer to the request that started this (the app's "Set it up") goes out first: the board switches
      // networks at once, where NetworkManager takes a few seconds.
      await new Promise((r) => setTimeout(r, LEAVE_AFTER_MS));
    }
    const r = await __wifi.join(ssid, timeoutMs);
    if (!r.ok) throw new Error(r.error === 'ESP_ERR_TIMEOUT' ? 'Timed out joining the network' : "Couldn't join the network");
    return { address: r.ip || null, screen: SCREEN_ADDRESS };
  }

  async restore(): Promise<boolean> {
    if (!__wifi.status().hotspot) return true;
    const r = await __wifi.leave(60_000);
    if (r.ok) this.log.info('back on the Wi-Fi network');
    else this.log.error({ err: r.error }, "couldn't get back on the Wi-Fi network yet; the board keeps trying");
    return r.ok;
  }

  async password(ssid: string): Promise<string | null> {
    return __wifi.password(ssid);
  }

  async recover(): Promise<void> {
    if (__wifi.status().hotspot) await this.restore();
  }
}

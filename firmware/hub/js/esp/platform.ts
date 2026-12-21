/**
 * What the hub runs on, for Settings → Hardware, in place of src/server/system/platform.ts on the ESP32: the board
 * (main/board.h) and what it can do. Each board has its own table: what it hasn't got, and why. The table changes as
 * features come to the ESP32 boards.
 */
import type { HardwareFeatureId, HardwareFeatureNote } from '@rapthooker/shared';
import type { Platform } from '../../../../src/server/system/platform.js';
import { posixRule } from '../node/intl.js';

const BOARDS: Record<string, Partial<Record<HardwareFeatureId, HardwareFeatureNote>>> = {
  // Guition JC4880P443C: ESP32-P4 with 32 MB of PSRAM, an ESP32-C6 for Wi-Fi and Bluetooth, a microSD card, USB and a
  // 4.3" touch screen.
  jc4880p443c: {
    // Browser notifications need HTTPS, which comes with Tailscale on a Pi.
    notifications: 'coming',
    // main/usb_drive.c mounts a RAPTHOOKER stick on the OTG port; on once a backup has been copied to one.
    usbBackups: 'coming',
    remoteAccess: 'coming',
  },
  // Waveshare ESP32-P4-NANO: the same with Ethernet and a USB-A port, and no screen. Newer boards have an ESP32-C5 (5 GHz
  // Wi-Fi too) in place of the C6.
  'esp32-p4-nano': {
    notifications: 'coming',
    usbBackups: 'coming',
    remoteAccess: 'coming',
    ownScreen: 'hardware',
  },
};

const mb = (n: number) => `${Math.round(n / (1024 * 1024))} MB`;

/** This board's firmware in a release (for its chip revision too), as .github/workflows/release.yml attaches it. */
export const firmwareName = (version: string): string => `rapthooker-${version}-${__ota.asset()}.bin`;

export function detectPlatform(): Platform {
  const b = __node.board();
  const name = () => __node.networkName();
  return {
    platform: 'esp32',
    model: b.name,
    os: `ESP-IDF ${b.idf}${b.radioFirmware ? `, ${b.radioChip} ESP-Hosted ${b.radioFirmware}` : ''}`,
    cpu: `${b.cores} × ${b.chip.toUpperCase()} rev ${Math.floor(b.revision / 100)}.${b.revision % 100} at ${b.mhz} MHz, ${mb(b.flashBytes)} flash`,
    memoryBytes: b.psramBytes,
    // As they are now: the board's set-up can change them while the hub runs.
    get networkName() {
      return name().has || null;
    },
    // Saved since it joined the network: it's used from the next start.
    get networkNamePending() {
      const n = name();
      return n.asked && n.want !== n.asked ? n.want : null;
    },
    setNetworkName: (n) => __node.setNetworkName(n),
    get timeZone() {
      return __node.timeZone() || 'UTC';
    },
    setTimeZone: (zone) => {
      const rule = posixRule(zone);
      if (!rule) throw new RangeError(`Invalid time zone specified: ${zone}`);
      __node.setTimeZone(zone, rule);
      process.env.TZ = zone;
    },
    factoryReset: () => __node.factoryReset(),
    // A board without a screen: its password is on the card (main/hotspot.c).
    get hotspot() {
      const h = __wifi.hotspot();
      return h && { ...h, setPassword: (p: string) => __wifi.setHotspotPassword(p) };
    },
    onSetupChoices: (apply) => {
      const take = () => {
        // A time zone chosen there is the board's own already: Intl's follows it.
        process.env.TZ = __node.timeZone() || 'UTC';
        const choices = __node.takeSetup();
        if (choices) apply(choices);
      };
      take();
      setInterval(take, 3000);
    },
    updateAsset: firmwareName,
    startedAfter: __node.started(),
    slow: true,
    missing: BOARDS[b.id] ?? {},
  };
}

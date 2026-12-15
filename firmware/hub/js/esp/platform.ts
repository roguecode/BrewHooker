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
  // A plain ESP32-S3 board (N16R8: 8 MB of PSRAM), for trying the hub on one: no card (its data is lost when it
  // restarts), no screen, and too little memory to draw pictures for screens.
  's3-devkit': {
    notifications: 'coming',
    screens: 'hardware',
    usbBackups: 'hardware',
    remoteAccess: 'coming',
    ownScreen: 'hardware',
  },
};

const mb = (n: number) => `${Math.round(n / (1024 * 1024))} MB`;

export function detectPlatform(): Platform {
  const b = __node.board();
  const name = __node.networkName();
  return {
    platform: 'esp32',
    model: b.name,
    os: `ESP-IDF ${b.idf}${b.radioFirmware ? `, ESP32-C6 ESP-Hosted ${b.radioFirmware}` : ''}`,
    cpu: `${b.cores} × ${b.chip.toUpperCase()} rev ${Math.floor(b.revision / 100)}.${b.revision % 100} at ${b.mhz} MHz, ${mb(b.flashBytes)} flash`,
    memoryBytes: b.psramBytes,
    networkName: name.has || null,
    // Saved since it joined the network: it's used from the next start.
    networkNamePending: name.asked && name.want !== name.asked ? name.want : null,
    setNetworkName: (n) => __node.setNetworkName(n),
    timeZone: __node.timeZone() || 'UTC',
    setTimeZone: (zone) => {
      const rule = posixRule(zone);
      if (!rule) throw new RangeError(`Invalid time zone specified: ${zone}`);
      __node.setTimeZone(zone, rule);
      process.env.TZ = zone;
    },
    missing: BOARDS[b.id] ?? {},
  };
}

/**
 * Setting screens and iSpindels up over Wi-Fi from the ESP32 hub, in place of NetworkManager
 * (src/server/screens/wifi/networkmanager.ts) when it's bundled for the board. Not done yet.
 */
import { NoWifi } from '../../../../src/server/screens/wifi/types.js';

export const RECONNECT_AFTER_MS = 2 * 60_000;

export class NetworkManagerWifi extends NoWifi {
  constructor(_log: unknown) {
    super('unsupported-os');
  }
}

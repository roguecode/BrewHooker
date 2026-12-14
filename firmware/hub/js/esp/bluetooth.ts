/**
 * The hub's own Bluetooth on the ESP32, in place of BlueZ (src/server/ble/bluez.ts) when it's bundled for the board.
 * Not done yet: the hub reports it as unavailable, and relays still work.
 */
import { UnavailableScanner } from '../../../../src/server/ble/scanner.js';

export type ScanModeSetting = 'auto' | 'passive' | 'active';

export class BluezScanner extends UnavailableScanner {
  constructor(_log: unknown, _opts: unknown) {
    super("The ESP32 hub's own Bluetooth isn't ready yet: use a relay for now");
  }
}

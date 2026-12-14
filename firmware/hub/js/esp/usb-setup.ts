/**
 * Setting boards up over the ESP32 hub's USB, in place of esptool (src/server/screens/usb/esptool.ts) when it's bundled
 * for the board. Not done yet.
 */
import { NoUsb } from '../../../../src/server/screens/usb/types.js';

export class EsptoolFlasher extends NoUsb {
  constructor(_python: string, _log: unknown) {
    super("Setting boards up over USB isn't ready on the ESP32 hub yet");
  }
}

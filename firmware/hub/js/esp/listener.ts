/**
 * The Bluetooth recording's listener (src/server/ble/listener.ts) on the ESP32. The board's Bluetooth passes on only
 * the devices the hub knows (bluetooth.ts, ../../main/js_ble.c), so a recording there has what relays pass on.
 */
import { EventEmitter } from 'events';
import type { Listener } from '../../../../src/server/ble/listener.js';

export class BluezListener extends EventEmitter implements Listener {
  async start(): Promise<void> {
    throw new Error("this board's own Bluetooth can't record other devices yet");
  }

  async stop(): Promise<void> {}
}

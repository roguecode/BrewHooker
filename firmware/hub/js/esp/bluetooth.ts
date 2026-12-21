/**
 * The hub's own Bluetooth on the ESP32, in place of BlueZ (src/server/ble/bluez.ts) when it's bundled for the board:
 * NimBLE on the board, with the ESP32-C6's radio (../../main/js_ble.c). Like BlueZ's advertisement monitor, the board
 * only passes on adverts from the devices the hub knows (RAPT's, and the thermometer's and Tilts' iBeacons).
 */
import { EventEmitter } from 'events';
import type { BleStatus, ScanMode } from '@rapthooker/shared';
import type { Logger } from '../../../../src/server/log.js';
import { APPLE_COMPANY_ID, KEG_COMPANY_ID, RAPT_COMPANY_ID, THERMOMETER_PREFIX } from '../../../../src/server/ble/rapt.js';
import { TILT_PREFIX } from '../../../../src/server/ble/tilt.js';
import type { Advert, Scanner } from '../../../../src/server/ble/scanner.js';

export type ScanModeSetting = 'auto' | ScanMode;

/** As MONITOR_PATTERNS in bluez.ts: manufacturer data from its start, the company id first (little-endian). */
const PATTERNS: Uint8Array[] = [
  ...[RAPT_COMPANY_ID, KEG_COMPANY_ID].map((id) => Uint8Array.of(id & 0xff, id >> 8)),
  Uint8Array.of(APPLE_COMPANY_ID & 0xff, APPLE_COMPANY_ID >> 8, ...THERMOMETER_PREFIX),
  Uint8Array.of(APPLE_COMPANY_ID & 0xff, APPLE_COMPANY_ID >> 8, ...TILT_PREFIX),
];

const ADAPTER = 'esp32-c6';

/** What's been heard, for the console (`js __bleHeard`): address → adverts, last signal and data. */
const heard = new Map<string, { adverts: number; rssi: number; at: number; data: string }>();
const HEARD_MAX = 64;
(globalThis as Record<string, unknown>).__bleHeard = heard;

const hex = (mfr: [number, Uint8Array][]): string =>
  mfr.map(([id, b]) => `${id.toString(16).padStart(4, '0')}:${Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')}`).join(' ');

interface Options {
  scanMode?: ScanModeSetting;
}

export class BluezScanner extends EventEmitter implements Scanner {
  status: BleStatus;
  private readonly mode: ScanMode;
  private running = false;

  constructor(
    private readonly log: Logger,
    opts: Options = {},
  ) {
    super();
    this.mode = opts.scanMode === 'active' ? 'active' : 'passive';
    this.status = {
      state: 'starting',
      adapter: null,
      adapters: [],
      mode: null,
      modeReason: null,
      error: null,
      lastAdvertAt: null,
      since: Date.now(),
      relays: [],
    };
  }

  async start(): Promise<void> {
    this.running = true;
    this.setStatus({ state: 'starting', error: null });
    __ble.start(
      { active: this.mode === 'active', patterns: PATTERNS },
      (address, rssi, mfr) => this.onAdvert(address, rssi, mfr),
      (state, message) => this.onState(state, message),
    );
  }

  async stop(): Promise<void> {
    this.running = false;
    __ble.stop();
  }

  private onAdvert(address: string, rssi: number, mfr: [number, Uint8Array][]): void {
    if (!this.running) return;
    const at = Date.now();
    this.status.lastAdvertAt = at;
    const h = heard.get(address);
    // The most recent ones only: addresses can be made up as fast as they're sent.
    heard.delete(address);
    heard.set(address, { adverts: (h?.adverts ?? 0) + 1, rssi, at, data: hex(mfr) });
    if (heard.size > HEARD_MAX) heard.delete(heard.keys().next().value!);
    this.emit('advert', {
      address,
      rssi,
      manufacturer: new Map(mfr),
      at,
      mono: performance.now(),
      cached: false,
      source: ADAPTER,
    } satisfies Advert);
  }

  private onState(state: string, message: string | null): void {
    if (!this.running) return;
    if (state === 'scanning') {
      // Listening starts again after each pause for a big transfer: only a change is news.
      if (this.status.state === 'scanning') return;
      this.log.info({ mode: this.mode }, 'listening for Bluetooth adverts');
      this.setStatus({ state: 'scanning', adapter: ADAPTER, adapters: [ADAPTER], mode: this.mode, error: null });
    } else if (state === 'error') {
      this.log.error({ err: message }, 'bluetooth failed');
      this.setStatus({ state: 'error', error: message, adapter: null, adapters: [], mode: null });
    } else {
      this.setStatus({ state: 'starting', error: message });
    }
  }

  private setStatus(change: Partial<BleStatus>): void {
    const next = { ...this.status, ...change };
    if (change.state && change.state !== this.status.state) next.since = Date.now();
    this.status = next;
    this.emit('status', next);
  }
}

import type { BleStatus, BluetoothRecording, DeviceKind, RecordedDevice, RecordingNote } from '@rapthooker/shared';
import type { Logger } from '../log.js';
import { decodeAdvert } from './devices.js';
import type { Listener, RawAdvert } from './listener.js';
import type { Scanner } from './scanner.js';

/** A recording stops by itself after this long. */
export const RECORDING_MAX_MS = 60 * 60_000;
/** Devices kept in a recording (a busy street has hundreds of phones). */
const MAX_DEVICES = 1000;
/** Changes kept, over all devices and for each one. */
const MAX_CHANGES = 100_000;
const MAX_DEVICE_CHANGES = 10_000;
const MAX_NOTES = 200;
/** Devices listed while recording, strongest signal first. */
const LISTED = 300;

export class RecordingError extends Error {
  constructor(
    message: string,
    readonly statusCode = 400,
  ) {
    super(message);
  }
}

/** What changed in a device's advert, ms into the recording. */
interface Change {
  t: number;
  rssi: number | null;
  source?: string;
  name?: string | null;
  manufacturer?: Record<string, string>;
  serviceData?: Record<string, string>;
  uuids?: string[];
  txPower?: number | null;
  appearance?: number | null;
}

interface DeviceLog {
  address: string;
  addressType: string | null;
  name: string | null;
  firstAt: number;
  lastAt: number;
  heard: number;
  rssi: number | null;
  minRssi: number | null;
  maxRssi: number | null;
  source: string | null;
  sources: Set<string>;
  manufacturer: Record<string, string>;
  serviceData: Record<string, string>;
  uuids: string[];
  txPower: number | null;
  appearance: number | null;
  known: DeviceKind | null;
  deviceType: string | null;
  firmware: string | null;
  changes: Change[];
  /** Changes not kept, once a limit was reached. */
  dropped: number;
}

export interface RecorderOptions {
  /** Starts listening to everything nearby with the hub's own Bluetooth, or says why it can't. */
  listen: () => Listener | string;
  /** The hub's stream of adverts: its status, and everything its relays post, are recorded. */
  scanner: Scanner;
  log: Logger;
  version: string;
  now?: () => number;
}

/** A downloaded recording. Times are ms since it started. */
export interface RecordingFile {
  recording: 'RaptHooker Bluetooth recording';
  format: 1;
  hub: { version: string; bluetooth: Pick<BleStatus, 'state' | 'mode' | 'adapters'> & { relays: number } };
  startedAt: string;
  stoppedAt: string | null;
  notes: { t: number; text: string }[];
  devices: {
    address: string;
    addressType: string | null;
    name: string | null;
    known: DeviceKind | null;
    deviceType: string | null;
    firmware: string | null;
    sources: string[];
    heard: number;
    rssi: { min: number | null; max: number | null };
    firstT: number;
    lastT: number;
    changesNotKept: number;
    changes: Change[];
  }[];
}

const indent = (text: string) => `  ${text.split('\n').join('\n  ')}`;
const field = (key: string, value: string) => `${JSON.stringify(key)}: ${value}`;
const object = (fields: string[]) => `{\n${fields.map(indent).join(',\n')}\n}`;
const list = (items: string[]) => (items.length ? `[\n${items.map(indent).join(',\n')}\n]` : '[]');

/** A recording as JSON: indented, but with each change on a line of its own so that a long one stays readable. */
export function recordingText(file: RecordingFile): string {
  const { devices, ...top } = file;
  const deviceText = devices.map(({ changes, ...device }) =>
    object([
      ...Object.entries(device).map(([k, v]) => field(k, JSON.stringify(v))),
      field('changes', list(changes.map((c) => JSON.stringify(c)))),
    ]),
  );
  return `${object([...Object.entries(top).map(([k, v]) => field(k, JSON.stringify(v, null, 2))), field('devices', list(deviceText))])}\n`;
}

const companyKey = (id: number) => `0x${id.toString(16).padStart(4, '0')}`;
const hex = (bytes: Uint8Array) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('hex');

const kindOf = (kind: string): DeviceKind | null =>
  kind === 'metrics' ? 'pill' : kind === 'thermometer' ? 'thermometer' : kind === 'tilt' ? 'tilt' : kind === 'laser' ? 'laser-level' : null;

/**
 * Bluetooth recordings, for adding a device the hub doesn't know yet: for up to an hour, everything the hub hears (from
 * any device, not just RAPT ones) is kept in memory, each time a device's advert changes, with notes of what was done to
 * it meanwhile. The owner then downloads the devices they pick as a file to share. Nothing is saved on the hub.
 */
export class BluetoothRecorder {
  private state: BluetoothRecording['state'] = 'idle';
  private startedAt: number | null = null;
  private endsAt: number | null = null;
  private stoppedAt: number | null = null;
  private radioError: string | null = null;
  private full = false;
  private notes: RecordingNote[] = [];
  private readonly devices = new Map<string, DeviceLog>();
  private changeCount = 0;
  private listener: Listener | null = null;
  private timer: NodeJS.Timeout | undefined;
  private bluetooth: Pick<BleStatus, 'state' | 'mode' | 'adapters'> & { relays: number } = {
    state: 'off',
    mode: null,
    adapters: [],
    relays: 0,
  };
  private readonly now: () => number;
  /** Relays' adverts, before the hub leaves out what isn't from a device it knows. */
  private readonly fromRelay = (a: RawAdvert) => this.take(a);
  private readonly onStatus = (s: BleStatus) => {
    if (s.state === 'off' && this.listener) {
      this.radioError = "The hub's Bluetooth was switched off";
      void this.stopListening();
    }
  };

  constructor(private readonly opts: RecorderOptions) {
    this.now = opts.now ?? Date.now;
  }

  status(): BluetoothRecording {
    const devices = [...this.devices.values()]
      .sort((a, b) => (b.maxRssi ?? -999) - (a.maxRssi ?? -999) || b.heard - a.heard)
      .slice(0, LISTED)
      .map((d): RecordedDevice => ({
        address: d.address,
        addressType: d.addressType,
        name: d.name,
        known: d.known,
        deviceType: d.deviceType,
        firmware: d.firmware,
        manufacturer: { ...d.manufacturer },
        serviceData: { ...d.serviceData },
        uuids: [...d.uuids],
        rssi: d.rssi,
        bestRssi: d.maxRssi,
        heard: d.heard,
        changes: d.changes.length + d.dropped,
        firstAt: d.firstAt,
        lastAt: d.lastAt,
        sources: [...d.sources],
      }));
    return {
      state: this.state,
      startedAt: this.startedAt,
      endsAt: this.endsAt,
      stoppedAt: this.stoppedAt,
      radioError: this.radioError,
      full: this.full,
      notes: this.notes.map((n) => ({ ...n })),
      devices,
      deviceCount: this.devices.size,
    };
  }

  /** Starts a new recording (dropping the last one), for `minutes` at most. */
  async start(minutes = RECORDING_MAX_MS / 60_000): Promise<BluetoothRecording> {
    if (this.state === 'recording') throw new RecordingError('A recording is already running: stop it first.', 409);
    this.reset();
    const now = this.now();
    const ms = Math.min(RECORDING_MAX_MS, Math.max(1, minutes) * 60_000);
    this.state = 'recording';
    this.startedAt = now;
    this.endsAt = now + ms;
    const status = this.opts.scanner.status;
    this.bluetooth = { state: status.state, mode: status.mode, adapters: [...status.adapters], relays: status.relays.length };
    this.opts.scanner.relays?.on('raw', this.fromRelay);
    this.opts.scanner.on('status', this.onStatus);
    this.timer = setTimeout(() => void this.stop(), ms);
    this.timer.unref();

    const listener = this.opts.listen();
    if (typeof listener === 'string') {
      this.radioError = listener;
    } else {
      listener.on('advert', (a) => this.take(a));
      listener.on('error', (err) => {
        if (this.listener !== listener) return;
        this.radioError = err.message;
        void this.stopListening();
      });
      this.listener = listener;
      try {
        await listener.start();
      } catch (err) {
        if (this.listener === listener) {
          this.listener = null;
          this.radioError = `Couldn't listen with the hub's Bluetooth: ${(err as Error).message}`;
        }
      }
    }
    this.opts.log.info({ until: new Date(this.endsAt).toISOString(), radioError: this.radioError }, 'started a Bluetooth recording');
    return this.status();
  }

  async stop(): Promise<BluetoothRecording> {
    if (this.state !== 'recording') return this.status();
    this.state = 'stopped';
    this.stoppedAt = this.now();
    this.endListening();
    await this.stopListening();
    this.opts.log.info({ devices: this.devices.size, changes: this.changeCount }, 'stopped the Bluetooth recording');
    return this.status();
  }

  /** Forgets the recording. */
  async discard(): Promise<BluetoothRecording> {
    this.endListening();
    await this.stopListening();
    this.reset();
    return this.status();
  }

  /** Notes what was done to the device (put it in iced water, set it to 18 °C...), at this moment of the recording. */
  note(text: string): BluetoothRecording {
    if (this.state !== 'recording') throw new RecordingError('Notes can only be added while recording.', 409);
    if (this.notes.length >= MAX_NOTES) throw new RecordingError('That is as many notes as a recording can have.', 409);
    this.notes.push({ at: this.now(), text });
    return this.status();
  }

  /** The recording of these devices, to download and share (nothing about any other device nearby). */
  file(addresses: string[]): RecordingFile {
    if (this.state === 'idle' || this.startedAt === null) throw new RecordingError('There is no recording to download.', 404);
    const start = this.startedAt;
    const wanted = new Set(addresses.map((a) => a.toUpperCase()));
    const devices = [...this.devices.values()].filter((d) => wanted.has(d.address));
    return {
      recording: 'RaptHooker Bluetooth recording',
      format: 1,
      hub: { version: this.opts.version, bluetooth: this.bluetooth },
      startedAt: new Date(start).toISOString(),
      stoppedAt: this.stoppedAt === null ? null : new Date(this.stoppedAt).toISOString(),
      // Times below are ms since the recording started.
      notes: this.notes.map((n) => ({ t: n.at - start, text: n.text })),
      devices: devices.map((d) => ({
        address: d.address,
        addressType: d.addressType,
        name: d.name,
        known: d.known,
        deviceType: d.deviceType,
        firmware: d.firmware,
        sources: [...d.sources],
        heard: d.heard,
        rssi: { min: d.minRssi, max: d.maxRssi },
        firstT: d.firstAt - start,
        lastT: d.lastAt - start,
        changesNotKept: d.dropped,
        changes: d.changes,
      })),
    };
  }

  private reset(): void {
    clearTimeout(this.timer);
    this.state = 'idle';
    this.startedAt = this.endsAt = this.stoppedAt = null;
    this.radioError = null;
    this.full = false;
    this.notes = [];
    this.devices.clear();
    this.changeCount = 0;
  }

  private endListening(): void {
    clearTimeout(this.timer);
    this.opts.scanner.relays?.off('raw', this.fromRelay);
    this.opts.scanner.off('status', this.onStatus);
  }

  private async stopListening(): Promise<void> {
    const listener = this.listener;
    this.listener = null;
    await listener?.stop().catch((err: Error) => this.opts.log.warn({ err: err.message }, "couldn't stop listening for the recording"));
  }

  private take(a: RawAdvert): void {
    if (this.state !== 'recording' || this.startedAt === null || a.at < this.startedAt) return;
    const address = a.address.toUpperCase();
    let d = this.devices.get(address);
    if (!d) {
      if (this.devices.size >= MAX_DEVICES) {
        this.full = true;
        return;
      }
      d = {
        address,
        addressType: null,
        name: null,
        firstAt: a.at,
        lastAt: a.at,
        heard: 0,
        rssi: null,
        minRssi: null,
        maxRssi: null,
        source: null,
        sources: new Set(),
        manufacturer: {},
        serviceData: {},
        uuids: [],
        txPower: null,
        appearance: null,
        known: null,
        deviceType: null,
        firmware: null,
        changes: [],
        dropped: 0,
      };
      this.devices.set(address, d);
    }
    d.heard++;
    d.lastAt = Math.max(d.lastAt, a.at);
    d.sources.add(a.source);
    if (a.addressType) d.addressType = a.addressType;
    if (a.rssi !== null) {
      d.rssi = a.rssi;
      d.minRssi = d.minRssi === null ? a.rssi : Math.min(d.minRssi, a.rssi);
      d.maxRssi = d.maxRssi === null ? a.rssi : Math.max(d.maxRssi, a.rssi);
    }

    const change: Change = { t: a.at - this.startedAt, rssi: a.rssi };
    // Where it was heard: in the first change, and again whenever another adapter or relay heard it.
    if (a.source !== d.source) change.source = a.source;
    let changed = false;
    if (a.name !== undefined && a.name !== null && a.name !== d.name) {
      change.name = d.name = a.name;
      changed = true;
    }
    const manufacturer: Record<string, string> = {};
    for (const [id, bytes] of a.manufacturer ?? []) {
      const key = companyKey(id);
      const value = hex(bytes);
      if (d.manufacturer[key] === value) continue;
      manufacturer[key] = d.manufacturer[key] = value;
      this.decode(d, id, bytes);
    }
    if (Object.keys(manufacturer).length) {
      change.manufacturer = manufacturer;
      changed = true;
    }
    const serviceData: Record<string, string> = {};
    for (const [uuid, bytes] of a.serviceData ?? []) {
      const value = hex(bytes);
      if (d.serviceData[uuid] === value) continue;
      serviceData[uuid] = d.serviceData[uuid] = value;
    }
    if (Object.keys(serviceData).length) {
      change.serviceData = serviceData;
      changed = true;
    }
    if (a.uuids && a.uuids.join() !== d.uuids.join()) {
      change.uuids = d.uuids = [...a.uuids];
      changed = true;
    }
    if (a.txPower !== undefined && a.txPower !== null && a.txPower !== d.txPower) {
      change.txPower = d.txPower = a.txPower;
      changed = true;
    }
    if (a.appearance !== undefined && a.appearance !== null && a.appearance !== d.appearance) {
      change.appearance = d.appearance = a.appearance;
      changed = true;
    }
    if (!changed) return;
    if (this.changeCount >= MAX_CHANGES || d.changes.length >= MAX_DEVICE_CHANGES) {
      d.dropped++;
      this.full = true;
      return;
    }
    d.source = a.source;
    d.changes.push(change);
    this.changeCount++;
  }

  /** What the hub already makes of it, if anything. */
  private decode(d: DeviceLog, companyId: number, bytes: Uint8Array): void {
    const decoded = decodeAdvert(companyId, bytes);
    if (!decoded) return;
    if (decoded.kind === 'deviceType') d.deviceType = decoded.deviceType;
    else if (decoded.kind === 'firmware') d.firmware = decoded.firmware;
    else d.known = kindOf(decoded.kind) ?? d.known;
  }
}

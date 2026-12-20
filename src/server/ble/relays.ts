import { EventEmitter } from 'node:events';
import { performance } from 'node:perf_hooks';
import type { z } from 'zod';
import type { RelayStatus, relayAdvertSchema } from '@rapthooker/shared';
import type { Logger } from '../log.js';
import { KEG_COMPANY_ID, RAPT_COMPANY_ID } from './rapt.js';
import { APPLE_COMPANY_ID, isKnownBeacon } from './devices.js';
import type { RawAdvert } from './listener.js';
import type { Advert } from './scanner.js';

export type RelayAdvert = z.infer<typeof relayAdvertSchema>;

/** Relays not heard from for this long are dropped from the list. */
const FORGET_MS = 24 * 3_600_000;
/** At most this many relays are listed (names are free text). */
const MAX_RELAYS = 20;
/** A relay's "last heard" is sent to browsers at most this often. */
const STATUS_EVERY_MS = 30_000;

/**
 * Turns a relayed advert into the scanner's Advert, keeping only the manufacturer data of devices the hub knows (RAPT
 * devices', and the RAPT Thermometer's and Tilts' iBeacons). Null if it carries none.
 */
export function advertFromRelay(r: RelayAdvert, relay: string, at: number, mono: number): Advert | null {
  const entries = Object.entries(r.manufacturerData);
  const manufacturer = new Map<number, Uint8Array>();
  for (const [key, hex] of entries) {
    const companyId = Number(key);
    const data = Buffer.from(hex, 'hex');
    if (companyId === RAPT_COMPANY_ID || companyId === KEG_COMPANY_ID) manufacturer.set(companyId, data);
    else if (companyId === APPLE_COMPANY_ID && isKnownBeacon(data)) manufacturer.set(companyId, data);
  }
  // Manufacturer data from something else: not a RAPT device. None at all: only the signal strength.
  if (entries.length > 0 && manufacturer.size === 0) return null;
  const age = r.ageMs ?? 0;
  return {
    address: r.address.toUpperCase(),
    rssi: r.rssi,
    manufacturer: manufacturer.size ? manufacturer : null,
    at: at - age,
    mono: mono - age,
    cached: false,
    source: `relay:${relay}`,
  };
}

/** Everything in a relayed advert, from any device, for a Bluetooth recording. */
export function rawFromRelay(r: RelayAdvert, relay: string, at: number): RawAdvert {
  const data = (entries: Record<string, string>) => Object.entries(entries).map(([key, hex]) => [key, Buffer.from(hex, 'hex')] as const);
  return {
    address: r.address.toUpperCase(),
    at: at - (r.ageMs ?? 0),
    rssi: r.rssi,
    name: r.name ?? null,
    manufacturer: new Map(data(r.manufacturerData).map(([id, bytes]) => [Number(id), bytes])),
    serviceData: r.serviceData ? new Map(data(r.serviceData).map(([uuid, bytes]) => [uuid.toLowerCase(), bytes])) : null,
    uuids: r.serviceUuids?.map((uuid) => uuid.toLowerCase()) ?? null,
    source: `relay:${relay}`,
  };
}

/**
 * Bluetooth relays: an ESP32 (ESPHome) or anything else that hears RAPT adverts and posts them to /api/relay. Emits
 * 'advert' (Advert) like a scanner, and 'status' when the list of relays changes (or, at most every 30 s, their activity).
 * While a Bluetooth recording listens, it also emits 'raw' (RawAdvert) with all of every advert posted.
 */
export class RelayHub extends EventEmitter {
  private readonly relays = new Map<string, RelayStatus>();
  private lastStatusAt = 0;
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly log: Logger,
    private readonly now: () => number = Date.now,
  ) {
    super();
  }

  start(): void {
    this.timer = setInterval(() => {
      if (this.prune()) this.emit('status');
    }, 3_600_000);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  /** Relays heard in the last day, most recent first. */
  list(): RelayStatus[] {
    this.prune();
    return [...this.relays.values()].sort((a, b) => b.lastAt - a.lastAt).map((r) => ({ ...r }));
  }

  /** Whether a Bluetooth recording is taking everything relays post. */
  get recording(): boolean {
    return this.listenerCount('raw') > 0;
  }

  /** Feeds adverts posted by a relay into the pipeline. */
  ingest(name: string, adverts: RelayAdvert[]): { accepted: number; ignored: number; recording: boolean } {
    const now = this.now();
    const mono = performance.now();
    const recording = this.recording;
    let accepted = 0;
    for (const r of adverts) {
      if (recording) this.emit('raw', rawFromRelay(r, name, now));
      const advert = advertFromRelay(r, name, now, mono);
      if (!advert) continue;
      accepted++;
      this.emit('advert', advert);
    }
    let relay = this.relays.get(name);
    const isNew = !relay;
    if (!relay) {
      if (this.relays.size >= MAX_RELAYS) {
        const oldest = [...this.relays.values()].sort((a, b) => a.lastAt - b.lastAt)[0]!;
        this.relays.delete(oldest.name);
      }
      relay = { name, lastAt: now, adverts: 0 };
      this.relays.set(name, relay);
      this.log.info({ relay: name }, 'a Bluetooth relay started posting adverts');
    }
    relay.lastAt = now;
    relay.adverts += accepted;
    if (isNew || now - this.lastStatusAt >= STATUS_EVERY_MS) {
      this.lastStatusAt = now;
      this.emit('status');
    }
    return { accepted, ignored: adverts.length - accepted, recording };
  }

  private prune(): boolean {
    const cutoff = this.now() - FORGET_MS;
    let changed = false;
    for (const [name, r] of this.relays) {
      if (r.lastAt < cutoff) {
        this.relays.delete(name);
        changed = true;
      }
    }
    return changed;
  }
}

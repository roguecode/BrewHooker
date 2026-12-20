import { EventEmitter } from 'node:events';
import { performance } from 'node:perf_hooks';
import type { BleStatus } from '@rapthooker/shared';
import { APPLE_COMPANY_ID, encodeRaptLaser, encodeRaptThermometer, encodeRaptV2, KEG_COMPANY_ID, RAPT_COMPANY_ID } from './rapt.js';
import { encodeTilt } from './tilt.js';
import type { Listener, RawAdvert } from './listener.js';
import type { Advert, Scanner } from './scanner.js';

const DAY = 86_400_000;
const G = 1040;

interface Profile {
  address: string;
  og: number;
  fg: number;
  /** Days into the cycle when fermentation is fastest, and how quickly it happens. */
  mid: number;
  width: number;
  temp: number;
  /** Cycle offset so the pills aren't all at the same stage. */
  offsetDays: number;
  firmware: string;
  /** Typical signal at the hub, dBm (each broadcast varies a little either side). */
  rssi: number;
}

/** Simulated pills for development (addresses are made up). The lager pill is in a fridge, so it's harder to hear. */
export const MOCK_PROFILES: Profile[] = [
  {
    address: 'F0:0D:5E:ED:00:03',
    og: 1.054,
    fg: 1.011,
    mid: 2.2,
    width: 0.55,
    temp: 19,
    offsetDays: 3.1,
    firmware: '20250319_mock_ale',
    rssi: -59,
  },
  {
    address: 'F0:0D:5E:ED:00:04',
    og: 1.048,
    fg: 1.009,
    mid: 5,
    width: 1.2,
    temp: 11,
    offsetDays: 4.4,
    firmware: '20250319_mock_lager',
    rssi: -80,
  },
  {
    address: 'F0:0D:5E:ED:00:05',
    og: 1.0003,
    fg: 1.0003,
    mid: 1,
    width: 1,
    temp: 21,
    offsetDays: 0,
    firmware: '20250319_mock_water',
    rssi: -70,
  },
];

/** A broadcast's signal: the pill's typical strength, give or take 4 dBm. */
export const simulatedRssi = (p: Pick<Profile, 'rssi'>): number => p.rssi + Math.round((Math.random() - 0.5) * 8);

/** A simulated RAPT Bluetooth Thermometer (made-up address) in a brew fridge, drifting slowly around its temperature. */
export const MOCK_THERMOMETER = { address: 'F0:0D:5E:ED:00:10', temp: 18.5, rssi: -52 } as const;
/** How often the simulated thermometer broadcasts (a real one does about every second). */
const THERMOMETER_EVERY_MS = 2000;
/** BlueZ only passes on a new signal strength when it has moved this much (RSSI_THRESHOLD in its device.c). */
const BLUEZ_RSSI_DELTA = 8;

/**
 * The simulated thermometer's temperature at time t, in its 0.1 °C steps: the room's daily swing getting through, and
 * the fridge's cooling cycling on and off.
 */
export function simulatedThermometerTemp(t: number): number {
  const wave = (amplitude: number, hours: number, phase = 0) => amplitude * Math.sin((2 * Math.PI * t) / (hours * 3_600_000) + phase);
  return Math.round((MOCK_THERMOMETER.temp + wave(0.35, 24) + wave(0.25, 3.7) + wave(0.12, 1.3, 2)) * 10) / 10;
}

const CYCLE_DAYS = 14;

/** A simulated red Tilt (made-up address) in a fermenting ale. */
export const MOCK_TILT: Profile & { color: 'Red' } = {
  address: 'F0:0D:5E:ED:00:20',
  color: 'Red',
  og: 1.062,
  fg: 1.013,
  mid: 3,
  width: 0.8,
  temp: 20,
  offsetDays: 2.4,
  firmware: '',
  rssi: -66,
};

/** A simulated RAPT Laser Level (made-up address) on a 19 L keg in a kegerator, poured from now and then. */
export const MOCK_LASER = { address: 'F0:0D:5E:ED:00:30', temp: 3.5, rssi: -61, battery: 86 } as const;

/** How long the simulated Laser Level's keg lasts before it's filled again. */
export const LASER_CYCLE_MS = 8 * DAY;

/** When the simulated Laser Level's keg was last filled, before or at time t. */
export const laserFilledAt = (t: number): number => t - (((t % LASER_CYCLE_MS) + LASER_CYCLE_MS) % LASER_CYCLE_MS);

/**
 * The simulated Laser Level's distance down to the beer at time t, mm: a keg (560 mm deep, full at 26 mm) emptied over
 * 8 days, a pint or so at a time, then refilled.
 */
export function simulatedLaserDistance(t: number): number {
  const pours = 40;
  const poured = Math.floor(((t - laserFilledAt(t)) / LASER_CYCLE_MS) * pours) / pours;
  return Math.round(26 + (560 - 26) * Math.min(0.97, poured));
}

/** The simulated Laser Level's own temperature at time t: the kegerator cycling on and off. */
export const simulatedLaserTemp = (t: number): number =>
  Math.round((MOCK_LASER.temp + 0.4 * Math.sin((2 * Math.PI * t) / (3 * 3_600_000))) * 100) / 100;

/** The simulated Laser Level's broadcast at time t. */
export const simulatedLaserAdvert = (t: number): Buffer =>
  encodeRaptLaser({
    mac: MOCK_LASER.address,
    distance: simulatedLaserDistance(t),
    battery: MOCK_LASER.battery,
    temp: simulatedLaserTemp(t),
  });

/** The simulated Tilt's broadcast at time t. */
export function simulatedTiltAdvert(t: number): Buffer {
  const tilt = simulate(MOCK_TILT, t);
  return encodeTilt({ color: MOCK_TILT.color, tempF: (tilt.temp * 9) / 5 + 32, sg: tilt.sg });
}

/** Days since the simulated pill's current fermentation began. */
export function cycleAgeDays(p: Profile, t: number): number {
  return (((t / DAY + p.offsetDays) % CYCLE_DAYS) + CYCLE_DAYS) % CYCLE_DAYS;
}

/** The simulated reading for a pill at time t, so seeded history and live readings line up. */
export function simulate(
  p: Profile,
  t: number,
  noise = true,
): { sg: number; temp: number; velocity: number | null; battery: number; x: number; y: number; z: number } {
  const age = cycleAgeDays(p, t);
  const logistic = 1 / (1 + Math.exp((age - p.mid) / p.width));
  const sg = p.fg + (p.og - p.fg) * logistic;
  const velocity = age < 0.4 ? null : (-(p.og - p.fg) * 1000 * logistic * (1 - logistic)) / p.width;
  const activity = Math.exp(-(((age - p.mid) / (p.width * 2)) ** 2));
  const jitter = () => (noise ? Math.random() - 0.5 : 0);
  const temp = p.temp + 1.4 * activity * (p.og > 1.01 ? 1 : 0) + 0.25 * Math.sin((2 * Math.PI * t) / DAY) + jitter() * 0.12;
  const angle = ((18 + (sg - 0.99) * 900 + jitter() * 0.6) * Math.PI) / 180;
  return {
    sg: sg + jitter() * 0.0003,
    temp,
    velocity,
    battery: Math.max(3, 100 - age * 2.1),
    x: Math.round(G * Math.sin(angle) * 16) / 16,
    y: Math.round(jitter() * 30 * 16) / 16,
    z: Math.round(G * Math.cos(angle) * 16) / 16,
  };
}

/**
 * Pretends to be BlueZ: every pill sends a burst like a real one (its previous reading, then the new one), and the
 * thermometer its beacon, passed on the way BlueZ's monitor does (the data and signal strength only when they change).
 */
export class MockScanner extends EventEmitter implements Scanner {
  private timers: NodeJS.Timeout[] = [];
  private readonly previous = new Map<string, Buffer>();
  private counts = new Map<string, number>();
  /** What "BlueZ" last passed on for the thermometer. */
  private thermo: { hex: string; rssi: number } | null = null;
  /** What "BlueZ" last passed on for the Tilt and the Laser Level. */
  private beacons = new Map<string, { hex: string; rssi: number }>();
  private _status: BleStatus = {
    state: 'mock',
    adapter: 'simulated',
    adapters: ['simulated'],
    mode: null,
    error: null,
    lastAdvertAt: null,
    since: Date.now(),
    relays: [],
  };

  constructor(private readonly intervalMs = 20_000) {
    super();
  }

  get status(): BleStatus {
    return this._status;
  }

  async start(): Promise<void> {
    MOCK_PROFILES.forEach((p, i) => {
      const first = setTimeout(() => this.transmit(p), 1500 + i * 700);
      const every = setInterval(() => this.transmit(p), this.intervalMs + i * 1300);
      this.timers.push(first, every);
    });
    const beacon = () => this.beacon();
    this.timers.push(setTimeout(beacon, 1200), setInterval(beacon, THERMOMETER_EVERY_MS));
    const others = () => {
      const t = Date.now();
      this.passOn(MOCK_TILT.address, APPLE_COMPANY_ID, simulatedTiltAdvert(t), MOCK_TILT);
      this.passOn(MOCK_LASER.address, RAPT_COMPANY_ID, simulatedLaserAdvert(t), MOCK_LASER);
    };
    this.timers.push(setTimeout(others, 1800), setInterval(others, THERMOMETER_EVERY_MS * 2));
  }

  async stop(): Promise<void> {
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
  }

  private emitAdvert(address: string, manufacturer: Map<number, Uint8Array> | null, rssi: number | null): void {
    const at = Date.now();
    this._status = { ...this._status, lastAdvertAt: at };
    this.emit('advert', {
      address,
      rssi,
      manufacturer,
      at,
      mono: performance.now(),
      cached: false,
      source: 'simulated',
    } satisfies Advert);
  }

  private beacon(): void {
    const data = encodeRaptThermometer(simulatedThermometerTemp(Date.now()));
    const hex = Buffer.from(data).toString('hex');
    const rssi = simulatedRssi(MOCK_THERMOMETER);
    const last = this.thermo;
    const newData = last?.hex !== hex;
    const newRssi = !last || Math.abs(rssi - last.rssi) >= BLUEZ_RSSI_DELTA;
    this.thermo = { hex, rssi: newRssi || !last ? rssi : last.rssi };
    this.emitAdvert(MOCK_THERMOMETER.address, newData ? new Map([[APPLE_COMPANY_ID, data]]) : null, newRssi ? rssi : null);
  }

  /** A device that broadcasts all the time, passed on as BlueZ's monitor does (only what changed). */
  private passOn(address: string, companyId: number, data: Buffer, device: { rssi: number }): void {
    const hex = data.toString('hex');
    const rssi = simulatedRssi(device);
    const last = this.beacons.get(address);
    const newData = last?.hex !== hex;
    const newRssi = !last || Math.abs(rssi - last.rssi) >= BLUEZ_RSSI_DELTA;
    this.beacons.set(address, { hex, rssi: newRssi || !last ? rssi : last.rssi });
    this.emitAdvert(address, newData ? new Map([[companyId, data]]) : null, newRssi ? rssi : null);
  }

  private transmit(p: Profile): void {
    const rssi = simulatedRssi(p);
    const payload = encodeRaptV2(simulate(p, Date.now()));
    const before = this.previous.get(p.address);
    const rapt = (data: Uint8Array) => new Map([[RAPT_COMPANY_ID, data]]);
    if (before) this.emitAdvert(p.address, rapt(before), rssi);
    this.emitAdvert(p.address, rapt(payload), rssi);
    this.emitAdvert(p.address, rapt(payload), rssi);
    this.previous.set(p.address, payload);
    const n = (this.counts.get(p.address) ?? 0) + 1;
    this.counts.set(p.address, n);
    if (n % 10 === 1) {
      this.emitAdvert(p.address, new Map([[KEG_COMPANY_ID, Buffer.from(`G${p.firmware}`, 'latin1')]]), rssi);
      this.emitAdvert(p.address, rapt(Buffer.from('PTdPillG1', 'latin1')), rssi);
    }
  }
}

/**
 * Hears the simulated devices for a recording (Settings > Bluetooth) as BlueZ's discovery would: each beacon's current
 * advert to start with (BlueZ already knows them), then whatever the simulated scanner hears, plus two devices the hub
 * doesn't know.
 */
export class MockListener extends EventEmitter implements Listener {
  private timer: NodeJS.Timeout | undefined;
  private count = 0;
  private readonly forward = (a: Advert) => {
    if (a.source !== 'simulated') return;
    this.emit('advert', {
      address: a.address,
      at: a.at,
      rssi: a.rssi,
      manufacturer: a.manufacturer,
      source: 'simulated',
    } satisfies RawAdvert);
  };

  constructor(private readonly scanner: Scanner) {
    super();
  }

  async start(): Promise<void> {
    const t = Date.now();
    const beacons = [
      [MOCK_THERMOMETER, APPLE_COMPANY_ID, encodeRaptThermometer(simulatedThermometerTemp(t))],
      [MOCK_TILT, APPLE_COMPANY_ID, simulatedTiltAdvert(t)],
      [MOCK_LASER, RAPT_COMPANY_ID, simulatedLaserAdvert(t)],
    ] as const;
    for (const [device, companyId, data] of beacons) {
      this.emit('advert', {
        address: device.address,
        at: t,
        rssi: simulatedRssi(device),
        manufacturer: new Map([[companyId, data]]),
        source: 'simulated',
      } satisfies RawAdvert);
    }
    this.scanner.on('advert', this.forward);
    const tick = () => {
      const at = Date.now();
      this.count++;
      // A made-up gadget (0xFFFF is the company id kept for testing) whose last byte goes up every 3 adverts.
      const reading = Buffer.from([0x01, 0x07, 0xd0, Math.floor(this.count / 3) & 0xff]);
      this.emit('advert', {
        address: 'F0:0D:5E:ED:00:40',
        at,
        rssi: -48 + Math.round((Math.random() - 0.5) * 6),
        addressType: 'public',
        name: 'Brew Gadget',
        manufacturer: new Map([[0xffff, reading]]),
        source: 'simulated',
      } satisfies RawAdvert);
      // Somebody's phone.
      this.emit('advert', {
        address: '5A:3C:11:9E:20:7B',
        at,
        rssi: -82 + Math.round((Math.random() - 0.5) * 6),
        addressType: 'random',
        manufacturer: new Map([[APPLE_COMPANY_ID, Buffer.from('1005031c0a5b10', 'hex')]]),
        source: 'simulated',
      } satisfies RawAdvert);
    };
    tick();
    this.timer = setInterval(tick, 2000);
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.scanner.off('advert', this.forward);
  }
}

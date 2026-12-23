/**
 * Deterministic demo devices and history, shared by the ESP32 hub's screen ("Show demo data") and the web app's
 * browser-only demo mode. Pure ES: nothing is recorded, saved to SQLite or sent to webhooks, MQTT or alerts.
 */
import { DEFAULT_VESSEL, isRaptEncrypted, vesselFill } from './devices.js';
import { PILL_COLORS, pillIdFromAddress, raptIdFromAddress } from './format.js';
import { encodeRaptB1 } from './raptThing.js';
import {
  DEFAULT_PILL_MODEL,
  type Brew,
  type BrewCurve,
  type BrewEvent,
  type DeviceKind,
  type History,
  type Keg,
  type NearbyPill,
  type Pill,
  type Reading,
} from './types.js';
import { abv } from './units.js';

const DAY = 86_400_000;
const CYCLE_DAYS = 14;
const LASER_CYCLE_MS = 8 * DAY;
const DEFAULT_SAMPLES = 192;

interface SimProfile {
  address: string;
  og: number;
  fg: number;
  mid: number;
  width: number;
  temp: number;
  offsetDays: number;
  rssi: number;
}

const PROFILES: readonly SimProfile[] = [
  { address: 'F0:0D:5E:ED:00:03', og: 1.054, fg: 1.011, mid: 2.2, width: 0.55, temp: 19, offsetDays: 3.1, rssi: -59 },
  { address: 'F0:0D:5E:ED:00:04', og: 1.048, fg: 1.009, mid: 5, width: 1.2, temp: 11.5, offsetDays: 4.4, rssi: -80 },
  { address: 'F0:0D:5E:ED:00:05', og: 1.0003, fg: 1.0003, mid: 1, width: 1, temp: 21, offsetDays: 0, rssi: -70 },
];

const THERMO = { address: 'F0:0D:5E:ED:00:10', temp: 18.5, rssi: -52 } as const;
const CHAMBER = { address: 'F0:0D:5E:ED:00:52', rssi: -64 } as const;
const LASER = { address: 'F0:0D:5E:ED:00:30', temp: 3.5, rssi: -61, battery: 86 } as const;
const SPUNDING = { address: 'F0:0D:5E:ED:00:62', rssi: -68 } as const;

export const DEMO_NEARBY_CONTROLLER_ADDRESS = 'E0:E2:E6:96:B6:12';
export const DEMO_CONTROLLER_THING_NAME = 'TempController-00000000-1111-4222-8333-444444444444';
export const DEMO_NEARBY_PRESSURE_ADDRESS = '68:EE:8F:00:00:86';
export const DEMO_PRESSURE_THING_NAME = 'SpundingValve-00000000-1111-4222-8333-555555555555';

/** Sample `brew.rapt.io` script chunk for trying out Add device → RAPT Temperature Controller in demo mode. */
export const DEMO_CONTROLLER_PAGE_SOURCE =
  '<script>self.__next_f.push([1,"7:[false,{\\"detail\\":{\\"macAddress\\":\\"e0-e2-e6-96-b6-10_HASHDEMO\\",\\"name\\":\\"Cellar Controller\\",\\"firmwareVersion\\":\\"2.0.4\\",\\"thingName\\":\\"' +
  DEMO_CONTROLLER_THING_NAME +
  '\\",\\"controlDeviceMacAddress\\":\\"f0-0d-5e-ed-00-02\\",\\"controlDeviceType\\":\\"PillHydrometer\\",\\"deviceType\\":\\"TempController\\"}}]"])</script>';

/** Likewise for Add device → RAPT Pressure Controller. */
export const DEMO_PRESSURE_PAGE_SOURCE =
  '<script>self.__next_f.push([1,"7:[false,{\\"detail\\":{\\"macAddress\\":\\"68-ee-8f-00-00-84_HASHDEMO\\",\\"name\\":\\"Keg Regulator\\",\\"thingName\\":\\"' +
  DEMO_PRESSURE_THING_NAME +
  '\\",\\"deviceType\\":\\"SpundingValve\\"}}]"])</script>';

export const isDemoId = (id: string | null | undefined): boolean => Boolean(id && id.startsWith('demo-'));

export interface DemoSample {
  gravity: number | null;
  temperature: number;
  velocity: number | null;
  battery: number | null;
  distance?: number;
  /** kPa (a Pressure Controller). */
  pressure?: number;
}

export interface DemoDevice {
  pill: Pill;
  /** What it read at time t. */
  at: (t: number) => DemoSample;
}

const cycleAgeDays = (p: SimProfile, t: number): number => (((t / DAY + p.offsetDays) % CYCLE_DAYS) + CYCLE_DAYS) % CYCLE_DAYS;
const laserFilledAt = (t: number): number => t - (((t % LASER_CYCLE_MS) + LASER_CYCLE_MS) % LASER_CYCLE_MS);

/** The same small wobble for the same moment, so a chart only changes where there's something new. */
const wobble = (t: number, salt: number) => {
  const x = Math.sin(t / 60_000 + salt * 12.9898) * 43758.5453;
  return x - Math.floor(x) - 0.5;
};

function simulatePill(p: SimProfile, t: number): DemoSample {
  const age = cycleAgeDays(p, t);
  const logistic = 1 / (1 + Math.exp((age - p.mid) / p.width));
  const sg = p.fg + (p.og - p.fg) * logistic;
  const velocity = age < 0.4 ? null : (-(p.og - p.fg) * 1000 * logistic * (1 - logistic)) / p.width;
  const activity = Math.exp(-(((age - p.mid) / (p.width * 2)) ** 2));
  const temp = p.temp + 1.4 * activity * (p.og > 1.01 ? 1 : 0) + 0.25 * Math.sin((2 * Math.PI * t) / DAY);
  return {
    gravity: sg,
    temperature: temp,
    velocity,
    battery: Math.max(3, 100 - age * 2.1),
  };
}

function pillAt(i: number): (t: number) => DemoSample {
  const p = PROFILES[i]!;
  return (t) => {
    const s = simulatePill(p, t);
    return {
      gravity: (s.gravity ?? 1) + wobble(t, i) * 0.0003,
      temperature: s.temperature + wobble(t, i + 7) * 0.12,
      velocity: s.velocity === null ? null : Math.round(s.velocity * 100) / 100,
      battery: s.battery,
    };
  };
}

function thermometerTemp(t: number): number {
  const wave = (amp: number, hours: number, phase = 0) => amp * Math.sin((2 * Math.PI * t) / (hours * 3_600_000) + phase);
  return Math.round((THERMO.temp + wave(0.35, 24) + wave(0.25, 3.7) + wave(0.12, 1.3, 2)) * 10) / 10;
}

/** Chamber air probe cycling ±0.4 °C around the lager fermentation schedule, ~0.9 °C cooler than the exothermic wort. */
function chamberProbeTemp(t: number): number {
  const pils = simulatePill(PROFILES[1]!, t);
  const compressorCycle = 0.38 * Math.sin((2 * Math.PI * t) / (48 * 60_000));
  return Math.round((pils.temperature - 0.9 + compressorCycle) * 10) / 10;
}

function laserDistance(t: number): number {
  const pours = 40;
  const poured = Math.floor(((t - laserFilledAt(t)) / LASER_CYCLE_MS) * pours) / pours;
  return Math.round(26 + (560 - 26) * Math.min(0.97, poured));
}

function laserTemp(t: number): number {
  return Math.round((LASER.temp + 0.4 * Math.sin((2 * Math.PI * t) / (3 * 3_600_000))) * 100) / 100;
}

/**
 * The Hazy IPA spunded to 15 psi: the pressure builds as it ferments, then the valve vents it back down a little every
 * 20 minutes. kPa, in the 0.1 psi steps a RAPT Pressure Controller measures.
 */
function spundingPressure(t: number): number {
  const p = PROFILES[0]!;
  const done = 1 - 1 / (1 + Math.exp((cycleAgeDays(p, t) - p.mid) / p.width));
  const vent = ((t % (20 * 60_000)) + 20 * 60_000) % (20 * 60_000);
  const psi = Math.min(15 - 0.6 * (vent / (20 * 60_000)), 45 * done);
  return Math.round(Math.max(0, psi) * 10) * 0.6894757293168361;
}

function makeReading(t: number, s: DemoSample, rssi: number): Reading {
  const fill = s.distance === undefined ? null : vesselFill(s.distance, DEFAULT_VESSEL);
  return {
    ts: t,
    gravity: s.gravity === null ? null : Math.round(s.gravity * 1e6) / 1e6,
    temperature: Math.round(s.temperature * 100) / 100,
    velocity: s.velocity,
    battery: s.battery === null ? null : Math.round(s.battery * 10) / 10,
    rssi,
    tilt: null,
    ...(s.distance === undefined ? {} : { distance: s.distance, fill: fill?.fill ?? null, volume: fill?.volume ?? null }),
    ...(s.pressure === undefined ? {} : { pressure: Math.round(s.pressure * 1000) / 1000 }),
    x: null,
    y: null,
    z: null,
    plausible: true,
    pillGravity: s.gravity === null ? null : Math.round(s.gravity * 1e6) / 1e6,
    pillVelocity: s.velocity,
  };
}

function makeDevice(
  i: number,
  kind: DeviceKind,
  address: string,
  name: string,
  rssi: number,
  firstReadingAt: number,
  at: (t: number) => DemoSample,
  now: number,
): DemoDevice {
  const heard = now - (now % 45_000);
  const pill: Pill = {
    id: `demo-${pillIdFromAddress(address)}`,
    kind,
    address,
    raptId: kind === 'pill' || isRaptEncrypted(kind) ? raptIdFromAddress(address) : address,
    name,
    color: PILL_COLORS[i % PILL_COLORS.length]!,
    createdAt: firstReadingAt,
    archived: false,
    offsets: { gravity: 0, temperature: 0 },
    model: DEFAULT_PILL_MODEL,
    order: i,
    info: { firmware: null, deviceType: null, payloadVersion: null },
    exclusions: [],
    live: {
      lastHeardAt: heard,
      lastReadingAt: heard,
      firstReadingAt,
      online: true,
      rssi,
      intervalSec: 45,
      latest: makeReading(heard, at(heard), rssi),
      computedVelocity: at(heard).velocity,
      caught: { since: now - DAY, expected: 288, received: 285 },
    },
    brew: null,
  };
  return { pill, at };
}

function makeBrew(d: DemoDevice, name: string, style: string, startedAt: number, events: BrewEvent[], now: number): Brew {
  const og = Math.round((d.at(startedAt).gravity ?? 1.05) * 10000) / 10000;
  const sg = d.pill.live.latest!.gravity!;
  return {
    id: `${d.pill.id}-brew`,
    pillId: d.pill.id,
    name,
    style,
    notes: '',
    og: null,
    targetFg: 1.011,
    startedAt,
    endedAt: null,
    fg: null,
    events: events.filter((e) => e.at <= now),
    stats: {
      og,
      ogAuto: true,
      startGravity: og,
      gravity: sg,
      fg: null,
      fgFrom: null,
      abv: abv(og, sg),
      attenuation: og > 1 ? Math.round(((og - sg) / (og - 1)) * 100 * 10) / 10 : null,
      tempMin: null,
      tempMax: null,
      tempAvg: null,
      readings: Math.max(1, Math.floor((now - startedAt) / (15 * 60_000))),
      firstReadingAt: startedAt,
      lastReadingAt: now,
      stable: false,
      finalAbv: null,
      prediction: null,
    },
  };
}

/** The demo devices at `now`, including a RAPT Fermentation Chamber linked to the active Pills and a Pressure Controller. */
export function demoDevices(now: number): DemoDevice[] {
  const pitched = PROFILES.map((p) => now - cycleAgeDays(p, now) * DAY);

  const hazyStart = pitched[0]! + 600_000;
  const hazy = makeDevice(0, 'pill', PROFILES[0]!.address, 'Hazy IPA', -59, pitched[0]! - 2.5 * DAY, pillAt(0), now);
  hazy.pill.brew = makeBrew(
    hazy,
    'Hazy IPA #4',
    'New England IPA',
    hazyStart,
    [
      {
        id: 'demo-ev-dryhop',
        brewId: `${hazy.pill.id}-brew`,
        at: hazyStart + 2.6 * DAY,
        endAt: hazyStart + 4.6 * DAY,
        kind: 'dry_hop',
        text: '100 g Citra & Mosaic',
        hidden: false,
        remind: false,
      },
    ],
    now,
  );

  const pilsStart = pitched[1]! + 600_000;
  const pils = makeDevice(1, 'pill', PROFILES[1]!.address, 'Czech Pils', -80, pitched[1]! - 2.5 * DAY, pillAt(1), now);
  pils.pill.brew = makeBrew(
    pils,
    'Czech Pils',
    'Czech Premium Pale Lager',
    pilsStart,
    [
      {
        id: 'demo-ev-diacetyl',
        brewId: `${pils.pill.id}-brew`,
        at: pilsStart + 3.2 * DAY,
        endAt: null,
        kind: 'temp_change',
        text: 'Diacetyl rest',
        hidden: false,
        remind: false,
      },
    ],
    now,
  );

  const chamber = makeDevice(
    2,
    'ferm-chamber',
    CHAMBER.address,
    'Lager Chamber',
    CHAMBER.rssi,
    Math.min(hazyStart, pilsStart) - DAY,
    (t) => ({
      gravity: null,
      temperature: chamberProbeTemp(t),
      velocity: null,
      battery: null,
    }),
    now,
  );
  Object.assign(chamber.pill, {
    info: { firmware: '2.0.4', deviceType: 'RAPT Fermentation Chamber', payloadVersion: null },
    hasThingName: true,
    probeOnly: true,
    linkedPillId: pils.pill.id,
    chamberPillIds: [pils.pill.id, hazy.pill.id],
  });

  const spare = makeDevice(3, 'pill', PROFILES[2]!.address, 'Spare pill', -70, now - 2 * DAY, pillAt(2), now);

  const fridge = makeDevice(
    4,
    'thermometer',
    THERMO.address,
    'Brew fridge',
    THERMO.rssi,
    now - 3 * DAY,
    (t) => ({
      gravity: null,
      temperature: thermometerTemp(t),
      velocity: null,
      battery: null,
    }),
    now,
  );

  const filled = laserFilledAt(now);
  const kegerator = makeDevice(
    5,
    'laser-level',
    LASER.address,
    'Kegerator',
    LASER.rssi,
    filled - LASER_CYCLE_MS,
    (t) => ({
      gravity: null,
      temperature: laserTemp(t),
      velocity: null,
      battery: LASER.battery,
      distance: laserDistance(t),
    }),
    now,
  );
  const keg: Keg = {
    id: `${kegerator.pill.id}-keg`,
    pillId: kegerator.pill.id,
    name: 'Munich Helles',
    style: 'Munich Helles',
    abv: 5.1,
    brewId: null,
    keggedAt: filled,
    endedAt: null,
    createdAt: filled,
    startVolume: vesselFill(laserDistance(filled), DEFAULT_VESSEL)?.volume ?? null,
    vessel: DEFAULT_VESSEL,
  };
  Object.assign(kegerator.pill, { vessel: DEFAULT_VESSEL, servingUnit: null, keg });

  const spunding = makeDevice(
    6,
    'pressure-controller',
    SPUNDING.address,
    'Hazy IPA spunding',
    SPUNDING.rssi,
    hazyStart,
    (t) => ({
      gravity: null,
      temperature: Math.round((simulatePill(PROFILES[0]!, t).temperature - 0.6) * 10) / 10,
      velocity: null,
      battery: null,
      pressure: spundingPressure(t),
    }),
    now,
  );
  Object.assign(spunding.pill, {
    info: { firmware: null, deviceType: 'RAPT Pressure Controller', payloadVersion: null },
    hasThingName: true,
  });

  return [hazy, pils, chamber, spare, fridge, kegerator, spunding];
}

/** Unadded encrypted `PT B1` devices heard nearby in demo mode, ready to test Add device: a Temperature Controller and a Pressure Controller. */
export function demoNearby(now: number): NearbyPill[] {
  const heard = now - (now % 15_000);
  const tempC = chamberProbeTemp(heard);
  const plain = `${Math.max(0, Math.round(tempC * 10))
    .toString(16)
    .padStart(3, '0')}000`;
  const b1Hex = encodeRaptB1('e0e2e696b610', '0a482501', plain, DEMO_CONTROLLER_THING_NAME);
  const regulator = regulatorSample(heard);
  const hex3 = (v: number) => Math.max(0, Math.round(v)).toString(16).padStart(3, '0');
  const pressurePlain = `${hex3(regulator.temperature * 10)}${hex3(regulator.pressure! / 0.6894757293168361)}`;
  return [
    {
      address: DEMO_NEARBY_CONTROLLER_ADDRESS,
      kind: 'temp-controller',
      raptId: 'E0:E2:E6:96:B6:10',
      name: null,
      firstHeardAt: now - 10 * 60_000,
      lastHeardAt: heard,
      rssi: -66,
      latest: null,
      info: { firmware: null, deviceType: null, payloadVersion: null },
      b1Hex,
    },
    {
      address: DEMO_NEARBY_PRESSURE_ADDRESS,
      kind: 'temp-controller',
      raptId: '68:EE:8F:00:00:84',
      name: null,
      firstHeardAt: now - 8 * 60_000,
      lastHeardAt: heard,
      rssi: -74,
      latest: null,
      info: { firmware: null, deviceType: null, payloadVersion: null },
      b1Hex: encodeRaptB1('68ee8f000084', '5a1c33e0', pressurePlain, DEMO_PRESSURE_THING_NAME),
    },
  ];
}

/** A keg on a regulator set to 12 psi, topped up each time it falls 1 psi below (as a RAPT Pressure Controller does). */
function regulatorSample(t: number): DemoSample {
  const cycle = 50 * 60_000;
  const into = (((t % cycle) + cycle) % cycle) / cycle;
  return { gravity: null, temperature: 4, velocity: null, battery: null, pressure: Math.round((12.4 - into) * 10) * 0.6894757293168361 };
}

/** Builds a synthetic DemoDevice for a newly added controller (or Pressure Controller) in demo mode. */
export function makeCustomDemoController(pill: Pill): DemoDevice {
  if (pill.kind === 'pressure-controller') return { pill, at: regulatorSample };
  return {
    pill,
    at: (t) => ({
      gravity: null,
      temperature: chamberProbeTemp(t),
      velocity: null,
      battery: null,
    }),
  };
}

/** A demo device's history from `from` to `to` (up to `now`), on a fixed grid so it's identical on repeat queries. */
export function demoHistory(d: DemoDevice, from: number, to: number, now: number, maxPoints = DEFAULT_SAMPLES): History {
  const samples = Math.max(48, Math.min(600, maxPoints));
  const step = Math.max(2, Math.ceil((to - from) / samples / 60_000)) * 60_000;
  const start = Math.max(from, d.pill.live.firstReadingAt ?? from);
  const end = Math.min(to, now);
  const h: History = {
    pillId: d.pill.id,
    from,
    to,
    bucketMs: step,
    ts: [],
    gravity: [],
    temperature: [],
    velocity: [],
    battery: [],
    rssi: [],
    tilt: [],
    implausible: [],
  };
  const distance: number[] = [];
  const pressure: number[] = [];
  for (let t = Math.ceil(start / step) * step; t <= end; t += step) {
    const s = d.at(t);
    h.ts.push(t);
    h.gravity.push(s.gravity === null ? null : Math.round(s.gravity * 1e6) / 1e6);
    h.temperature.push(Math.round(s.temperature * 100) / 100);
    h.velocity.push(s.velocity);
    h.battery.push(s.battery === null ? null : Math.round(s.battery * 10) / 10);
    h.rssi.push(d.pill.live.rssi);
    h.tilt.push(null);
    h.implausible.push(false);
    if (s.distance !== undefined) distance.push(s.distance);
    if (s.pressure !== undefined) pressure.push(Math.round(s.pressure * 1000) / 1000);
  }
  if (d.pill.kind === 'laser-level') {
    h.distance = distance;
    h.volume = distance.map((mm) => vesselFill(mm, DEFAULT_VESSEL)?.volume ?? null);
  }
  if (d.pill.kind === 'pressure-controller') h.pressure = pressure;
  return h;
}

/** Curves for comparing demo brews on the Brews page. */
export function demoCompareCurves(devices: readonly DemoDevice[], brewIds: readonly string[], now: number): BrewCurve[] {
  const out: BrewCurve[] = [];
  for (const id of brewIds) {
    const dev = devices.find((d) => d.pill.brew?.id === id);
    const b = dev?.pill.brew;
    if (!dev || !b) continue;
    const end = b.endedAt ?? now;
    const h = demoHistory(dev, b.startedAt, end, now, 180);
    out.push({
      brewId: b.id,
      name: b.name,
      pillId: dev.pill.id,
      startedAt: b.startedAt,
      hours: h.ts.map((t) => Math.round(((t - b.startedAt) / 3_600_000) * 100) / 100),
      gravity: h.gravity,
      temperature: h.temperature,
    });
  }
  return out;
}

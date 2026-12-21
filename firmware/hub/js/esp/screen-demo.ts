/**
 * Demo devices for the board's own screen (its sheet's "Show demo data"): the development seed's pills, thermometer and
 * Laser Level (src/server/tools/seed.ts), worked out from the same simulation for any moment. Only shown on the
 * screen: nothing is recorded, saved or sent anywhere.
 */
import {
  DEFAULT_PILL_MODEL,
  DEFAULT_VESSEL,
  PILL_COLORS,
  abv,
  pillIdFromAddress,
  raptIdFromAddress,
  vesselFill,
  type Brew,
  type DeviceKind,
  type History,
  type Keg,
  type Pill,
  type Reading,
} from '@rapthooker/shared';
import {
  LASER_CYCLE_MS,
  MOCK_LASER,
  MOCK_PROFILES,
  MOCK_THERMOMETER,
  cycleAgeDays,
  laserFilledAt,
  simulate,
  simulatedLaserDistance,
  simulatedLaserTemp,
  simulatedThermometerTemp,
} from '../../../../src/server/ble/mock.js';

const DAY = 86_400_000;
const SAMPLES = 192;

interface Sample {
  gravity: number | null;
  temperature: number;
  velocity: number | null;
  battery: number | null;
  distance?: number;
}

export interface DemoDevice {
  pill: Pill;
  /** What it read at time t. */
  at: (t: number) => Sample;
}

/** The same small wobble for the same moment, so a chart only changes where there's something new. */
const wobble = (t: number, salt: number) => {
  const x = Math.sin(t / 60_000 + salt * 12.9898) * 43758.5453;
  return x - Math.floor(x) - 0.5;
};

function pillAt(i: number): (t: number) => Sample {
  const p = MOCK_PROFILES[i]!;
  return (t) => {
    const s = simulate(p, t, false);
    return {
      gravity: s.sg + wobble(t, i) * 0.0003,
      temperature: s.temp + wobble(t, i + 7) * 0.12,
      velocity: s.velocity,
      battery: s.battery,
    };
  };
}

function reading(t: number, s: Sample, rssi: number): Reading {
  const fill = s.distance === undefined ? null : vesselFill(s.distance, DEFAULT_VESSEL);
  return {
    ts: t,
    gravity: s.gravity,
    temperature: s.temperature,
    velocity: s.velocity,
    battery: s.battery,
    rssi,
    tilt: null,
    ...(s.distance === undefined ? {} : { distance: s.distance, fill: fill?.fill ?? null, volume: fill?.volume ?? null }),
    x: null,
    y: null,
    z: null,
    plausible: true,
    pillGravity: s.gravity,
    pillVelocity: s.velocity,
  };
}

function device(
  i: number,
  kind: DeviceKind,
  address: string,
  name: string,
  rssi: number,
  firstReadingAt: number,
  at: (t: number) => Sample,
  now: number,
): DemoDevice {
  // Heard every 45 seconds, so "last seen" moves on as a real one's does.
  const heard = now - (now % 45_000);
  const pill: Pill = {
    id: `demo-${pillIdFromAddress(address)}`,
    kind,
    address,
    raptId: raptIdFromAddress(address),
    name,
    color: PILL_COLORS[i]!,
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
      latest: reading(heard, at(heard), rssi),
      computedVelocity: null,
      caught: null,
    },
    brew: null,
  };
  return { pill, at };
}

function brew(d: DemoDevice, name: string, style: string, startedAt: number, now: number): Brew {
  const og = d.at(startedAt).gravity!;
  const sg = d.pill.live.latest!.gravity!;
  return {
    id: `${d.pill.id}-brew`,
    pillId: d.pill.id,
    name,
    style,
    notes: '',
    og: null,
    targetFg: 1.012,
    startedAt,
    endedAt: null,
    fg: null,
    events: [],
    stats: {
      og,
      ogAuto: true,
      startGravity: og,
      gravity: sg,
      fg: null,
      fgFrom: null,
      abv: abv(og, sg),
      attenuation: og > 1 ? ((og - sg) / (og - 1)) * 100 : null,
      tempMin: null,
      tempMax: null,
      tempAvg: null,
      readings: 0,
      firstReadingAt: startedAt,
      lastReadingAt: now,
      stable: false,
      finalAbv: null,
      prediction: null,
    },
  };
}

/** The demo devices as they are at `now`, in the seed's order. */
export function demoDevices(now: number): DemoDevice[] {
  const pitched = MOCK_PROFILES.map((p) => now - cycleAgeDays(p, now) * DAY);
  const hazy = device(0, 'pill', MOCK_PROFILES[0]!.address, 'Hazy IPA', -59, pitched[0]! - 2.5 * DAY, pillAt(0), now);
  hazy.pill.brew = brew(hazy, 'Hazy IPA #4', 'New England IPA', pitched[0]! + 600_000, now);
  const pils = device(1, 'pill', MOCK_PROFILES[1]!.address, 'Czech Pils', -80, pitched[1]! - 2.5 * DAY, pillAt(1), now);
  pils.pill.brew = brew(pils, 'Czech Pils', 'Czech Premium Pale Lager', pitched[1]! + 600_000, now);
  const spare = device(2, 'pill', MOCK_PROFILES[2]!.address, 'Spare pill', -70, now - 2 * DAY, pillAt(2), now);
  const fridge = device(
    3,
    'thermometer',
    MOCK_THERMOMETER.address,
    'Brew fridge',
    MOCK_THERMOMETER.rssi,
    now - 3 * DAY,
    (t) => ({
      gravity: null,
      temperature: simulatedThermometerTemp(t),
      velocity: null,
      battery: null,
    }),
    now,
  );
  const filled = laserFilledAt(now);
  const kegerator = device(
    4,
    'laser-level',
    MOCK_LASER.address,
    'Kegerator',
    MOCK_LASER.rssi,
    filled - LASER_CYCLE_MS,
    (t) => ({
      gravity: null,
      temperature: simulatedLaserTemp(t),
      velocity: null,
      battery: MOCK_LASER.battery,
      distance: simulatedLaserDistance(t),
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
    startVolume: vesselFill(simulatedLaserDistance(filled), DEFAULT_VESSEL)?.volume ?? null,
  };
  Object.assign(kegerator.pill, { vessel: DEFAULT_VESSEL, servingUnit: null, keg });
  return [hazy, pils, spare, fridge, kegerator];
}

/** A demo device's history from `from` to `to` (up to `now`), on a fixed grid so it's the same each time it's asked. */
export function demoHistory(d: DemoDevice, from: number, to: number, now: number): History {
  const step = Math.max(2, Math.ceil((to - from) / SAMPLES / 60_000)) * 60_000;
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
  for (let t = Math.ceil(start / step) * step; t <= end; t += step) {
    const s = d.at(t);
    h.ts.push(t);
    h.gravity.push(s.gravity);
    h.temperature.push(s.temperature);
    h.velocity.push(s.velocity);
    h.battery.push(s.battery);
    h.rssi.push(d.pill.live.rssi);
    h.tilt.push(null);
    h.implausible.push(false);
    if (s.distance !== undefined) distance.push(s.distance);
  }
  if (d.pill.kind === 'laser-level') h.distance = distance;
  return h;
}

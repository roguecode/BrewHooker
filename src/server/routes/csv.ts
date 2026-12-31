import { Readable } from 'node:stream';
import type { FastifyReply } from 'fastify';
import { cToF, isTemperatureOnly, pressureIn, sgToPlato, type Pill } from '@rapthooker/shared';
import type { Store } from '../db.js';
import { calibrate, remeasure, type MeasuredBy } from '../pills.js';

const csvNumber = (v: number | null, d: number) => (v === null || !Number.isFinite(v) ? '' : v.toFixed(d));
const fahrenheit = (c: number | null) => (c === null ? null : cToF(c));

/**
 * A pill's calibrated readings between two times as CSV lines (the header first). The gravity is the one the pill's
 * model uses (unsmoothed), next to the gravity the pill sent. A thermometer only has the temperature and signal
 * columns, a Pressure Controller its pressure too, and a scale's platform the weight and what it makes. What was in a
 * keg goes by the one that was there then (`measuredBy`, PillService's), or the device's as it's set up now. Also used
 * by the weekly CSV backups.
 */
export function* csvLines(
  store: Store,
  pill: Pill,
  from: number,
  to: number,
  measuredBy: (ts: number) => MeasuredBy = () => ({ vessel: pill.vessel, platform: pill.scale }),
): Generator<string> {
  const { offsets, model } = pill;
  if (pill.kind === 'scale') {
    // What was in the container, from the weight and what was on the platform then, or from a keg's pours. The last two
    // are always by weight.
    yield 'timestamp,unix_ms,weight_g,contents_g,fill_percent,volume_litres,weighed_g,weighed_litres\n';
    for (const raw of store.iterateReadings(pill.id, from, to)) {
      const by = measuredBy(raw.ts);
      const r = remeasure(calibrate(raw, offsets, undefined, undefined, undefined, by.platform), by);
      // In today's grams, if the scale was calibrated with the keg on.
      const weight = r.weight == null ? null : r.weight * (by.ratio?.(raw.ts) ?? 1);
      yield [
        new Date(r.ts).toISOString(),
        r.ts,
        csvNumber(weight, 1),
        csvNumber(r.contents ?? null, 1),
        csvNumber(r.fill ?? null, 1),
        csvNumber(r.volume ?? null, 3),
        csvNumber((r.weighed === undefined ? r.contents : r.weighed) ?? null, 1),
        csvNumber((r.weighedVolume === undefined ? r.volume : r.weighedVolume) ?? null, 3),
      ].join(',') + '\n';
    }
    return;
  }
  if (isTemperatureOnly(pill.kind)) {
    yield 'timestamp,unix_ms,temperature_c,temperature_f,rssi_dbm\n';
    for (const raw of store.iterateReadings(pill.id, from, to)) {
      const r = calibrate(raw, offsets);
      yield [new Date(r.ts).toISOString(), r.ts, csvNumber(r.temperature, 2), csvNumber(fahrenheit(r.temperature), 2), r.rssi ?? ''].join(
        ',',
      ) + '\n';
    }
    return;
  }
  if (pill.kind === 'laser-level') {
    // How full the keg was, from the distance and the keg it was then.
    yield 'timestamp,unix_ms,distance_mm,fill_percent,volume_litres,temperature_c,temperature_f,battery_percent,rssi_dbm\n';
    for (const raw of store.iterateReadings(pill.id, from, to)) {
      const r = calibrate(raw, offsets, undefined, undefined, measuredBy(raw.ts).vessel);
      yield [
        new Date(r.ts).toISOString(),
        r.ts,
        csvNumber(r.distance ?? null, 0),
        csvNumber(r.fill ?? null, 1),
        csvNumber(r.volume ?? null, 2),
        csvNumber(r.temperature, 2),
        csvNumber(fahrenheit(r.temperature), 2),
        csvNumber(r.battery, 1),
        r.rssi ?? '',
      ].join(',') + '\n';
    }
    return;
  }
  if (pill.kind === 'pressure-controller') {
    // Pressure above the air around it, in each unit, and the temperature of the gas it measured it in.
    yield 'timestamp,unix_ms,pressure_kpa,pressure_psi,pressure_bar,temperature_c,temperature_f,rssi_dbm\n';
    for (const raw of store.iterateReadings(pill.id, from, to)) {
      const r = calibrate(raw, offsets);
      const kPa = r.pressure ?? null;
      yield [
        new Date(r.ts).toISOString(),
        r.ts,
        csvNumber(kPa, 2),
        csvNumber(kPa === null ? null : pressureIn(kPa, 'psi'), 2),
        csvNumber(kPa === null ? null : pressureIn(kPa, 'bar'), 4),
        csvNumber(r.temperature, 2),
        csvNumber(fahrenheit(r.temperature), 2),
        r.rssi ?? '',
      ].join(',') + '\n';
    }
    return;
  }
  if (pill.kind === 'ispindel') {
    yield 'timestamp,unix_ms,gravity_sg,gravity_plato,temperature_c,temperature_f,battery_percent,battery_volts,wifi_rssi_dbm,tilt_degrees,ispindel_gravity_sg,plausible\n';
    for (const raw of store.iterateReadings(pill.id, from, to)) {
      const r = calibrate(raw, offsets, { ...model, smoothing: 'off', velocitySource: 'pill' });
      yield [
        new Date(r.ts).toISOString(),
        r.ts,
        csvNumber(r.gravity, 5),
        csvNumber(r.gravity === null ? null : sgToPlato(r.gravity), 2),
        csvNumber(r.temperature, 2),
        csvNumber(fahrenheit(r.temperature), 2),
        csvNumber(r.battery, 1),
        csvNumber(r.voltage ?? null, 3),
        r.rssi ?? '',
        csvNumber(r.tilt, 2),
        csvNumber(r.pillGravity, 5),
        r.plausible ? 1 : 0,
      ].join(',') + '\n';
    }
    return;
  }
  yield 'timestamp,unix_ms,gravity_sg,gravity_plato,temperature_c,temperature_f,velocity_points_per_day,battery_percent,rssi_dbm,tilt_degrees,accel_x,accel_y,accel_z,pill_gravity_sg,plausible\n';
  for (const raw of store.iterateReadings(pill.id, from, to)) {
    const r = calibrate(raw, offsets, { ...model, smoothing: 'off', velocitySource: 'pill' });
    yield [
      new Date(r.ts).toISOString(),
      r.ts,
      csvNumber(r.gravity, 5),
      csvNumber(r.gravity === null ? null : sgToPlato(r.gravity), 2),
      csvNumber(r.temperature, 2),
      csvNumber(fahrenheit(r.temperature), 2),
      csvNumber(r.velocity, 3),
      csvNumber(r.battery, 1),
      r.rssi ?? '',
      csvNumber(r.tilt, 2),
      r.x ?? '',
      r.y ?? '',
      r.z ?? '',
      csvNumber(r.pillGravity, 5),
      r.plausible ? 1 : 0,
    ].join(',') + '\n';
  }
}

/** Streams a pill's readings between two times as a CSV download. */
export function sendCsv(
  store: Store,
  reply: FastifyReply,
  pill: Pill,
  from: number,
  to: number,
  filename: string,
  measuredBy?: (ts: number) => MeasuredBy,
) {
  const safe = filename.replace(/[^\w.-]+/g, '-').replace(/-+/g, '-');
  return reply
    .header('Content-Type', 'text/csv; charset=utf-8')
    .header('Content-Disposition', `attachment; filename="${safe}"`)
    .send(Readable.from(csvLines(store, pill, from, to, measuredBy)));
}

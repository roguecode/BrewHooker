import { afterEach, describe, expect, it } from 'vitest';
import { buildContext, decryptRaptB1, encodeRaptB1 } from '@rapthooker/shared';
import { ClockGuard } from '../clock.js';
import { PillError, PillService, THERMOMETER_SAMPLE_MS } from '../pills.js';
import { BrewError, BrewService } from '../brews.js';
import { decodeRapt, RAPT_COMPANY_ID } from '../ble/rapt.js';
import type { Advert } from '../ble/scanner.js';
import { csvLines } from '../routes/csv.js';
import { hasEntity, MQTT_ENTITIES, statePayload } from '../mqtt.js';
import { CAPTURED_PRESSURE_CONTROLLER, silent, tempStore } from './helpers.js';

// Made up, but as in issue #61 the MAC in its adverts is its Bluetooth address with 2 off the last octet.
const ADDR = '68:EE:8F:12:34:86';
const MAC = '68ee8f123484';
const THING = 'SpundingValve-11111111-2222-4333-8444-555555555555';

let cleanup: (() => void) | undefined;
afterEach(() => cleanup?.());

/** What it sends: 3 hex characters of °C × 10, then 3 of psi × 10. */
const plain = (tempC: number, psi: number) => [tempC * 10, psi * 10].map((v) => Math.round(v).toString(16).padStart(3, '0')).join('');

function setup() {
  const t = tempStore();
  cleanup = t.cleanup;
  let now = Date.UTC(2026, 11, 22, 2, 20);
  let nonce = 1;
  const clock = new ClockGuard({ syncFile: '/sync', maxWaitMs: 600_000, exists: () => true, now: () => now, mono: () => now });
  const pills = new PillService(t.store, clock, silent, () => now);
  pills.load();
  const brews = new BrewService(t.store, pills, silent, () => now);
  pills.brewOf = (id) => brews.activeFor(id);
  const hear = (tempC: number, psi: number) => {
    const hex = encodeRaptB1(MAC, (nonce++).toString(16).padStart(8, '0'), plain(tempC, psi), THING);
    const advert: Advert = {
      address: ADDR,
      rssi: -76,
      manufacturer: new Map([[RAPT_COMPANY_ID, Buffer.from(hex, 'hex')]]),
      at: now,
      mono: now,
      cached: false,
    };
    pills.handleAdvert(advert);
  };
  return {
    store: t.store,
    pills,
    brews,
    hear,
    advance: (ms: number) => (now += ms),
    now: () => now,
    restart: () => {
      const again = new PillService(t.store, clock, silent, () => now);
      again.load();
      return again;
    },
  };
}

describe('RAPT Pressure Controller', () => {
  it("hears a real one's encrypted adverts as a RAPT device to unlock, by the MAC in them", () => {
    const t = setup();
    for (const hex of CAPTURED_PRESSURE_CONTROLLER.adverts) {
      expect(decodeRapt(RAPT_COMPANY_ID, Buffer.from(hex, 'hex'))).toEqual({ kind: 'b1', mac: '68:EE:8F:12:34:84', rawHex: hex });
      // Without its own thingName nothing in them can be read.
      expect(decryptRaptB1(hex, THING)?.validHexFormat).toBe(false);
      t.pills.handleAdvert({
        address: CAPTURED_PRESSURE_CONTROLLER.address,
        rssi: -84,
        manufacturer: new Map([[RAPT_COMPANY_ID, Buffer.from(hex, 'hex')]]),
        at: t.now(),
        mono: t.now(),
        cached: false,
      });
    }
    expect(t.pills.nearby()).toEqual([
      expect.objectContaining({ address: ADDR, raptId: '68:EE:8F:12:34:84', latest: null, b1Hex: CAPTURED_PRESSURE_CONTROLLER.adverts[1] }),
    ]);
  });

  it('is added by its thingName, starting with what it last sent, and keeps the thingName private', () => {
    const t = setup();
    t.hear(28.1, 32.3);
    expect(t.pills.nearby()).toEqual([expect.objectContaining({ address: ADDR, kind: 'temp-controller', raptId: '68:EE:8F:12:34:84' })]);
    expect(() => t.pills.adopt(ADDR, { kind: 'pressure-controller' })).toThrow(PillError);

    // The Temperature Controller tab sends its own kind: the thingName says what it is.
    const pc = t.pills.adopt(ADDR, { kind: 'temp-controller', thingName: THING });
    expect(pc).toMatchObject({
      kind: 'pressure-controller',
      name: 'RAPT Pressure Controller 3484',
      raptId: '68:EE:8F:12:34:84',
      hasThingName: true,
      info: { deviceType: 'RAPT Pressure Controller' },
    });
    expect(pc).not.toHaveProperty('probeOnly');
    expect(pc).not.toHaveProperty('chamberPillIds');
    expect(JSON.stringify(pc)).not.toContain(THING);
    expect(pc.live.latest).toMatchObject({ temperature: 28.1, pressure: 222.701, gravity: null, battery: null, tilt: null });
    expect(() => t.brews.start(pc.id, { name: 'Pils' })).toThrow(BrewError);
  });

  it('records what it last sent once a minute, and stays a Pressure Controller', () => {
    const t = setup();
    t.hear(28.1, 32.3);
    const id = t.pills.adopt(ADDR, { thingName: THING }).id;
    expect(t.store.countReadings(id)).toBe(1);

    // It sends every couple of seconds; the regulator tops it up to 33.7 psi just before the minute's up.
    for (let s = 2; s < 60; s += 2) {
      t.advance(2000);
      t.hear(28.0, s < 56 ? 32.0 : 33.7);
    }
    expect(t.store.countReadings(id)).toBe(1);
    t.advance(2000);
    t.hear(27.9, 33.4);
    expect(t.store.countReadings(id)).toBe(2);
    expect(t.store.latestReadings(id, 1)[0]).toMatchObject({ sg: null, temp: 27.9, battery: null, pressure: 230.285 });
    expect(t.pills.get(id)?.live.latest?.pressure).toBe(230.285);

    const h = t.store.history(id, t.now() - 5 * 60_000, t.now() + 1, {
      maxPoints: 100,
      gapMs: 600_000,
      offsets: { gravity: 0, temperature: 0 },
    });
    expect(h.pressure).toEqual([222.701, 230.285]);
    expect(h.gravity).toEqual([null, null]);
    // Averaged over 15-minute buckets for long ranges.
    const long = t.store.history(id, t.now() - 30 * 86_400_000, t.now() + 1, {
      maxPoints: 100,
      gapMs: 600_000,
      offsets: { gravity: 0, temperature: 0 },
    });
    expect(long.pressure?.filter((p) => p !== null)).toEqual([226.493]);

    t.advance(THERMOMETER_SAMPLE_MS);
    t.hear(27.5, 33.0);
    const again = t.restart();
    expect(again.get(id)).toMatchObject({ kind: 'pressure-controller', hasThingName: true });
    expect(again.get(id)?.live.latest?.pressure).toBeCloseTo(227.527, 3);
  });

  it("isn't changed into another kind of device", () => {
    const t = setup();
    t.hear(28.1, 32.3);
    const id = t.pills.adopt(ADDR, { thingName: THING }).id;
    expect(() => t.pills.update(id, { thingName: 'TempController-11111111-2222-4333-8444-555555555555' })).toThrow(
      /RAPT Temperature Controller's, not this device's/,
    );
    expect(() => t.pills.update(id, { probeOnly: true })).toThrow(PillError);
    expect(t.pills.get(id)).toMatchObject({ kind: 'pressure-controller', hasThingName: true });
    // A thingName from re-registering it is fine.
    expect(t.pills.update(id, { thingName: 'SpundingValve-22222222-2222-4333-8444-555555555555' }).kind).toBe('pressure-controller');
  });

  it('exports, sends and announces its pressure', () => {
    const t = setup();
    t.hear(28.1, 32.3);
    const pill = t.pills.adopt(ADDR, { thingName: THING });

    const csv = [...csvLines(t.store, pill, 0, t.now() + 1)];
    expect(csv[0]).toBe('timestamp,unix_ms,pressure_kpa,pressure_psi,pressure_bar,temperature_c,temperature_f,rssi_dbm\n');
    expect(csv[1]).toMatch(/,222\.70,32\.30,2\.2270,28\.10,82\.58,-76\n$/);

    expect(MQTT_ENTITIES.filter((e) => hasEntity(pill, e)).map((e) => e.object)).toEqual([
      'temperature',
      'signal_strength',
      'pressure',
      'last_reading',
    ]);
    expect(statePayload(pill, pill.live.latest!)).toMatchObject({ pressure: 222.7, temperature: 28.1, gravity: null, battery: null });

    const ctx = buildContext({
      pill,
      reading: pill.live.latest!,
      brew: null,
      gravityUnit: 'sg',
      temperatureUnit: 'C',
      intervalSec: 900,
      now: t.now(),
      appVersion: 'test',
    });
    expect(ctx).toMatchObject({ device: 'pressure-controller', pressure_kpa: 222.7, pressure_psi: 32.3, pressure_bar: 2.227 });
  });
});

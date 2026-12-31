import { afterEach, describe, expect, it } from 'vitest';
import { encodeRaptB1 } from '@rapthooker/shared';
import { ClockGuard } from '../clock.js';
import { PillError, PillService, THERMOMETER_SAMPLE_MS } from '../pills.js';
import { BrewError, BrewService } from '../brews.js';
import { encodeRaptV2, RAPT_COMPANY_ID } from '../ble/rapt.js';
import type { Advert } from '../ble/scanner.js';
import { csvLines } from '../routes/csv.js';
import { silent, tempStore } from './helpers.js';

const CTL_ADDR = 'E0:E2:E6:96:B6:12';
const CTL_MAC = 'e0e2e696b610';
const CTL_THING = 'TempController-11111111-2222-4333-8444-555555555555';

const CHM_ADDR = 'E0:E2:E6:AA:BB:12';
const CHM_MAC = 'e0e2e6aabb10';
const CHM_THING = 'FermentationChamber-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

const PILL_ADDR = 'C4:5B:BE:B2:BE:0A';

let cleanup: (() => void) | undefined;
afterEach(() => cleanup?.());

const tempPlain = (tempC: number) =>
  `${Math.round(tempC * 10)
    .toString(16)
    .padStart(3, '0')}000`;

function setup(opts: { holdMs?: number } = {}) {
  const t = tempStore();
  cleanup = t.cleanup;
  let now = Date.UTC(2026, 11, 20, 9);
  let nonce = 1;
  const clock = new ClockGuard({ syncFile: '/sync', maxWaitMs: 600_000, exists: () => true, now: () => now, mono: () => now });
  const pills = new PillService(t.store, clock, silent, () => now, opts);
  pills.load();
  const brews = new BrewService(t.store, pills, silent, () => now);
  pills.brewOf = (id) => brews.activeFor(id);

  const hearB1 = (tempC: number, opts: { address?: string; mac?: string; thingName?: string; rssi?: number } = {}) => {
    const nonceHex = (nonce++).toString(16).padStart(8, '0');
    const hex = encodeRaptB1(opts.mac ?? CTL_MAC, nonceHex, tempPlain(tempC), opts.thingName ?? CTL_THING);
    const advert: Advert = {
      address: opts.address ?? CTL_ADDR,
      rssi: opts.rssi ?? -68,
      manufacturer: new Map([[RAPT_COMPANY_ID, Buffer.from(hex, 'hex')]]),
      at: now,
      mono: now,
      cached: false,
    };
    pills.handleAdvert(advert);
  };

  const hearPill = (tempC: number, sg = 1.045) => {
    const advert: Advert = {
      address: PILL_ADDR,
      rssi: -80,
      manufacturer: new Map([[RAPT_COMPANY_ID, encodeRaptV2({ sg, temp: tempC, velocity: null, battery: 75, x: 36, y: -1044, z: -488 })]]),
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
    hearB1,
    hearPill,
    advance: (ms: number) => (now += ms),
    now: () => now,
    restart: () => {
      const again = new PillService(t.store, clock, silent, () => now);
      again.load();
      return again;
    },
  };
}

describe('RAPT Temperature Controller & Fermentation Chamber', () => {
  it('lists encrypted B1 adverts nearby, distinguishes Controller vs Chamber on adopt, and keeps thingName private', () => {
    const t = setup();
    t.hearB1(20.0);
    const near = t.pills.nearby();
    expect(near).toEqual([
      expect.objectContaining({
        address: CTL_ADDR,
        kind: 'temp-controller',
        raptId: 'E0:E2:E6:96:B6:10',
        latest: null,
        b1Hex: expect.stringMatching(/^5054b1e0e2e696b610/),
      }),
    ]);

    // Adopting without thingName is rejected.
    expect(() => t.pills.adopt(CTL_ADDR, {})).toThrow(PillError);

    const ctl = t.pills.adopt(CTL_ADDR, { thingName: CTL_THING });
    expect(ctl).toMatchObject({
      kind: 'temp-controller',
      name: 'RAPT Temp Controller B610',
      raptId: 'E0:E2:E6:96:B6:10',
      hasThingName: true,
      probeOnly: false,
      linkedPillId: null,
    });
    // The secret thingName itself must never appear in API views.
    expect(JSON.stringify(ctl)).not.toContain(CTL_THING);
    // Initial reading decrypted from the heard nearby B1 advert right away.
    expect(ctl.live.latest).toMatchObject({ temperature: 20, gravity: null, battery: null });

    // A FermentationChamber-… thingName adopts as ferm-chamber automatically.
    t.hearB1(4.2, { address: CHM_ADDR, mac: CHM_MAC, thingName: CHM_THING });
    const chamber = t.pills.adopt(CHM_ADDR, { name: 'Lagering Fridge', thingName: CHM_THING });
    expect(chamber).toMatchObject({
      kind: 'ferm-chamber',
      name: 'Lagering Fridge',
      raptId: 'E0:E2:E6:AA:BB:10',
      hasThingName: true,
    });
    expect(chamber.live.latest?.temperature).toBe(4.2);
    expect(() => t.brews.start(chamber.id, { name: 'Pils' })).toThrow(BrewError);

    // Restart preserves kind, readings, and secret thingName without exposing it.
    const reloaded = t.restart();
    expect(reloaded.get(chamber.id)).toMatchObject({ kind: 'ferm-chamber', hasThingName: true });
    expect(JSON.stringify(reloaded.list())).not.toContain(CHM_THING);
  });

  it('smooths out brief 2–6 s probe blips over a 15 s median window', () => {
    const t = setup();
    t.hearB1(6.3);
    const ctl = t.pills.adopt(CTL_ADDR, { thingName: CTL_THING });
    expect(t.store.countReadings(ctl.id)).toBe(1);

    // Advance near the 60 s sample mark: mostly 6.3 °C, with a 4 s blip of 7.9 °C right at the end (issue #52).
    t.advance(45_000);
    for (let i = 0; i < 11; i++) {
      t.advance(1000);
      t.hearB1(6.3);
    }
    for (let i = 0; i < 4; i++) {
      t.advance(1000);
      t.hearB1(7.9);
    }
    // At 60 s since adopt, the 15 s window has 11 × 6.3 °C and 4 × 7.9 °C -> median is 6.3 °C, not 7.9 °C!
    expect(t.store.countReadings(ctl.id)).toBe(2);
    expect(t.pills.get(ctl.id)!.live.latest?.temperature).toBe(6.3);

    const csv = [...csvLines(t.store, t.pills.get(ctl.id)!, 0, t.now())].join('');
    expect(csv.split('\n')[0]).toBe('timestamp,unix_ms,temperature_c,temperature_f,rssi_dbm');
    expect(csv).toContain(',6.30,');
    expect(csv).not.toContain(',7.90,');
  });

  it('records only the built-in probe readings around paired Pill transmissions when probeOnly is enabled', () => {
    const t = setup();
    t.hearPill(6.25);
    const pill = t.pills.adopt(PILL_ADDR, { name: 'Lager Pill' });

    t.hearB1(6.3);
    const ctl = t.pills.adopt(CTL_ADDR, {
      name: 'Fridge',
      thingName: CTL_THING,
      probeOnly: true,
      linkedPillId: pill.id,
    });
    // probeOnly doesn't commit the Pill's 6.3 °C temperature on adopt.
    expect(t.store.countReadings(ctl.id)).toBe(0);

    // For 2 minutes the controller broadcasts the Pill's 6.3 °C while the Pill hasn't transmitted again: ignored.
    for (let i = 0; i < 8; i++) {
      t.advance(15_000);
      t.hearB1(6.3);
    }
    expect(t.store.countReadings(ctl.id)).toBe(0);

    // Now the Pill wakes up: 2 s before BrewHooker receives the Pill packet, the controller briefly sends its wired probe (7.9 °C).
    t.advance(THERMOMETER_SAMPLE_MS);
    t.hearB1(7.9);
    t.advance(2000);
    t.hearPill(6.25);
    t.advance(2000);
    t.hearB1(6.3);

    expect(t.store.countReadings(ctl.id)).toBe(1);
    expect(t.pills.get(ctl.id)!.live.latest?.temperature).toBe(7.9);
  });

  it('says when the thingName is another device’s, and records once it has the right one', () => {
    const t = setup();
    t.hearB1(4);
    const pillThing = 'Pill-99999999-2222-4333-8444-555555555555';
    const ctl = t.pills.adopt(CTL_ADDR, { kind: 'temp-controller', thingName: pillThing });
    expect(ctl).toMatchObject({ hasThingName: true, thingNameFits: false, live: { online: true, latest: null } });
    for (let i = 0; i < 60; i++) {
      t.advance(2000);
      t.hearB1(4);
    }
    expect(t.pills.get(ctl.id)).toMatchObject({ thingNameFits: false, live: { online: true, lastReadingAt: null } });

    // Not known after a restart until it's heard, which is worth telling the app about.
    const again = t.restart();
    expect(again.get(ctl.id)!.thingNameFits).toBeNull();

    // The new key is checked against what was last heard, so the answer is there straight away.
    expect(t.pills.update(ctl.id, { thingName: CTL_THING.replace('1111', '2222') }).thingNameFits).toBe(false);
    expect(t.pills.update(ctl.id, { thingName: CTL_THING }).thingNameFits).toBe(true);
    t.advance(2000);
    t.hearB1(4);
    expect(t.pills.get(ctl.id)).toMatchObject({ thingNameFits: true, live: { latest: { temperature: 4 } } });
  });

  /** A Pill's transmission every 15 minutes, with the controller heard every 2 s: `sends` gives °C, by seconds from it. */
  function pairedFor(
    transmissions: number,
    pillReads: number | ((n: number) => number),
    sends: (n: number, sec: number) => number,
    opts: { holdMs?: number } = {},
  ) {
    const pillTemp = typeof pillReads === 'number' ? () => pillReads : pillReads;
    const t = setup(opts);
    t.hearPill(pillTemp(0));
    const pill = t.pills.adopt(PILL_ADDR, { name: 'Lager Pill' });
    t.hearB1(sends(0, 60));
    const ctl = t.pills.adopt(CTL_ADDR, { thingName: CTL_THING, probeOnly: true, linkedPillId: pill.id });
    const recorded: number[] = [];
    t.pills.on('reading', (id: string, r: { temperature: number }) => id === ctl.id && recorded.push(r.temperature));
    const after: number[] = [];
    for (let n = 1; n <= transmissions; n++) {
      for (let sec = -450; sec < 450; sec += 2) {
        t.advance(2000);
        if (sec === 0) t.hearPill(pillTemp(n), 1.045 - n / 10_000);
        t.hearB1(sends(n, sec));
      }
      after.push(recorded.length);
    }
    return { recorded, after };
  }

  it('records as usual when a probeOnly controller only ever sends its own probe', () => {
    // In the fridge with the Pill, so within 0.2 °C of it: nothing to tell apart when the Pill transmits.
    const { recorded, after } = pairedFor(8, 4, (_n, sec) => (sec > 100 ? 4.1 : 4));
    expect(after.slice(0, 3)).toEqual([0, 0, 0]);
    expect(after[7]! - after[6]!).toBe(15);
    expect(new Set(recorded)).toEqual(new Set([4, 4.1]));
  });

  it("never records the Pill's temperature for a probeOnly controller, even when most probe readings are missed", () => {
    // The Pill's 18 °C, but for 4 s of its probe's 4 °C at a transmission: only heard one time in three.
    const { recorded } = pairedFor(60, 18, (n, sec) => (n % 3 === 1 && Math.abs(sec) <= 2 ? 4 : 18));
    expect(recorded).toEqual(Array(20).fill(4));
  });

  it.each([0, 60_000])('records the probe, not what the Pill read before, while the beer cools (readings held %i ms)', (holdMs) => {
    // Half a degree down each time. The controller shows the Pill's last reading until the new one, but for 4 s of its probe's.
    const pill = (n: number) => 18 - n * 0.5;
    const shows = (n: number, sec: number) => (Math.abs(sec + 2) <= 2 ? 4 : pill(sec < 0 ? n - 1 : n));
    expect(pairedFor(10, pill, shows, { holdMs }).recorded).toEqual(Array(10).fill(4));

    // The controller missed every other transmission, so it still shows the reading before that.
    const missed = (n: number, sec: number) => (n % 2 === 0 ? pill(n - 1) : sec < -4 ? pill(Math.max(0, n - 2)) : shows(n, sec));
    expect(pairedFor(10, pill, missed, { holdMs }).recorded).toEqual(Array(5).fill(4));
  });

  it('links multiple hydrometers to a chamber and drops removed ones cleanly', () => {
    const t = setup();
    t.hearPill(18.5, 1.048);
    const p1 = t.pills.adopt(PILL_ADDR, { name: 'Ale #1' });
    const p2Addr = 'C4:5B:BE:B2:CC:0A';
    t.pills.handleAdvert({
      address: p2Addr,
      rssi: -74,
      manufacturer: new Map([
        [RAPT_COMPANY_ID, encodeRaptV2({ sg: 1.032, temp: 19.1, velocity: -5, battery: 82, x: 36, y: -1044, z: -488 })],
      ]),
      at: t.now(),
      mono: t.now(),
      cached: false,
    });
    const p2 = t.pills.adopt(p2Addr, { name: 'Ale #2' });

    t.hearB1(17.2, { address: CHM_ADDR, mac: CHM_MAC, thingName: CHM_THING });
    const chamber = t.pills.adopt(CHM_ADDR, {
      name: 'Double Chamber',
      thingName: CHM_THING,
      chamberPillIds: [p1.id, p2.id, p1.id],
    });
    expect(chamber.chamberPillIds).toEqual([p1.id, p2.id]);

    // Removing one of the pills drops it from chamberPillIds without breaking the chamber.
    t.pills.remove(p1.id);
    expect(t.pills.get(chamber.id)!.chamberPillIds).toEqual([p2.id]);
  });
});

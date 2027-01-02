import { afterEach, describe, expect, it } from 'vitest';
import type { AbvFormula, Brew, BrewAlert, BrewCurve, BrewEvent, BrewProfile } from '@rapthooker/shared';
import { parseConfig } from '../config.js';
import { ClockGuard } from '../clock.js';
import { PillService } from '../pills.js';
import { BrewService } from '../brews.js';
import { WebhookService } from '../webhooks.js';
import { AlertService } from '../alerts.js';
import { Maintenance } from '../maintenance.js';
import { buildServer, Settings } from '../server.js';
import { UnavailableScanner } from '../ble/scanner.js';
import { encodeRaptV2, RAPT_COMPANY_ID } from '../ble/rapt.js';
import type { Advert } from '../ble/scanner.js';
import type { PushService } from '../push.js';
import { MqttService } from '../mqtt.js';
import { ChannelService } from '../channels.js';
import { UpdateService } from '../updates.js';
import { SystemService } from '../system.js';
import { TokenService } from '../tokens.js';
import { LogBuffer } from '../logbuffer.js';
import type { Store } from '../db.js';
import { silent, tempStore, testIspindel, testScreens } from './helpers.js';

const ADDR = '08:B6:1F:00:00:66';
const MIN = 60_000;
const HOUR = 60 * MIN;
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

function setup() {
  const t = tempStore();
  cleanups.push(t.cleanup);
  let now = Date.UTC(2026, 9, 1, 12);
  let formula: AbvFormula = 'standard';
  const clock = new ClockGuard({ syncFile: null, maxWaitMs: 0, now: () => now, mono: () => now });
  const pills = new PillService(t.store, clock, silent, () => now);
  pills.load();
  const brews = new BrewService(t.store, pills, silent, () => now);
  brews.abvFormula = () => formula;
  pills.brewOf = (id) => brews.activeFor(id);
  pills.on('reading', (id: string, r) => brews.onReading(id, r));
  pills.on('offsets', (id: string) => brews.refresh(id));
  let x = 0;
  const advert = (sg: number, temp = 20): Advert => ({
    address: ADDR,
    rssi: -50,
    manufacturer: new Map([[RAPT_COMPANY_ID, encodeRaptV2({ sg, temp, velocity: -2, battery: 90, x: x++, y: 0, z: 1000 })]]),
    at: now,
    mono: now,
    cached: false,
  });
  const { id } = pills.adopt(ADDR, {});
  return {
    store: t.store,
    pills,
    brews,
    id,
    /** A reading straight from the pill, `ms` after the last one. */
    send: (sg: number, ms = 10 * MIN, temp = 20) => {
      now += ms;
      pills.handleAdvert(advert(sg, temp));
    },
    advance: (ms: number) => (now += ms),
    now: () => now,
    setFormula: (f: AbvFormula) => (formula = f),
  };
}

/** Stores a reading directly (for long synthetic brews). */
function add(store: Store, pillId: string, ts: number, sg: number, opts: { temp?: number; flags?: number; x?: number; z?: number } = {}) {
  store.addReading(pillId, {
    ts,
    sg,
    temp: opts.temp ?? 20,
    velocity: null,
    battery: 90,
    rssi: -60,
    x: opts.x ?? 0,
    y: 0,
    z: opts.z ?? 1000,
    flags: opts.flags ?? 0,
  });
}

/** A typical ale: 1.050 down to 1.010, halfway after 30 hours. */
const ale = (h: number) => 1.01 + 0.04 / (1 + Math.exp(0.12 * (h - 30)));

describe('automatic OG', () => {
  it('skips the settling hour and implausible readings, and takes the median up to hour 3', () => {
    const t = setup();
    const brew = t.brews.start(t.id, { name: 'Pale' });
    // Settling: reads high while bubbles cling to the pill.
    for (let i = 0; i < 6; i++) t.send(1.058);
    expect(t.brews.activeFor(t.id)!.stats.og).toBeCloseTo(1.058, 4);
    // Settled, with a wild reading and a few from a pill lying on its side.
    for (let i = 0; i < 12; i++) t.send(i === 4 ? 1.07 : i % 5 === 1 ? 0.5 : 1.05);
    for (let i = 0; i < 12; i++) t.send(1.045);
    const live = t.brews.activeFor(t.id)!.stats;
    expect(live.og).toBeCloseTo(1.05, 4);
    expect(live.ogAuto).toBe(true);
    // A full recompute agrees with the live one.
    t.brews.refresh(t.id);
    expect(t.brews.get(brew.id)!.stats.og).toBeCloseTo(1.05, 4);
  });

  it('keeps a manual OG and uses the gravity from a tilt-calibrated pill', () => {
    const t = setup();
    const start = t.now();
    const at = start - 10 * MIN;
    // sg = 1 + (tilt − 20) × 0.0025; tilt 40° gives 1.050 whatever the pill itself says (1.030).
    t.pills.update(t.id, {
      model: {
        gravitySource: 'tilt',
        tiltPoints: [
          { tilt: 20, sg: 1.0, at },
          { tilt: 60, sg: 1.1, at },
        ],
      },
    });
    const forty = { x: Math.round(Math.sin((40 * Math.PI) / 180) * 1000), z: Math.round(Math.cos((40 * Math.PI) / 180) * 1000) };
    for (let i = 1; i <= 24; i++) add(t.store, t.id, start + i * 10 * MIN, 1.03, forty);
    t.advance(5 * HOUR);
    const auto = t.brews.start(t.id, { name: 'Tilted' }, start);
    expect(auto.stats.og).toBeCloseTo(1.05, 3);
    expect(auto.stats.gravity).toBeCloseTo(1.05, 3);
    const manual = t.brews.update(auto.id, { og: 1.062 });
    expect(manual.stats).toMatchObject({ og: 1.062, ogAuto: false });
  });

  it('survives old raw readings being pruned: stats come from the 15-minute averages', () => {
    const t = setup();
    // A 45-day lager, 1.050 down to 1.010, a reading every 15 minutes.
    const start = t.now() - 45 * 24 * HOUR;
    const lager = (h: number) => 1.01 + 0.04 / (1 + Math.exp(0.05 * (h - 200)));
    for (let i = 0; i <= 45 * 24 * 4; i++) {
      const ts = start + i * 15 * MIN;
      add(t.store, t.id, ts, lager((ts - start) / HOUR), { temp: i < 96 ? 9 : 12 });
    }
    const brew = t.brews.start(t.id, { name: 'Lager' }, start);
    const before = t.brews.get(brew.id)!.stats;
    expect(before.og).toBeCloseTo(1.05, 3);
    // Raw readings older than 30 days go; a restart recalculates the running brew.
    t.store.pruneRaw(t.now() - 30 * 24 * HOUR);
    const again = new BrewService(t.store, t.pills, silent, t.now);
    again.load();
    const after = again.get(brew.id)!.stats;
    expect(after.og).toBeCloseTo(before.og!, 3);
    expect(after.abv).toBeCloseTo(before.abv!, 1);
    expect(after.readings).toBeGreaterThan(before.readings * 0.95);
    expect(after.firstReadingAt).toBeLessThanOrEqual(start + 15 * MIN);
    expect(after.tempMin).toBeCloseTo(9, 1);
    // Ending it saves the right numbers.
    const ended = again.end(brew.id);
    expect(ended.stats.og).toBeCloseTo(before.og!, 3);
    expect(ended.stats.gravity).toBeCloseTo(1.01, 3);
  });
});

describe('ABV', () => {
  it('uses the hub formula, live and for finished brews', () => {
    const t = setup();
    const brew = t.brews.start(t.id, { name: 'Barley wine', og: 1.08 });
    const sent: Brew[] = [];
    t.brews.on('brew', (b: Brew) => sent.push(b));
    t.send(1.01);
    expect(t.brews.activeFor(t.id)!.stats.abv).toBeCloseTo(9.19, 2);
    t.setFormula('alternative');
    t.brews.refreshAbv();
    expect(sent.at(-1)!.stats.abv).toBeCloseTo(9.75, 2);
    const ended = t.brews.end(brew.id);
    expect(ended.stats.abv).toBeCloseTo(9.75, 2);
    // Ending saves the final ABV, even before the gravity has settled.
    expect(ended.stats.finalAbv).toBeCloseTo(9.75, 2);
    t.setFormula('standard');
    expect(t.brews.get(brew.id)!.stats.finalAbv).toBeCloseTo(9.19, 2);
  });

  it("uses a brew's own formula whatever the hub's is, until it goes back to the hub's", () => {
    const t = setup();
    const brew = t.brews.start(t.id, { name: 'Barley wine', og: 1.08, abvFormula: 'alternative' });
    t.send(1.01);
    expect(t.brews.activeFor(t.id)).toMatchObject({ abvFormula: 'alternative', stats: { abv: 9.75 } });
    // Changing the hub's leaves it alone, and so does a change to the brew that doesn't mention it.
    t.setFormula('alternative');
    t.brews.refreshAbv();
    t.setFormula('standard');
    t.brews.refreshAbv();
    expect(t.brews.update(brew.id, { name: 'Barley wine #2' })).toMatchObject({ abvFormula: 'alternative', stats: { abv: 9.75 } });
    expect(t.brews.end(brew.id)).toMatchObject({ abvFormula: 'alternative', stats: { finalAbv: 9.75 } });

    // A finished brew can change too.
    expect(t.brews.update(brew.id, { abvFormula: null })).toMatchObject({ abvFormula: null, stats: { finalAbv: 9.19 } });
    t.setFormula('alternative');
    expect(t.brews.get(brew.id)!.stats.finalAbv).toBe(9.75);
    expect(t.brews.update(brew.id, { abvFormula: 'standard' })).toMatchObject({ abvFormula: 'standard', stats: { finalAbv: 9.19 } });
  });

  it("uses the hub's for a formula only a newer version knows, and keeps it", () => {
    const t = setup();
    const brew = t.brews.start(t.id, { name: 'Mead', og: 1.08 });
    t.store.saveBrew({ ...t.store.getBrewRow(brew.id)!, abv_formula: 'from-the-future' });
    t.brews.refresh(t.id);
    t.send(1.01);
    expect(t.brews.activeFor(t.id)).toMatchObject({ abvFormula: null, stats: { abv: 9.19 } });
    t.brews.update(brew.id, { name: 'Mead #2' });
    t.brews.end(brew.id);
    expect(t.store.getBrewRow(brew.id)!.abv_formula).toBe('from-the-future');
  });
});

describe('stable gravity and predictions', () => {
  it('fits the curve while fermenting and calls the final ABV once the gravity settles', () => {
    const t = setup();
    const start = t.now();
    const step = 15 * MIN;
    for (let ts = start + step; ts <= start + 30 * HOUR; ts += step) add(t.store, t.id, ts, ale((ts - start) / HOUR));
    t.advance(30 * HOUR);
    const brew = t.brews.start(t.id, { name: 'Ale', targetFg: 1.012 }, start);
    expect(brew.stats.stable).toBe(false);
    expect(brew.stats.finalAbv).toBeNull();
    expect(brew.stats.prediction).toMatchObject({ stage: 'active' });
    expect(Math.abs(brew.stats.prediction!.fg - 1.01)).toBeLessThan(0.003);
    expect(brew.stats.prediction!.finishAt).toBeGreaterThan(t.now());

    for (let ts = start + 30 * HOUR + step; ts <= start + 120 * HOUR; ts += step) add(t.store, t.id, ts, ale((ts - start) / HOUR));
    t.advance(90 * HOUR);
    t.brews.refresh(t.id);
    const done = t.brews.activeFor(t.id)!.stats;
    expect(done.stable).toBe(true);
    expect(done.prediction).toMatchObject({ stage: 'done', fg: 1.01 });
    expect(done.finalAbv).toBe(done.abv);
    expect(done.og).toBeCloseTo(ale(2), 3);
    expect(done.abv).toBeCloseTo((ale(2) - 1.01) * 131.25, 1);

    const ended = t.brews.end(brew.id);
    expect(ended.stats.prediction?.stage).toBe('done');
    expect(t.brews.get(brew.id)!.stats.stable).toBe(true);
  });

  it('refits a running brew at most every ten minutes', () => {
    const t = setup();
    t.brews.start(t.id, { name: 'Quick' });
    for (let i = 0; i < 80; i++) t.send(1.05, 15 * MIN);
    const fitted = t.brews.activeFor(t.id)!.stats.prediction!;
    expect(fitted.stage).toBe('lag');
    t.send(1.05, MIN);
    expect(t.brews.activeFor(t.id)!.stats.prediction!.fittedAt).toBe(fitted.fittedAt);
  });

  it('fits in slices on a slow board, to the same stats, and saves a finished brew with its prediction', async () => {
    const t = setup();
    const start = t.now();
    const step = 15 * MIN;
    for (let ts = start + step; ts <= start + 30 * HOUR; ts += step) add(t.store, t.id, ts, ale((ts - start) / HOUR));
    t.advance(30 * HOUR);
    const brew = t.brews.start(t.id, { name: 'Ale', targetFg: 1.012 }, start);

    const slow = new BrewService(t.store, t.pills, silent, t.now);
    slow.analyseInSlices = true;
    const sent: Brew[] = [];
    slow.on('brew', (b: Brew) => sent.push(b));
    slow.load();
    expect(slow.activeFor(t.id)!.stats.prediction).toBeNull();
    await slow.whenAnalysed();
    expect(sent.at(-1)!.stats).toEqual(brew.stats);
    expect(slow.activeFor(t.id)!.stats).toEqual(brew.stats);

    const ended = slow.end(brew.id);
    expect(ended.stats.prediction).toEqual(brew.stats.prediction);
    expect(slow.get(brew.id)!.stats.prediction).toEqual(brew.stats.prediction);
  });
});

describe('brew events', () => {
  it('adds, edits and deletes events, and keeps them on the running brew', () => {
    const t = setup();
    const brew = t.brews.start(t.id, { name: 'IPA' });
    t.advance(2 * HOUR);
    const sent: Brew[] = [];
    t.brews.on('brew', (b: Brew) => sent.push(b));
    const hop = t.brews.addEvent(brew.id, { at: t.now() - HOUR, kind: 'dry_hop', text: '50 g Citra' });
    const note = t.brews.addEvent(brew.id, { at: t.now() - 2 * HOUR, kind: 'note', text: 'Pitched US-05' });
    expect(t.brews.activeFor(t.id)!.events.map((e) => e.id)).toEqual([note.id, hop.id]);
    expect(sent.at(-1)!.events).toHaveLength(2);
    expect(t.pills.get(t.id)!.brew!.events).toHaveLength(2);

    t.brews.updateEvent(brew.id, hop.id, { at: hop.at, kind: 'dry_hop', text: '100 g Citra' });
    expect(t.brews.events(brew.id)[1]!.text).toBe('100 g Citra');
    t.brews.deleteEvent(brew.id, note.id);
    expect(t.brews.activeFor(t.id)!.events.map((e) => e.kind)).toEqual(['dry_hop']);

    // Readings keep the events on the live brew.
    t.send(1.05);
    expect(t.brews.activeFor(t.id)!.events).toHaveLength(1);

    // A running brew's events can be planned (a finished brew's can't: see below).
    expect(t.brews.addEvent(brew.id, { at: t.now() + HOUR, kind: 'note', text: 'Soon' }).at).toBe(t.now() + HOUR);
    expect(() => t.brews.addEvent(brew.id, { at: t.now() + 400 * 24 * HOUR, kind: 'note', text: 'Next year' })).toThrow(/during/);
    expect(() => t.brews.addEvent(brew.id, { at: t.now() - 5 * 24 * HOUR, kind: 'cold_crash', text: '' })).toThrow(/during/);
    expect(() => t.brews.addEvent(brew.id, { at: t.now(), kind: 'note', text: ' ' })).toThrow(/note/);
    expect(() => t.brews.deleteEvent('nope', hop.id)).toThrow(/Unknown/);
  });

  it('last a while when given an end, and can be left off the charts', () => {
    const t = setup();
    const brew = t.brews.start(t.id, { name: 'IPA' });
    t.advance(3 * 24 * HOUR);
    const hop = t.brews.addEvent(brew.id, { at: t.now() - 48 * HOUR, endAt: t.now() - HOUR, kind: 'dry_hop', text: '100 g Citra' });
    expect(hop).toMatchObject({ endAt: t.now() - HOUR, hidden: false });
    expect(t.brews.addEvent(brew.id, { at: t.now(), kind: 'note', text: 'Krausen dropped' })).toMatchObject({ endAt: null, hidden: false });

    // A change that leaves them out, as a script from before them would, keeps them.
    t.brews.updateEvent(brew.id, hop.id, { at: hop.at, kind: 'dry_hop', text: '120 g Citra' });
    expect(t.brews.events(brew.id)[0]).toMatchObject({ text: '120 g Citra', endAt: hop.endAt, hidden: false });
    expect(t.brews.updateEvent(brew.id, hop.id, { ...hop, hidden: true })).toMatchObject({ endAt: hop.endAt, hidden: true });
    expect(t.brews.activeFor(t.id)!.events[0]!.hidden).toBe(true);
    expect(t.store.getBrewEvent(hop.id)).toMatchObject({ end_at: hop.endAt, hidden: 1 });
    const moment = t.brews.updateEvent(brew.id, hop.id, { at: hop.at, endAt: null, kind: 'dry_hop', text: '' });
    expect(moment).toMatchObject({ endAt: null, hidden: true });

    const at = t.now() - HOUR;
    expect(() => t.brews.addEvent(brew.id, { at, endAt: at, kind: 'dry_hop', text: '' })).toThrow(/end after/);
    // An end can be planned, and so can a start.
    const planned = t.brews.addEvent(brew.id, { at, endAt: t.now() + 72 * HOUR, kind: 'dry_hop', text: 'Until Monday' });
    expect(planned.endAt).toBe(t.now() + 72 * HOUR);
    expect(t.brews.addEvent(brew.id, { at: t.now() + HOUR, endAt: t.now() + 2 * HOUR, kind: 'dry_hop', text: '' }).at).toBe(t.now() + HOUR);
    // Not after a finished brew, though.
    t.brews.end(brew.id);
    expect(() => t.brews.addEvent(brew.id, { at: t.now() + HOUR, kind: 'dry_hop', text: '' })).toThrow(/future/);
    expect(() => t.brews.addEvent(brew.id, { at, endAt: t.now() + 2 * 24 * HOUR, kind: 'dry_hop', text: '' })).toThrow(/during/);
    expect(t.brews.addEvent(brew.id, { at, endAt: t.now() + 12 * HOUR, kind: 'dry_hop', text: '' }).endAt).toBe(t.now() + 12 * HOUR);
  });

  it("can still be hidden once the brew's start has moved past it", () => {
    const t = setup();
    const brew = t.brews.start(t.id, { name: 'IPA' });
    t.advance(3 * 24 * HOUR);
    const ev = t.brews.addEvent(brew.id, { at: brew.startedAt, kind: 'addition', text: 'Yeast nutrient' });
    t.brews.update(brew.id, { startedAt: brew.startedAt + 2 * 24 * HOUR });
    expect(t.brews.updateEvent(brew.id, ev.id, { ...ev, hidden: true }).hidden).toBe(true);
    expect(() => t.brews.updateEvent(brew.id, ev.id, { ...ev, at: ev.at + MIN })).toThrow(/during/);
  });

  it('are a moment when an older version has moved the start past the end', () => {
    const t = setup();
    const brew = t.brews.start(t.id, { name: 'IPA' });
    t.advance(3 * 24 * HOUR);
    const hop = t.brews.addEvent(brew.id, { at: t.now() - 48 * HOUR, endAt: t.now() - 24 * HOUR, kind: 'dry_hop', text: '' });
    // What 0.8.0 runs to change an event: it doesn't know the end.
    t.store.db.prepare('UPDATE brew_events SET at = ? WHERE id = ?').run(t.now() - HOUR, hop.id);
    expect(t.brews.events(brew.id)[0]).toMatchObject({ at: t.now() - HOUR, endAt: null });
  });

  it('go with their brew, and with a removed pill', () => {
    const t = setup();
    const one = t.brews.start(t.id, { name: 'One' });
    t.brews.addEvent(one.id, { at: t.now(), kind: 'addition', text: 'Yeast nutrient' });
    t.brews.delete(one.id);
    expect(t.store.listBrewEvents(one.id)).toHaveLength(0);

    const two = t.brews.start(t.id, { name: 'Two' });
    const ev = t.brews.addEvent(two.id, { at: t.now(), kind: 'temp_change', text: 'Up to 20 °C' });
    t.pills.remove(t.id);
    expect(t.store.getBrewEvent(ev.id)).toBeNull();
  });

  it('remind of a planned time, but not of one that has already come when it is set', () => {
    const t = setup();
    const brew = t.brews.start(t.id, { name: 'IPA' });
    t.advance(2 * 24 * HOUR);
    const hop = t.brews.addEvent(brew.id, { at: t.now() + 24 * HOUR, endAt: t.now() + 72 * HOUR, kind: 'dry_hop', text: '', remind: true });
    expect(hop.remind).toBe(true);
    expect(t.store.getBrewEvent(hop.id)).toMatchObject({ remind: 1, reminded_at: null, reminded_end: null });
    // Logged afterwards, with the reminder on: nothing to remind of.
    const done = t.brews.addEvent(brew.id, { at: t.now() - HOUR, kind: 'cold_crash', text: '', remind: true });
    expect(t.store.getBrewEvent(done.id)).toMatchObject({ remind: 1, reminded_at: t.now() - HOUR });
    // Switched on for one that has already started: only the end is still to come.
    const note = t.brews.addEvent(brew.id, { at: t.now() - HOUR, endAt: t.now() + HOUR, kind: 'note', text: 'Rest' });
    t.brews.updateEvent(brew.id, note.id, { ...note, remind: true });
    expect(t.store.getBrewEvent(note.id)).toMatchObject({ remind: 1, reminded_at: t.now() - HOUR, reminded_end: null });
    // A change that leaves it out keeps it.
    expect(t.brews.updateEvent(brew.id, hop.id, { at: hop.at, kind: 'dry_hop', text: 'Citra' }).remind).toBe(true);
    expect(t.brews.updateEvent(brew.id, hop.id, { at: hop.at, kind: 'dry_hop', text: 'Citra', remind: false }).remind).toBe(false);
  });

  it("keep the alert that noted them, through changes, and people's own have none", () => {
    const t = setup();
    const brew = t.brews.start(t.id, { name: 'IPA' });
    const note = t.brews.addEvent(brew.id, { at: t.now(), kind: 'note', text: 'Started: down 3 points', hidden: true }, 'rule-1');
    expect(note).toMatchObject({ alertId: 'rule-1', hidden: true });
    expect(t.brews.updateEvent(brew.id, note.id, { ...note, hidden: false }).alertId).toBe('rule-1');
    expect(t.brews.addEvent(brew.id, { at: t.now(), kind: 'note', text: 'Mine' }).alertId).toBeNull();
  });
});

describe("the pill's starting gravity", () => {
  it('is kept beside a typed OG, from the first hours in the wort', () => {
    const t = setup();
    const brew = t.brews.start(t.id, { name: 'IPA', og: 1.055 });
    for (let i = 0; i < 20; i++) t.send(1.051);
    const live = t.brews.activeFor(t.id)!;
    expect(live.stats).toMatchObject({ og: 1.055, ogAuto: false, startGravity: 1.051 });
    t.brews.end(brew.id);
    expect(t.brews.get(brew.id)!.stats).toMatchObject({ og: 1.055, startGravity: 1.051 });
  });
});

describe('the final gravity', () => {
  /** An ale fermented out by hour 120, then chilled from there: the pill reads 3 points high in the cold. */
  function crashed(t: ReturnType<typeof setup>) {
    const start = t.now();
    const crashAt = start + 120 * HOUR;
    for (let ts = start + 15 * MIN; ts <= start + 150 * HOUR; ts += 15 * MIN) {
      const cold = ts > crashAt;
      add(t.store, t.id, ts, ale((ts - start) / HOUR) + (cold ? 0.003 : 0), { temp: cold ? 2 : 20 });
    }
    t.advance(150 * HOUR);
    return { brew: t.brews.start(t.id, { name: 'Ale' }, start), crashAt };
  }

  it('comes from just before the cold crash, which the curve fit stops at too', () => {
    const t = setup();
    const { brew, crashAt } = crashed(t);
    // Not noted: the cold readings count, and the gravity hasn't settled.
    expect(brew.stats).toMatchObject({ fg: null, fgFrom: null, coldCrash: null, stable: false });
    expect(brew.stats.gravity).toBeCloseTo(1.013, 4);

    t.brews.addEvent(brew.id, { at: crashAt, kind: 'cold_crash', text: 'Down to 2 °C' });
    const live = t.brews.activeFor(t.id)!.stats;
    expect(live).toMatchObject({ fgFrom: 'cold_crash', coldCrash: { at: crashAt }, stable: true, prediction: { stage: 'done' } });
    expect(live.fg).toBeCloseTo(1.01, 4);
    expect(live.gravity).toBeCloseTo(1.013, 4);
    expect(live.abv).toBeCloseTo((live.og! - 1.01) * 131.25, 1);
    expect(live.finalAbv).toBe(live.abv);
    t.send(1.0131, 10 * MIN, 2);
    expect(t.brews.activeFor(t.id)!.stats.fg).toBeCloseTo(1.01, 4);

    const ended = t.brews.end(brew.id);
    expect(ended.stats).toMatchObject({ fgFrom: 'cold_crash', coldCrash: { at: crashAt } });
    expect(ended.stats.finalAbv).toBeCloseTo(live.abv!, 2);
    // Moved or deleted on the finished brew, its final gravity follows.
    const ev = ended.events[0]!;
    t.brews.updateEvent(brew.id, ev.id, { ...ev, at: crashAt + 12 * HOUR });
    expect(t.brews.get(brew.id)!.stats.fg).toBeCloseTo(1.013, 4);
    t.brews.deleteEvent(brew.id, ev.id);
    const after = t.brews.get(brew.id)!.stats;
    expect(after).toMatchObject({ fgFrom: 'last_reading', coldCrash: null });
    expect(after.fg).toBe(after.gravity);
  });

  it('stops the fit at the cold crash when fitting in slices too', async () => {
    const t = setup();
    const { brew, crashAt } = crashed(t);
    const slow = new BrewService(t.store, t.pills, silent, t.now);
    slow.analyseInSlices = true;
    slow.load();
    await slow.whenAnalysed();
    expect(slow.activeFor(t.id)!.stats).toMatchObject({ stable: false, coldCrash: null });

    slow.addEvent(brew.id, { at: crashAt, kind: 'cold_crash', text: '' });
    await slow.whenAnalysed();
    const s = slow.activeFor(t.id)!.stats;
    expect(s).toMatchObject({ fgFrom: 'cold_crash', stable: true, prediction: { stage: 'done' } });
    t.brews.refresh(t.id);
    expect(s).toEqual(t.brews.activeFor(t.id)!.stats);
  });

  it('waits for a planned cold crash to start', () => {
    const t = setup();
    const brew = t.brews.start(t.id, { name: 'Lager', og: 1.048 });
    t.send(1.012);
    t.brews.addEvent(brew.id, { at: t.now() + HOUR, kind: 'cold_crash', text: '' });
    t.send(1.011, 30 * MIN);
    expect(t.brews.activeFor(t.id)!.stats).toMatchObject({ coldCrash: null, fg: null, finalAbv: null });
    t.send(1.014, 40 * MIN, 2);
    const s = t.brews.activeFor(t.id)!.stats;
    expect(s.fgFrom).toBe('cold_crash');
    expect(s.gravity).toBeCloseTo(1.014, 4);
    expect(s.fg).toBeCloseTo(1.011, 4);
  });

  it('is the one typed in, kept beside the JSON, until it is cleared', () => {
    const t = setup();
    const brew = t.brews.start(t.id, { name: 'Pale', og: 1.05 });
    t.send(1.02);
    const typed = t.brews.update(brew.id, { fg: 1.012 });
    expect(typed).toMatchObject({ fg: 1.012, stats: { fg: 1.012, fgFrom: 'typed' } });
    expect(typed.stats.abv).toBeCloseTo(4.99, 2);
    expect(typed.stats.finalAbv).toBe(typed.stats.abv);
    t.send(1.019);
    expect(t.brews.activeFor(t.id)!.stats.fg).toBe(1.012);

    expect(t.brews.end(brew.id).stats).toMatchObject({ fg: 1.012, fgFrom: 'typed' });
    expect(t.store.getBrewRow(brew.id)!.fg).toBe(1.012);
    expect(JSON.parse(t.store.getBrewRow(brew.id)!.json)).not.toHaveProperty('fg');
    // A change that leaves it out keeps it.
    expect(t.brews.update(brew.id, { name: 'Pale #2' }).stats.fg).toBe(1.012);
    const cleared = t.brews.update(brew.id, { fg: null });
    expect(cleared).toMatchObject({ fg: null, stats: { fgFrom: 'last_reading' } });
    expect(cleared.stats.fg).toBeCloseTo(1.019, 4);
    expect(cleared.stats.abv).toBeCloseTo(4.07, 2);
  });

  it("leaves a brew that finished before it as it was, until that brew's changed", () => {
    const t = setup();
    const { brew, crashAt } = crashed(t);
    t.brews.addEvent(brew.id, { at: crashAt, kind: 'cold_crash', text: '' });
    t.brews.end(brew.id);
    // As a version from before saved it: no cold crash in its stats.
    const row = t.store.getBrewRow(brew.id)!;
    const json = JSON.parse(row.json) as { stats: Record<string, unknown> };
    const { coldCrash: _c, fg: _f, fgFrom: _s, ...stats } = json.stats;
    const saved = JSON.stringify({ ...json, stats });
    t.store.saveBrew({ ...row, json: saved });

    const before = t.brews.get(brew.id)!.stats;
    expect(before).toMatchObject({ fgFrom: 'last_reading', coldCrash: null });
    expect(before.fg).toBeCloseTo(1.013, 4);
    expect(t.brews.list()[0]!.stats.fg).toBe(before.fg);
    expect(t.store.getBrewRow(brew.id)!.json).toBe(saved);

    const renamed = t.brews.update(brew.id, { name: 'Ale #2' });
    expect(renamed.stats).toMatchObject({ fgFrom: 'cold_crash', coldCrash: { at: crashAt } });
    expect(renamed.stats.fg).toBeCloseTo(1.01, 4);
  });
});

async function api() {
  const t = tempStore();
  const config = parseConfig({ dataDir: t.dir, webDir: `${t.dir}/no-web` }, t.dir, t.dir);
  const clock = new ClockGuard({ syncFile: null, maxWaitMs: 0 });
  const pills = new PillService(t.store, clock, silent);
  const brews = new BrewService(t.store, pills, silent);
  pills.brewOf = (id) => brews.activeFor(id);
  const webhooks = new WebhookService(
    t.store,
    { pills, brews, clockTrusted: () => true, version: 't', fetch: (async () => new Response('ok')) as typeof fetch },
    silent,
  );
  const push = { publicKey: 'k', send: async () => undefined } as unknown as PushService;
  const settings = new Settings(t.store);
  brews.abvFormula = () => settings.hub().abvFormula;
  const alerts = new AlertService(t.store, { pills, brews, units: () => settings.units() }, push, silent);
  const app = await buildServer({
    config,
    store: t.store,
    pills,
    brews,
    webhooks,
    alerts,
    push,
    maintenance: new Maintenance(t.store, silent, { backupDir: '', backupTime: '03:00', keep: 1, rawRetentionDays: 0 }),
    scanner: new UnavailableScanner('test'),
    clock,
    settings,
    mqtt: new MqttService({ pills, brews, settings, version: 't' }, silent),
    channels: new ChannelService(t.store, silent),
    updates: new UpdateService('t', settings, silent),
    system: new SystemService(config, t.store, silent),
    tokens: new TokenService(t.store),
    screens: testScreens(t.store, settings),
    ispindel: testIspindel(t.store, new TokenService(t.store), pills),
    logs: new LogBuffer(),
    version: 't',
    startedAt: Date.now(),
  });
  cleanups.push(() => {
    void app.close();
    t.cleanup();
  });
  return { app, pills, brews, store: t.store };
}

const owner = { 'tailscale-user-login': 'me@example.com' };

describe('brew API', () => {
  it("takes a brew's own ABV formula when it starts or changes", async () => {
    const { app, pills } = await api();
    const pill = pills.adopt(ADDR, { name: 'Red' });
    const payload = { pillId: pill.id, name: 'Barley wine', abvFormula: 'alternative' };
    const brew = (await app.inject({ method: 'POST', url: '/api/brews', headers: owner, payload })).json<Brew>();
    expect(brew.abvFormula).toBe('alternative');
    const patch = (body: object) => app.inject({ method: 'PATCH', url: `/api/brews/${brew.id}`, headers: owner, payload: body });
    expect((await patch({ name: 'Barley wine #2' })).json<Brew>().abvFormula).toBe('alternative');
    expect((await patch({ abvFormula: 'guess' })).statusCode).toBe(400);
    expect((await patch({ abvFormula: null })).json<Brew>().abvFormula).toBeNull();
  });

  it('manages events, owner only', async () => {
    const { app, pills } = await api();
    const pill = pills.adopt(ADDR, { name: 'Red' });
    const brew = (
      await app.inject({ method: 'POST', url: '/api/brews', headers: owner, payload: { pillId: pill.id, name: 'Saison' } })
    ).json<Brew>();
    const url = `/api/brews/${brew.id}/events`;
    const payload = { at: Date.now() - MIN, kind: 'dry_hop', text: 'Saaz' };
    expect((await app.inject({ method: 'POST', url, payload })).statusCode).toBe(403);
    const added = await app.inject({ method: 'POST', url, headers: owner, payload });
    expect(added.statusCode).toBe(200);
    const event = added.json<BrewEvent>();
    expect(event).toMatchObject({ brewId: brew.id, kind: 'dry_hop', text: 'Saaz' });
    expect((await app.inject({ method: 'POST', url, headers: owner, payload: { ...payload, kind: 'boil' } })).statusCode).toBe(400);

    const put = await app.inject({ method: 'PUT', url: `${url}/${event.id}`, headers: owner, payload: { ...payload, text: 'Saaz, 80 g' } });
    expect(put.json<BrewEvent>().text).toBe('Saaz, 80 g');
    expect((await app.inject({ url })).json<BrewEvent[]>().map((e) => e.text)).toEqual(['Saaz, 80 g']);
    expect((await app.inject({ url: `/api/brews/${brew.id}` })).json<Brew>().events).toHaveLength(1);

    expect((await app.inject({ method: 'DELETE', url: `${url}/${event.id}` })).statusCode).toBe(403);
    expect((await app.inject({ method: 'DELETE', url: `${url}/${event.id}`, headers: owner })).statusCode).toBe(204);
    expect((await app.inject({ method: 'DELETE', url: `${url}/${event.id}`, headers: owner })).statusCode).toBe(404);
    expect((await app.inject({ url: '/api/brews/nope/events' })).statusCode).toBe(404);
  });

  it('takes an end and hides events, and a change without them keeps both', async () => {
    const { app, pills } = await api();
    const pill = pills.adopt(ADDR, { name: 'Red' });
    const startedAt = Date.now() - 3 * 24 * HOUR;
    const brew = (
      await app.inject({ method: 'POST', url: '/api/brews', headers: owner, payload: { pillId: pill.id, name: 'Saison', startedAt } })
    ).json<Brew>();
    const url = `/api/brews/${brew.id}/events`;
    const at = startedAt + 24 * HOUR;
    const endAt = at + 24 * HOUR;
    const added = await app.inject({ method: 'POST', url, headers: owner, payload: { at, endAt, kind: 'dry_hop', text: 'Saaz' } });
    const event = added.json<BrewEvent>();
    expect(event).toMatchObject({ at, endAt, hidden: false });

    // The body from before events had an end or could be hidden.
    const old = { at, kind: 'dry_hop', text: 'Saaz, 80 g' };
    const put = await app.inject({ method: 'PUT', url: `${url}/${event.id}`, headers: owner, payload: old });
    expect(put.json<BrewEvent>()).toMatchObject({ text: 'Saaz, 80 g', endAt, hidden: false });
    const hide = await app.inject({ method: 'PUT', url: `${url}/${event.id}`, headers: owner, payload: { ...old, hidden: true } });
    expect(hide.json<BrewEvent>()).toMatchObject({ endAt, hidden: true });
    expect((await app.inject({ url: `/api/brews/${brew.id}` })).json<Brew>().events[0]).toMatchObject({ endAt, hidden: true });
    expect((await app.inject({ url })).json<BrewEvent[]>()[0]).toMatchObject({ endAt, hidden: true });

    const backwards = await app.inject({
      method: 'POST',
      url,
      headers: owner,
      payload: { at, endAt: at - MIN, kind: 'dry_hop', text: '' },
    });
    expect(backwards.statusCode).toBe(400);
    expect(backwards.json().error).toMatch(/end after it starts/);
    expect((await app.inject({ method: 'POST', url, headers: owner, payload: { ...old, hidden: 'yes' } })).statusCode).toBe(400);
  });

  it('takes a colour for an event, keeps it in a change without one, and goes back to the usual one', async () => {
    const { app, pills } = await api();
    const pill = pills.adopt(ADDR, { name: 'Red' });
    const brew = (
      await app.inject({ method: 'POST', url: '/api/brews', headers: owner, payload: { pillId: pill.id, name: 'Saison' } })
    ).json<Brew>();
    const url = `/api/brews/${brew.id}/events`;
    const body = { at: brew.startedAt, kind: 'temp_change', text: 'Diacetyl rest' };
    const plain = await app.inject({ method: 'POST', url, headers: owner, payload: body });
    expect(plain.json<BrewEvent>().color).toBeNull();
    const event = (await app.inject({ method: 'POST', url, headers: owner, payload: { ...body, color: '#fb7185' } })).json<BrewEvent>();
    expect(event.color).toBe('#fb7185');

    const change = async (payload: object) => {
      await app.inject({ method: 'PUT', url: `${url}/${event.id}`, headers: owner, payload });
      return (await app.inject({ url })).json<BrewEvent[]>().find((e) => e.id === event.id);
    };
    expect(await change({ ...body, text: 'Rest' })).toMatchObject({ text: 'Rest', color: '#fb7185' });
    expect(await change({ ...body, color: null })).toMatchObject({ color: null });
    expect((await app.inject({ method: 'POST', url, headers: owner, payload: { ...body, color: 'red' } })).statusCode).toBe(400);
  });

  it("manages a brew's own alerts, owner only, and deletes them with the brew", async () => {
    const { app, pills, store } = await api();
    const pill = pills.adopt(ADDR, {});
    const brew = (
      await app.inject({ method: 'POST', url: '/api/brews', headers: owner, payload: { pillId: pill.id, name: 'NEIPA' } })
    ).json<Brew>();
    const url = `/api/brews/${brew.id}/alerts`;
    const payload = { name: 'Dry hop', kind: 'attenuation_reached', threshold: 50, message: 'Add 100 g Citra', addToTimeline: true };
    expect((await app.inject({ method: 'POST', url, payload })).statusCode).toBe(403);
    const made = await app.inject({ method: 'POST', url, headers: owner, payload: { ...payload, channelIds: ['push', 'gone'] } });
    expect(made.statusCode).toBe(200);
    const alert = made.json<BrewAlert>();
    expect(alert).toMatchObject({ brewId: brew.id, kind: 'attenuation_reached', channelIds: ['push'], cooldownMin: 60, active: false });
    expect((await app.inject({ method: 'POST', url, headers: owner, payload: { ...payload, threshold: 120 } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/brews/nope/alerts', headers: owner, payload })).statusCode).toBe(404);
    const put = await app.inject({ method: 'PUT', url: `${url}/${alert.id}`, headers: owner, payload: { ...payload, threshold: 60 } });
    expect(put.json<BrewAlert>()).toMatchObject({ threshold: 60 });
    expect((await app.inject({ url })).json<BrewAlert[]>().map((a) => a.threshold)).toEqual([60]);
    // Not one of the hub's rules.
    expect((await app.inject({ url: '/api/alerts/rules' })).json()).toEqual([]);

    const second = (await app.inject({ method: 'POST', url, headers: owner, payload })).json<BrewAlert>();
    expect((await app.inject({ method: 'DELETE', url: `${url}/${second.id}`, headers: owner })).statusCode).toBe(204);
    expect((await app.inject({ method: 'DELETE', url: `${url}/${second.id}`, headers: owner })).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: `/api/brews/${brew.id}`, headers: owner })).statusCode).toBe(204);
    expect(store.listBrewAlertRows()).toEqual([]);
    expect((await app.inject({ url })).statusCode).toBe(404);
  });

  it('saves brew profiles and starts a brew with one, its events planned from the start', async () => {
    const { app, pills } = await api();
    const pill = pills.adopt(ADDR, {});
    const profile = {
      name: 'NEIPA',
      notes: 'Verdant',
      alerts: [{ name: 'Started', kind: 'fermentation_started', threshold: 3 }],
      events: [
        { offset: 3 * 24 * HOUR, endOffset: 6 * 24 * HOUR, kind: 'dry_hop', text: '100 g Citra' },
        { offset: 0, kind: 'note', text: 'Pitched', remind: false },
      ],
    };
    expect((await app.inject({ method: 'POST', url: '/api/brew-profiles', payload: profile })).statusCode).toBe(403);
    const bad = await app.inject({
      method: 'POST',
      url: '/api/brew-profiles',
      headers: owner,
      payload: { ...profile, events: [{ offset: 0, kind: 'note' }] },
    });
    expect(bad.statusCode).toBe(400);
    const made = (await app.inject({ method: 'POST', url: '/api/brew-profiles', headers: owner, payload: profile })).json<BrewProfile>();
    expect(made).toMatchObject({ name: 'NEIPA', alerts: [expect.objectContaining({ enabled: true, channelIds: 'all' })] });
    expect(made.events[0]).toMatchObject({ endOffset: 6 * 24 * HOUR, remind: true });
    const renamed = await app.inject({
      method: 'PUT',
      url: `/api/brew-profiles/${made.id}`,
      headers: owner,
      payload: { ...profile, name: 'Hazy' },
    });
    expect(renamed.json<BrewProfile>().name).toBe('Hazy');
    expect((await app.inject({ url: '/api/brew-profiles' })).json<BrewProfile[]>().map((p) => p.name)).toEqual(['Hazy']);

    // An unknown profile starts nothing.
    const start = { pillId: pill.id, name: 'Hazy #5' };
    const unknown = await app.inject({ method: 'POST', url: '/api/brews', headers: owner, payload: { ...start, profileId: 'nope' } });
    expect(unknown.statusCode).toBe(404);
    expect((await app.inject({ url: '/api/brews' })).json()).toEqual([]);

    const brew = (
      await app.inject({ method: 'POST', url: '/api/brews', headers: owner, payload: { ...start, profileId: made.id } })
    ).json<Brew>();
    expect(brew.events.map((e) => [e.kind, e.at - brew.startedAt, e.endAt === null ? null : e.endAt - brew.startedAt, e.remind])).toEqual([
      ['note', 0, null, false],
      ['dry_hop', 3 * 24 * HOUR, 6 * 24 * HOUR, true],
    ]);
    expect((await app.inject({ url: `/api/brews/${brew.id}/alerts` })).json<BrewAlert[]>().map((a) => a.kind)).toEqual([
      'fermentation_started',
    ]);

    // And used again on a running brew.
    const again = await app.inject({
      method: 'POST',
      url: `/api/brews/${brew.id}/profile`,
      headers: owner,
      payload: { profileId: made.id },
    });
    expect(again.json<Brew>().events).toHaveLength(4);
    expect((await app.inject({ url: `/api/brews/${brew.id}/alerts` })).json()).toHaveLength(2);

    expect((await app.inject({ method: 'DELETE', url: `/api/brew-profiles/${made.id}`, headers: owner })).statusCode).toBe(204);
    expect((await app.inject({ url: `/api/brew-profiles/${made.id}` })).statusCode).toBe(404);
  });

  it('compares brews by time since they started', async () => {
    const { app, pills, store } = await api();
    const red = pills.adopt(ADDR, { name: 'Red' });
    const blue = pills.adopt('08:B6:1F:00:00:6A', { name: 'Blue' });
    const now = Date.now();
    const startA = now - 5 * 24 * HOUR;
    const startB = now - 2 * 24 * HOUR;
    for (let ts = startA; ts <= now; ts += 5 * MIN) add(store, red.id, ts, ale((ts - startA) / HOUR), { temp: 19 });
    for (let ts = startB; ts <= now; ts += 5 * MIN) add(store, blue.id, ts, ale((ts - startB) / HOUR) + 0.005, { temp: 21 });
    add(store, red.id, startA + 30 * HOUR + 1000, 0.3, { flags: 1 });
    const start = async (pillId: string, name: string, startedAt: number) =>
      (await app.inject({ method: 'POST', url: '/api/brews', headers: owner, payload: { pillId, name, startedAt } })).json<Brew>();
    const a = await start(red.id, 'Bitter', startA);
    const b = await start(blue.id, 'Stout', startB);

    const res = await app.inject({ url: `/api/brews/compare?ids=${a.id},${b.id}` });
    expect(res.statusCode).toBe(200);
    const curves = res.json<BrewCurve[]>();
    expect(curves.map((c) => c.name)).toEqual(['Bitter', 'Stout']);
    for (const c of curves) {
      expect(c.hours.length).toBeGreaterThan(50);
      expect(c.hours.length).toBeLessThanOrEqual(400);
      expect(c.gravity).toHaveLength(c.hours.length);
      expect(c.temperature).toHaveLength(c.hours.length);
      expect(c.hours[0]).toBeLessThan(1);
      expect(Math.min(...c.gravity.filter((g): g is number => g !== null))).toBeGreaterThan(1);
    }
    expect(curves[0]!.hours.at(-1)).toBeCloseTo(120, 0);
    expect(curves[1]!.hours.at(-1)).toBeCloseTo(48, 0);
    expect(curves[1]!.temperature.find((v) => v !== null)).toBeCloseTo(21, 1);

    expect((await app.inject({ url: `/api/brews/compare?ids=${a.id},nope` })).statusCode).toBe(404);
    expect((await app.inject({ url: `/api/brews/compare?ids=${'x,'.repeat(9)}` })).statusCode).toBe(400);
    expect((await app.inject({ url: '/api/brews/compare' })).statusCode).toBe(400);
  });
});

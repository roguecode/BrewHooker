import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import {
  ABV_FORMULAS,
  abv,
  attenuation,
  gravityStable,
  measuresGravity,
  plausibleGravity,
  predictFermentationSteps,
  SMOOTHING_MS,
  type AbvFormula,
  type Brew,
  type BrewCurve,
  type BrewEvent,
  type BrewEventInput,
  type BrewEventKind,
  type BrewInput,
  type BrewStats,
  type DeviceKind,
  type FermentationSteps,
  type FinalGravitySource,
  type GravityPoint,
  type History,
  type Offsets,
  type PillModel,
  type Reading,
} from '@rapthooker/shared';
import { FLAG_IMPLAUSIBLE, ROLLUP_MS, type BrewEventRow, type BrewRow, type PrunedRollup, type RawReading, type Store } from './db.js';
import type { Logger } from './log.js';
import { modelGravity } from './pills.js';

interface BrewJson extends BrewInput {
  /** Final stats, saved when the brew ends (older saves lack the newer fields). */
  stats?: Omit<BrewStats, 'stable' | 'finalAbv' | 'prediction' | 'fg' | 'fgFrom'> & Partial<BrewStats>;
}

export class BrewError extends Error {
  constructor(
    message: string,
    readonly statusCode = 400,
  ) {
    super(message);
  }
}

export interface PillLookup {
  has(id: string): boolean;
  kind(id: string): DeviceKind | null;
  offsets(id: string): Offsets;
  model(id: string): PillModel;
}

/** What a brew's curve fit needs to know about it. */
interface Subject {
  id: string;
  pillId: string;
  startedAt: number;
  targetFg: number | null;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** The first hour after the pill goes in is left out of the OG: it reads off while it settles and bubbles cling to it. */
const OG_SETTLE_MS = HOUR;
/** The OG is the median of the readings from then until this long after the pill goes in… */
const OG_WINDOW_MS = 3 * HOUR;
/** …or, before there are any, of the first few. */
const OG_SAMPLES = 6;
/** How often a running brew's curve is refitted (it's a Pi). */
const ANALYSE_EVERY_MS = 10 * MINUTE;
/** How far ahead a running brew's events can be planned. */
const PLAN_AHEAD_MS = 365 * DAY;
/** Readings per brew for the fit, and for comparing brews. */
const FIT_POINTS = 1500;
const COMPARE_POINTS = 400;
/** How long a fit done in slices runs before whatever else is waiting gets a turn. */
const SLICE_MS = 20;

type Analysis = Pick<BrewStats, 'stable' | 'prediction'>;

/** What's set for a brew itself that its final gravity and ABV come from. */
type Own = Pick<Brew, 'fg' | 'abvFormula'>;

/** Runs every step at once. */
function complete<T>(steps: FermentationSteps<T>): T {
  for (;;) {
    const r = steps.next();
    if (r.done) return r.value;
  }
}

/** Runs the steps a slice at a time, with a turn for anything else waiting after each. */
async function inSlices<T>(steps: FermentationSteps<T>): Promise<T> {
  for (;;) {
    const until = performance.now() + SLICE_MS;
    for (;;) {
      const r = steps.next();
      if (r.done) return r.value;
      if (performance.now() >= until) break;
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

const median = (xs: number[]): number | null => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
};

const round = (v: number, decimals: number) => Math.round(v * 10 ** decimals) / 10 ** decimals;

const cleanInput = (input: Partial<BrewInput>, base: BrewInput): BrewInput => ({
  name: (input.name ?? base.name).trim() || base.name || 'Brew',
  style: (input.style ?? base.style).trim(),
  notes: input.notes ?? base.notes,
  og: input.og === undefined ? base.og : input.og,
  targetFg: input.targetFg === undefined ? base.targetFg : input.targetFg,
});

const own = (row: BrewRow): Own => ({
  fg: row.fg ?? null,
  // One a newer version added isn't known here: the hub's will do (the column keeps it).
  abvFormula: ABV_FORMULAS.find((f) => f.id === row.abv_formula)?.id ?? null,
});

const toEvent = (row: BrewEventRow): BrewEvent => ({
  id: row.id,
  brewId: row.brew_id,
  at: row.at,
  // An older version (put back after an update) may have moved the start past the end: it's a moment then.
  endAt: row.end_at !== null && row.end_at > row.at ? row.end_at : null,
  kind: row.kind as BrewEventKind,
  text: row.text,
  hidden: row.hidden !== 0,
  remind: row.remind !== 0,
  alertId: row.alert_id ?? null,
  color: row.color ?? null,
});

/**
 * Brews: a named stretch of a pill's recording. Starting and ending one never interrupts the recording itself.
 * Emits 'brew' (Brew) whenever a brew changes and 'removed' (Brew) when one is deleted.
 */
export class BrewService extends EventEmitter {
  /** Stats for running brews, kept up to date as readings arrive. */
  private readonly live = new Map<string, Brew>();
  /** When each running brew's curve was last fitted. */
  private readonly analysedAt = new Map<string, number>();
  /** The hub's ABV formula (set from the hub settings), for brews without their own. */
  abvFormula: () => AbvFormula = () => 'standard';
  /**
   * Fits running brews' curves a slice at a time, just after they're due (a slow machine, which keeps answering
   * meanwhile): a running brew's stats come at once and its prediction a little later. A finished brew's, which are
   * saved, are still worked out at once.
   */
  analyseInSlices = false;
  /** Running brews waiting for their curve to be fitted in slices, and the fitting going on. */
  private readonly waiting = new Set<string>();
  private fitting: Promise<void> | null = null;

  constructor(
    private readonly store: Store,
    private readonly pills: PillLookup,
    private readonly log: Logger,
    private readonly now: () => number = Date.now,
  ) {
    super();
  }

  load(): void {
    for (const row of this.store.activeBrewRows()) this.live.set(row.id, this.fromRow(row, true));
  }

  list(pillId?: string): Brew[] {
    return this.store.listBrewRows(pillId).map((row) => this.live.get(row.id) ?? this.fromRow(row, false));
  }

  get(id: string): Brew | null {
    const live = this.live.get(id);
    if (live) return live;
    const row = this.store.getBrewRow(id);
    return row ? this.fromRow(row, false) : null;
  }

  activeFor(pillId: string): Brew | null {
    for (const b of this.live.values()) if (b.pillId === pillId) return b;
    return null;
  }

  /** The brews running now. */
  running(): Brew[] {
    return [...this.live.values()];
  }

  start(pillId: string, input: Partial<BrewInput> & { abvFormula?: AbvFormula | null }, startedAt?: number): Brew {
    const kind = this.pills.kind(pillId);
    if (!kind) throw new BrewError('Unknown pill', 404);
    if (!measuresGravity(kind)) {
      const what =
        kind === 'thermometer'
          ? 'a thermometer'
          : kind === 'temp-controller'
            ? 'a RAPT Temperature Controller'
            : kind === 'ferm-chamber'
              ? 'a RAPT Fermentation Chamber'
              : kind === 'pressure-controller'
                ? 'a RAPT Pressure Controller'
                : kind === 'laser-level'
                  ? 'a RAPT Laser Level'
                  : 'this device';
      throw new BrewError(`A brew needs a pill's gravity: ${what} can't record one`);
    }
    if (this.activeFor(pillId)) throw new BrewError('This pill already has a brew running: end it first', 409);
    const now = this.now();
    const start = Math.min(startedAt ?? now, now);
    const json = cleanInput(input, { name: 'Brew', style: '', notes: '', og: null, targetFg: null });
    const row: BrewRow = {
      id: randomUUID(),
      pill_id: pillId,
      started_at: start,
      ended_at: null,
      json: JSON.stringify(json),
      created_at: now,
      fg: null,
      abv_formula: input.abvFormula ?? null,
    };
    this.store.saveBrew(row);
    const brew = this.fromRow(row, true);
    this.live.set(brew.id, brew);
    this.log.info({ brew: brew.id, pill: pillId }, 'brew started');
    this.emit('brew', brew);
    return brew;
  }

  update(id: string, patch: Partial<BrewInput> & Partial<Own> & { startedAt?: number; endedAt?: number | null }): Brew {
    const row = this.store.getBrewRow(id);
    if (!row) throw new BrewError('Unknown brew', 404);
    const json = JSON.parse(row.json) as BrewJson;
    const next = cleanInput(patch, json);
    const startedAt = patch.startedAt ?? row.started_at;
    let endedAt = patch.endedAt === undefined ? row.ended_at : patch.endedAt;
    if (endedAt !== null && endedAt < startedAt) throw new BrewError('A brew has to end after it starts');
    if (startedAt > this.now()) throw new BrewError("A brew can't start in the future");
    if (endedAt === null && row.ended_at !== null) {
      const other = this.activeFor(row.pill_id);
      if (other) throw new BrewError(`"${other.name}" is running on this pill: end it before resuming this one`, 409);
    }
    if (endedAt !== null) endedAt = Math.min(endedAt, this.now());
    const updated: BrewRow = {
      ...row,
      started_at: startedAt,
      ended_at: endedAt,
      fg: patch.fg === undefined ? (row.fg ?? null) : patch.fg,
      abv_formula: patch.abvFormula === undefined ? (row.abv_formula ?? null) : patch.abvFormula,
      json: JSON.stringify({ ...next }),
    };
    if (endedAt !== null) {
      // A finished brew keeps its saved stats (its raw readings may have been pruned since) unless what they depend on changed.
      const timesChanged = startedAt !== row.started_at || endedAt !== row.ended_at;
      let stats: BrewStats | undefined = json.stats ? this.upgrade(json.stats) : undefined;
      if (!stats || timesChanged || (next.og === null && json.og !== null)) {
        stats = this.computeStats(updated, next);
      } else {
        if (next.og !== json.og && next.og !== null) stats = { ...stats, og: next.og, ogAuto: false };
        // Saved before the final gravity came from before the cold crash.
        if (json.stats?.coldCrash === undefined) {
          stats = { ...stats, coldCrash: this.coldCrash(row.pill_id, startedAt, endedAt, this.store.listBrewEvents(id)) };
        }
      }
      updated.json = JSON.stringify({ ...next, stats: this.withDerived(stats, true, own(updated)) } satisfies BrewJson);
    }
    this.store.saveBrew(updated);
    const brew = this.fromRow(updated, endedAt === null);
    if (endedAt === null) this.live.set(id, brew);
    else {
      this.live.delete(id);
      this.analysedAt.delete(id);
    }
    this.emit('brew', brew);
    return brew;
  }

  end(id: string, endedAt?: number): Brew {
    const row = this.store.getBrewRow(id);
    if (!row) throw new BrewError('Unknown brew', 404);
    if (row.ended_at !== null) throw new BrewError('That brew has already ended', 409);
    const brew = this.update(id, { endedAt: endedAt ?? this.now() });
    this.log.info({ brew: id }, 'brew ended');
    return brew;
  }

  delete(id: string): Brew {
    const brew = this.get(id);
    if (!brew) throw new BrewError('Unknown brew', 404);
    this.store.deleteBrew(id);
    this.live.delete(id);
    this.analysedAt.delete(id);
    this.emit('removed', brew);
    return brew;
  }

  /** A removed pill takes its brews with it. */
  forgetPill(pillId: string): void {
    for (const [id, b] of this.live) {
      if (b.pillId !== pillId) continue;
      this.live.delete(id);
      this.analysedAt.delete(id);
    }
  }

  /** Keeps a running brew's stats current without re-reading its whole history. */
  onReading(pillId: string, reading: Reading): void {
    const brew = this.activeFor(pillId);
    if (!brew || reading.ts < brew.startedAt || !reading.plausible || reading.gravity === null) return;
    const s = brew.stats;
    const n = s.readings + 1;
    const firstAt = s.firstReadingAt ?? reading.ts;
    let og = s.og;
    let startGravity = s.startGravity ?? null;
    // The pill's starting gravity (and the automatic OG with it) settles over the first few hours.
    if (reading.ts <= firstAt + OG_WINDOW_MS) {
      startGravity = this.autoOg(pillId, firstAt, reading.ts) ?? startGravity;
      if (s.ogAuto) og = startGravity ?? og;
    }
    const now = this.now();
    // A cold crash planned for now has started.
    const coldCrash = this.coldCrash(pillId, brew.startedAt, now, brew.events, s.coldCrash);
    let stats: BrewStats = {
      ...s,
      og,
      startGravity,
      coldCrash,
      gravity: reading.gravity,
      tempMin: s.tempMin === null ? reading.temperature : Math.min(s.tempMin, reading.temperature),
      tempMax: s.tempMax === null ? reading.temperature : Math.max(s.tempMax, reading.temperature),
      tempAvg: s.tempAvg === null ? reading.temperature : (s.tempAvg * s.readings + reading.temperature) / n,
      readings: n,
      firstReadingAt: firstAt,
      lastReadingAt: reading.ts,
    };
    if (now - (this.analysedAt.get(brew.id) ?? 0) >= ANALYSE_EVERY_MS) {
      this.analysedAt.set(brew.id, now);
      if (this.analyseInSlices) this.analyseLater(brew.id);
      else stats = { ...stats, ...this.analyse(brew, og, now, coldCrash?.at) };
    }
    const updated = { ...brew, stats: this.withDerived(stats, false, brew) };
    this.live.set(brew.id, updated);
    this.emit('brew', updated);
  }

  /** Recomputes a pill's running brew (e.g. its calibration changed). */
  refresh(pillId: string): void {
    const brew = this.activeFor(pillId);
    if (!brew) return;
    const row = this.store.getBrewRow(brew.id);
    if (!row) return;
    const fresh = this.fromRow(row, true);
    this.live.set(brew.id, fresh);
    this.emit('brew', fresh);
  }

  /** Works out the running brews' ABV again, e.g. after the hub's ABV formula changed. */
  refreshAbv(): void {
    for (const [id, brew] of this.live) {
      const stats = this.withDerived(brew.stats, false, brew);
      if (stats.abv === brew.stats.abv && stats.finalAbv === brew.stats.finalAbv) continue;
      const updated = { ...brew, stats };
      this.live.set(id, updated);
      this.emit('brew', updated);
    }
  }

  // Events

  events(brewId: string): BrewEvent[] {
    return this.store.listBrewEvents(brewId).map(toEvent);
  }

  /** Adds an event; `alertId` for a note an alert makes (see AlertService). */
  addEvent(brewId: string, input: BrewEventInput, alertId?: string): BrewEvent {
    const row = this.store.getBrewRow(brewId);
    if (!row) throw new BrewError('Unknown brew', 404);
    const event: BrewEventRow = { id: randomUUID(), brew_id: brewId, ...this.checkEvent(row, input), alert_id: alertId ?? null };
    this.store.saveBrewEvent(event);
    this.eventsChanged(brewId);
    return toEvent(event);
  }

  updateEvent(brewId: string, eventId: string, input: BrewEventInput): BrewEvent {
    const row = this.store.getBrewRow(brewId);
    const existing = this.store.getBrewEvent(eventId);
    if (!row || !existing || existing.brew_id !== brewId) throw new BrewError('Unknown event', 404);
    const event: BrewEventRow = { ...existing, ...this.checkEvent(row, input, existing) };
    this.store.saveBrewEvent(event);
    this.eventsChanged(brewId);
    return toEvent(event);
  }

  /** Deletes an event: what it was, and the pill of its brew. */
  deleteEvent(brewId: string, eventId: string): { event: BrewEvent; pillId: string } {
    const existing = this.store.getBrewEvent(eventId);
    const row = this.store.getBrewRow(brewId);
    if (!existing || !row || existing.brew_id !== brewId) throw new BrewError('Unknown event', 404);
    this.store.deleteBrewEvent(eventId);
    this.eventsChanged(brewId);
    return { event: toEvent(existing), pillId: row.pill_id };
  }

  private checkEvent(row: BrewRow, input: BrewEventInput, existing?: BrewEventRow): Omit<BrewEventRow, 'id' | 'brew_id' | 'alert_id'> {
    const text = input.text.trim();
    if (input.kind === 'note' && !text) throw new BrewError('Write something for the note');
    // Left out (by a script from before they existed, say), they stay as they were.
    const endAt = input.endAt === undefined ? (existing?.end_at ?? null) : input.endAt;
    const hidden = input.hidden === undefined ? (existing?.hidden ?? 0) : input.hidden ? 1 : 0;
    const remind = input.remind === undefined ? (existing?.remind ?? 0) : input.remind ? 1 : 0;
    const color = input.color === undefined ? (existing?.color ?? null) : input.color;
    // Times that haven't changed aren't checked again: the brew's own may have moved since, and showing or hiding an
    // event still has to work.
    if (!existing || input.at !== existing.at || endAt !== existing.end_at) {
      this.checkEventTime(row, input.at);
      if (endAt !== null) {
        if (endAt <= input.at) throw new BrewError('An event has to end after it starts');
        // An end can be planned (a dry hop until Monday), but not for after a finished brew.
        if (row.ended_at !== null && endAt > row.ended_at + DAY) throw new BrewError('Pick a time during the brew');
      }
    }
    // A time that has already come when it's set (or when the reminder is switched on) is being noted, not planned:
    // nothing to remind of. Otherwise what was reminded of stays, so a reminder is due again for a time it's moved to.
    const now = this.now();
    const remindOn = remind === 1 && existing?.remind !== 1;
    const reminded_at = (!existing || input.at !== existing.at || remindOn) && input.at <= now ? input.at : (existing?.reminded_at ?? null);
    const reminded_end =
      endAt !== null && (!existing || endAt !== existing.end_at || remindOn) && endAt <= now ? endAt : (existing?.reminded_end ?? null);
    return { at: input.at, end_at: endAt, kind: input.kind, text, hidden, remind, reminded_at, reminded_end, color };
  }

  private checkEventTime(row: BrewRow, at: number): void {
    // A running brew's events can be planned (a dry hop on day 3); a finished brew's are history.
    if (row.ended_at !== null && at > this.now() + 5 * MINUTE) throw new BrewError("An event can't be in the future");
    if (at < row.started_at - DAY || at > (row.ended_at ?? this.now() + PLAN_AHEAD_MS) + DAY) {
      throw new BrewError('Pick a time during the brew');
    }
  }

  private eventsChanged(brewId: string): void {
    const live = this.live.get(brewId);
    if (live) {
      const events = this.events(brewId);
      let stats = live.stats;
      const now = this.now();
      const coldCrash = this.coldCrash(live.pillId, live.startedAt, now, events, stats.coldCrash);
      if (coldCrash !== stats.coldCrash) {
        this.analysedAt.set(brewId, now);
        stats = { ...stats, coldCrash };
        if (this.analyseInSlices) this.analyseLater(brewId);
        else stats = { ...stats, ...this.analyse(live, stats.og, now, coldCrash?.at) };
        stats = this.withDerived(stats, false, live);
      }
      const updated = { ...live, events, stats };
      this.live.set(brewId, updated);
      this.emit('brew', updated);
      return;
    }
    const row = this.store.getBrewRow(brewId);
    if (row?.ended_at != null) this.saveColdCrash(row);
    const brew = this.get(brewId);
    if (brew) this.emit('brew', brew);
  }

  /** Saves a finished brew's cold crash with its stats, when its events have changed it (or it hasn't been worked out). */
  private saveColdCrash(row: BrewRow): void {
    const json = JSON.parse(row.json) as BrewJson;
    if (!json.stats || row.ended_at === null) return;
    const known = json.stats.coldCrash;
    const coldCrash = this.coldCrash(row.pill_id, row.started_at, row.ended_at, this.store.listBrewEvents(row.id), known);
    if (known !== undefined && coldCrash === known) return;
    const stats = this.withDerived({ ...this.upgrade(json.stats), coldCrash }, true, own(row));
    this.store.saveBrew({ ...row, json: JSON.stringify({ ...json, stats } satisfies BrewJson) });
  }

  // Comparing brews

  /** Each brew's gravity and temperature by hours since it started (at most COMPARE_POINTS points each). */
  curves(ids: string[]): BrewCurve[] {
    return [...new Set(ids)].map((id) => {
      const brew = this.get(id);
      if (!brew) throw new BrewError('Unknown brew', 404);
      const h = this.series(brew.pillId, brew.startedAt, brew.endedAt ?? this.now(), COMPARE_POINTS);
      const curve: BrewCurve = {
        brewId: brew.id,
        name: brew.name,
        pillId: brew.pillId,
        startedAt: brew.startedAt,
        hours: [],
        gravity: [],
        temperature: [],
      };
      h.ts.forEach((t, i) => {
        if (h.implausible[i] === true || t < brew.startedAt - 15 * MINUTE) return;
        const g = h.gravity[i] ?? null;
        const temp = h.temperature[i] ?? null;
        curve.hours.push(round(Math.max(0, (t - brew.startedAt) / HOUR), 3));
        curve.gravity.push(g === null ? null : round(g, 5));
        curve.temperature.push(temp === null ? null : round(temp, 2));
      });
      const step = Math.ceil(curve.hours.length / COMPARE_POINTS);
      if (step > 1) {
        const keep = (_: unknown, i: number) => i % step === 0 || i === curve.hours.length - 1;
        curve.hours = curve.hours.filter(keep);
        curve.gravity = curve.gravity.filter(keep);
        curve.temperature = curve.temperature.filter(keep);
      }
      return curve;
    });
  }

  // Stats

  private derived(og: number | null, gravity: number | null, formula: AbvFormula | null): Pick<BrewStats, 'abv' | 'attenuation'> {
    if (og === null || gravity === null) return { abv: null, attenuation: null };
    return { abv: round(abv(og, gravity, formula ?? this.abvFormula()), 2), attenuation: round(attenuation(og, gravity), 1) };
  }

  /**
   * The final gravity: typed in, or the pill's just before the cold crash, or its latest once the brew has ended or the
   * gravity has settled. The ABV and attenuation come from it, or from the latest gravity until there is one.
   */
  private withDerived(s: BrewStats, ended: boolean, brew: Own): BrewStats {
    const crash = s.coldCrash?.gravity ?? null;
    let fg: number | null = null;
    let fgFrom: FinalGravitySource | null = null;
    if (brew.fg !== null) [fg, fgFrom] = [brew.fg, 'typed'];
    else if (crash !== null) [fg, fgFrom] = [crash, 'cold_crash'];
    else if ((ended || s.stable) && s.gravity !== null) [fg, fgFrom] = [s.gravity, 'last_reading'];
    const d = this.derived(s.og, fg ?? s.gravity, brew.abvFormula);
    return { ...s, ...d, fg, fgFrom, finalAbv: fg === null ? null : d.abv };
  }

  private upgrade(saved: NonNullable<BrewJson['stats']>): BrewStats {
    return {
      stable: false,
      finalAbv: null,
      prediction: null,
      startGravity: null,
      fg: null,
      fgFrom: null,
      ...saved,
      coldCrash: saved.coldCrash ?? null,
    };
  }

  /**
   * The brew's first cold crash that has started by `end`, and the pill's gravity just before it (averaged over the
   * smoothing window, as the pill showed it then). `known` is kept if it's the same one: its readings may be gone since.
   */
  private coldCrash(
    pillId: string,
    startedAt: number,
    end: number,
    events: readonly { kind: string; at: number }[],
    known?: BrewStats['coldCrash'],
  ): { at: number; gravity: number | null } | null {
    let at: number | null = null;
    for (const e of events) if (e.kind === 'cold_crash' && e.at > startedAt && e.at <= end && (at === null || e.at < at)) at = e.at;
    if (at === null) return null;
    if (known?.at === at) return known;
    return { at, gravity: this.gravityAt(pillId, startedAt, at, this.store.prunedRollups(pillId, startedAt, at)) };
  }

  /** The gravity a pill's model gives a stored reading, or null if it isn't a usable one. */
  private usable(r: RawReading, offsets: Offsets, model: PillModel): number | null {
    if (r.flags & FLAG_IMPLAUSIBLE) return null;
    const g = modelGravity(r, offsets, model);
    return g !== null && plausibleGravity(g) ? g : null;
  }

  /** The gravity a pill's model gives a 15-minute average, or null if it isn't a usable one. */
  private usableAverage(b: PrunedRollup, offsets: Offsets, model: PillModel): number | null {
    const g = modelGravity(b, offsets, model);
    return g !== null && plausibleGravity(g) ? g : null;
  }

  /**
   * The OG from the readings: the median from the end of the settling hour to three hours after the pill went in
   * (`firstAt`, its first plausible reading of the brew), or of the first few readings until then. `pruned` stands in
   * for raw readings that have been deleted since (see Store.prunedRollups).
   */
  private autoOg(pillId: string, firstAt: number, end: number, pruned: PrunedRollup[] = []): number | null {
    const offsets = this.pills.offsets(pillId);
    const model = this.pills.model(pillId);
    const early: number[] = [];
    const settled: number[] = [];
    for (const b of pruned) {
      const t = b.bucket + ROLLUP_MS / 2;
      if (t > Math.min(end, firstAt + OG_WINDOW_MS)) break;
      const g = this.usableAverage(b, offsets, model);
      if (g === null) continue;
      if (t >= firstAt + OG_SETTLE_MS) settled.push(g);
      else if (early.length < OG_SAMPLES) early.push(g);
    }
    for (const r of this.store.iterateReadings(pillId, firstAt, Math.min(end, firstAt + OG_WINDOW_MS))) {
      const g = this.usable(r, offsets, model);
      if (g === null) continue;
      if (r.ts >= firstAt + OG_SETTLE_MS) settled.push(g);
      else if (early.length < OG_SAMPLES) early.push(g);
    }
    const og = median(settled.length > 0 ? settled : early);
    return og === null ? null : round(og, 4);
  }

  /** The latest gravity before `end`, averaged over the smoothing window when the pill's model smooths it. */
  private gravityAt(pillId: string, start: number, end: number, pruned: PrunedRollup[] = []): number | null {
    const last = this.store.lastPlausibleBefore(pillId, end);
    const offsets = this.pills.offsets(pillId);
    const model = this.pills.model(pillId);
    if (!last || last.ts < start) {
      // The raw readings are gone: the last 15-minute average will do.
      for (let i = pruned.length - 1; i >= 0; i--) {
        const g = this.usableAverage(pruned[i]!, offsets, model);
        if (g !== null) return round(g, 6);
      }
      return null;
    }
    const smoothMs = SMOOTHING_MS[model.smoothing];
    let sum = 0;
    let n = 0;
    if (smoothMs > 0) {
      for (const r of this.store.iterateReadings(pillId, Math.max(start, last.ts - smoothMs), last.ts)) {
        const g = this.usable(r, offsets, model);
        if (g === null) continue;
        sum += g;
        n++;
      }
    }
    const g = n > 0 ? sum / n : modelGravity(last, offsets, model);
    return g === null ? null : round(g, 6);
  }

  /** A pill's history over a brew, from the 15-minute averages where the raw readings have been pruned. */
  private series(pillId: string, from: number, to: number, maxPoints: number): History {
    const first = this.store.firstReadingTs(pillId);
    const model = this.pills.model(pillId);
    return this.store.history(pillId, from, to, {
      maxPoints,
      gapMs: 3 * HOUR,
      offsets: this.pills.offsets(pillId),
      model: { ...model, smoothing: 'off', velocitySource: 'pill' },
      rawFrom: first !== null && first > from ? first : undefined,
    });
  }

  /**
   * Whether the gravity has settled, and the fitted fermentation curve's prediction, from the readings up to the cold
   * crash (`crashAt`) if there is one: chilling throws the pill's readings. Never throws.
   */
  private analyse(b: Subject, og: number | null, end: number, crashAt?: number | null): Analysis {
    return complete(this.analysis(b, og, end, crashAt));
  }

  private *analysis(b: Subject, og: number | null, end: number, crashAt?: number | null): FermentationSteps<Analysis> {
    try {
      const h = this.series(b.pillId, b.startedAt, crashAt == null ? end : Math.min(end, crashAt), FIT_POINTS);
      const points: GravityPoint[] = [];
      h.ts.forEach((t, i) => {
        const g = h.gravity[i];
        if (g != null && h.implausible[i] === false && t >= b.startedAt && plausibleGravity(g)) points.push({ t, g });
      });
      // In slices, reading the history, the stability check and the fit each have a turn of their own.
      yield;
      const stable = gravityStable(points, { og });
      yield;
      const prediction = yield* predictFermentationSteps(points, { stable, og, targetFg: b.targetFg, now: end });
      return { stable, prediction };
    } catch (err) {
      this.log.error({ err: (err as Error).stack ?? String(err), brew: b.id }, "couldn't fit the fermentation curve");
      return { stable: false, prediction: null };
    }
  }

  /** A running brew's curve, fitted in slices soon (analyseInSlices). */
  private analyseLater(id: string): void {
    this.waiting.add(id);
    this.fitting ??= this.fitWaiting();
  }

  /** Resolves once the running brews waiting for their curve have it (at once when none are). */
  whenAnalysed(): Promise<void> {
    return this.fitting ?? Promise.resolve();
  }

  private async fitWaiting(): Promise<void> {
    try {
      for (;;) {
        // Asked for while a brew is being set up: it's in place by then.
        await new Promise((resolve) => setTimeout(resolve, 0));
        const id = this.waiting.values().next().value;
        if (id === undefined) return;
        this.waiting.delete(id);
        const brew = this.live.get(id);
        if (!brew) continue;
        try {
          const og = brew.stats.og;
          const crashAt = brew.stats.coldCrash?.at ?? null;
          const subject: Subject = { id, pillId: brew.pillId, startedAt: brew.startedAt, targetFg: brew.targetFg };
          const result = await inSlices(this.analysis(subject, og, this.now(), crashAt));
          const now = this.live.get(id);
          // Changed meanwhile (its start, OG, target FG or cold crash): that asked for another fit.
          if (
            !now ||
            now.startedAt !== brew.startedAt ||
            now.targetFg !== brew.targetFg ||
            now.stats.og !== og ||
            (now.stats.coldCrash?.at ?? null) !== crashAt
          ) {
            continue;
          }
          const updated = { ...now, stats: this.withDerived({ ...now.stats, ...result }, false, now) };
          this.live.set(id, updated);
          this.emit('brew', updated);
        } catch (err) {
          this.log.error({ err: (err as Error).stack ?? String(err), brew: id }, "couldn't fit the fermentation curve");
        }
      }
    } finally {
      this.fitting = null;
    }
  }

  private computeStats(row: BrewRow, input: BrewInput): BrewStats {
    const off = this.pills.offsets(row.pill_id);
    const end = row.ended_at ?? this.now();
    // Raw readings older than the retention period are gone; their 15-minute averages stand in for them.
    const pruned = this.store.prunedRollups(row.pill_id, row.started_at, end);
    const agg = this.store.aggregate(row.pill_id, row.started_at, end);
    if (pruned.length > 0) {
      const temps = pruned.flatMap((b) => (b.temp === null ? [] : [b.temp]));
      agg.firstTs = pruned[0]!.bucket;
      agg.lastTs ??= pruned.at(-1)!.bucket + ROLLUP_MS;
      if (temps.length > 0) {
        agg.tempMin = Math.min(agg.tempMin ?? Infinity, ...temps);
        agg.tempMax = Math.max(agg.tempMax ?? -Infinity, ...temps);
      }
      agg.tempSum += pruned.reduce((sum, b) => sum + (b.temp === null ? 0 : b.temp * b.n), 0);
      agg.n += pruned.reduce((sum, b) => sum + (b.temp === null ? 0 : b.n), 0);
    }
    const startGravity = agg.firstTs === null ? null : this.autoOg(row.pill_id, agg.firstTs, end, pruned);
    const og = input.og ?? startGravity;
    const subject: Subject = { id: row.id, pillId: row.pill_id, startedAt: row.started_at, targetFg: input.targetFg };
    const coldCrash = this.coldCrash(row.pill_id, row.started_at, end, this.store.listBrewEvents(row.id));
    const later = row.ended_at === null && this.analyseInSlices;
    if (row.ended_at === null) this.analysedAt.set(row.id, this.now());
    if (later) this.analyseLater(row.id);
    const last = this.live.get(row.id)?.stats;
    const stats: BrewStats = {
      og,
      ogAuto: input.og === null,
      startGravity,
      gravity: this.gravityAt(row.pill_id, row.started_at, end, pruned),
      fg: null,
      fgFrom: null,
      coldCrash,
      abv: null,
      attenuation: null,
      tempMin: agg.tempMin === null ? null : agg.tempMin + off.temperature,
      tempMax: agg.tempMax === null ? null : agg.tempMax + off.temperature,
      tempAvg: agg.n > 0 ? agg.tempSum / agg.n + off.temperature : null,
      readings: agg.n,
      firstReadingAt: agg.firstTs,
      lastReadingAt: agg.lastTs,
      finalAbv: null,
      // In slices: what was known until the fit's done.
      ...(later ? { stable: last?.stable ?? false, prediction: last?.prediction ?? null } : this.analyse(subject, og, end, coldCrash?.at)),
    };
    return this.withDerived(stats, row.ended_at !== null, own(row));
  }

  private fromRow(row: BrewRow, compute: boolean): Brew {
    const json = JSON.parse(row.json) as BrewJson;
    const ended = row.ended_at !== null;
    const set = own(row);
    const stats = !compute && json.stats ? this.withDerived(this.upgrade(json.stats), ended, set) : this.computeStats(row, json);
    return {
      id: row.id,
      pillId: row.pill_id,
      name: json.name,
      style: json.style,
      notes: json.notes,
      og: json.og,
      targetFg: json.targetFg,
      startedAt: row.started_at,
      endedAt: row.ended_at,
      ...set,
      stats,
      events: this.events(row.id),
    };
  }
}

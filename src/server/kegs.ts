import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import {
  asPlatform,
  containerOn,
  platformLevels,
  vesselFill,
  type ContainerKind,
  type DeviceKind,
  type Keg,
  type KegContainer,
  type KegKind,
  type ScalePlatform,
  type ScalePlatformPatch,
  type Vessel,
} from '@rapthooker/shared';
import type { KegRow, Store } from './db.js';
import type { Logger } from './log.js';
import { levelsOf, type MeasuredBy } from './pills.js';
import { addedTo, FLOW_KINDS, flowOf, leftOver, SETTLING_MS, wentOut, type KegFlow } from './keg-left.js';
import type { ScaleKeg } from './scales/client.js';
import {
  asShared,
  changePush,
  differences,
  fillIn,
  mergeKeg,
  notInFuture,
  sameBeer,
  sharedOf,
  startPush,
  withDetails,
  type KegPush,
  type SharedKeg,
} from './scales/keg-sync.js';

export class KegError extends Error {
  constructor(
    message: string,
    readonly statusCode = 400,
  ) {
    super(message);
  }
}

/** What kegs need to know about the devices they're on. */
export interface KegPills {
  kind(id: string): DeviceKind | null;
  vessel(id: string): Vessel;
  /** What's on a scale's platform (scales only). */
  platform?(id: string): ScalePlatform | undefined;
  /** Changes the hub's copy of what a platform is set up for. */
  setPlatform?(id: string, platform: Partial<ScalePlatform>): unknown;
  kegOf: (pillId: string) => Keg | null;
  cylinderOf?: (pillId: string) => Keg | null;
  measuredByKeg?: (pillId: string) => ((ts: number) => MeasuredBy | null) | null;
  containerChanged?: (pillId: string) => void;
  filledIn?: (pillId: string, from: number, to: number) => void;
  leftOnTap?: (pillId: string) => number | null | undefined;
  /** The newest reading kept for a device (ms), or null. */
  lastReadingAt?(id: string): number | null;
}

/**
 * The scales that keep their own kegs (firmware with the "kegs" feature). Kegs on those are kept on both, so kegging up
 * in either place shows in both: a change here is saved, and given to the scale straight away or once it's back.
 */
export interface KegScales {
  /** Whether the scale under a device keeps its own kegs. */
  keepsKegs(pillId: string): boolean;
  /**
   * Puts a device's kegs level with its scale's. Resolves once that's done, or at once if the scale can't be reached (it's
   * tried again later), with why the scale turned a change down, by the keg's id. `sure`: waits for it to be tried, however
   * long the scale has been quiet. `keg`: the one that was just changed, which the scale takes whole or not at all.
   */
  levelKegs(pillId: string, opts?: { sure?: boolean; keg?: string }): Promise<ReadonlyMap<string, string>>;
  /** A keg the scale may have was deleted here. */
  kegDeleted(pillId: string, id: string): void;
}

/** What a keg is in: on a scale the keg or cylinder on its platform, under a Laser Level the keg it sits on. */
interface KegSettings {
  container?: KegContainer;
  vessel?: Vessel;
}

/**
 * What's saved for a keg, as JSON. `container` or `vessel` is what it's in: kept up with the device's settings while
 * it's on tap, and as they were once it's empty. Kegs from versions before that kept none get it in load().
 */
interface KegJson extends KegSettings {
  name: string;
  style: string;
  abv: number | null;
  brewId: string | null;
  /** mm down to the beer when it was kegged up (the fullest it was soon after): kept, as its readings may be pruned. */
  startDistance?: number;
  /** On a scale: g on the platform when it was kegged up (the heaviest it was soon after), kept likewise. */
  startWeight?: number;
  /**
   * g left in it, or that was once it was empty, as its scale works it out from what's been poured (the "left-by-pours"
   * feature). Null: the scale can't say, as it doesn't know what went in. Missing: it goes by its weight.
   */
  leftG?: number | null;
  /** When it started going by that (ms): a while after it was kegged up, if its scale's firmware was updated since. */
  leftSince?: number;
  /** What the device was set up for until this was kegged up, if that was neither this keg nor the one before it. */
  before?: KegSettings;
  /** On a scale that keeps its own kegs: how the scale had it when it and the hub last agreed (keg-sync.ts). */
  scale?: SharedKeg;
  /** On one of those: the scale is still to be given it. One with neither is only the hub's. */
  toScale?: boolean;
  /**
   * The scale lost it and got it back: it goes on from what it weighed then, and its log may not go back any further.
   * `startWeight` stays the hub's own.
   */
  givenBack?: boolean;
  /** Then: when that was (ms). */
  givenBackAt?: number;
  /** And what the scale has as what it weighed when it was kegged up (g). */
  scaleStart?: number;
  /**
   * What the scale had as that once it was settled: how it changes says which calibrations the keg was on for. Those up to
   * `at` (ms) are known. No `weight`: the scale is working it out again.
   */
  settled?: { at: number; weight?: number };
  /**
   * It was on when the scale went back to firmware that keeps none. If it's over by the time the scale has newer firmware
   * again, the scale still had it on and took the platform's next settings for a change to it.
   */
  apart?: boolean;
}

export interface KegInput {
  name?: string;
  style?: string;
  abv?: number | null;
  brewId?: string | null;
  keggedAt?: number;
}

/** The keg or cylinder being put on a scale: its density stays the platform's if it isn't given. */
export type NewContainer = Omit<KegContainer, 'density'> & { density?: number };

/**
 * How much went in is the fullest the keg was in this long after kegging up: once filled it only goes down, and it may
 * be kegged up in the app before or after it's filled.
 */
const START_WINDOW_MS = 6 * 3_600_000;

/** A pour is told of once it's over, and a small one once it's known what follows: so long after it began, at most. */
const POUR_TOLD_MS = 10 * 60_000;

/** What a scale says went out of a keg can be this far (g) from what the hub knows of. */
const POURS_OFF_G = 20;

const clean = (input: KegInput, base: KegJson): KegJson => ({
  ...base,
  name: (input.name ?? base.name).trim(),
  style: (input.style ?? base.style).trim(),
  abv: input.abv === undefined ? base.abv : input.abv === null ? null : Math.round(input.abv * 100) / 100,
  brewId: input.brewId === undefined ? base.brewId : input.brewId,
});

const jsonOf = (row: KegRow): KegJson => JSON.parse(row.json) as KegJson;
const kindOf = (json: KegSettings): KegKind => json.container?.kind ?? 'keg';
const round1 = (g: number): number => Math.round(g * 10) / 10;
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const measuredBy = (s: KegSettings): MeasuredBy =>
  s.container ? { platform: asPlatform(s.container) } : s.vessel ? { vessel: s.vessel } : {};

/**
 * Kegs: a beer kegged up under a RAPT Laser Level (or on a scale's platform set up for a keg), from when it was kegged
 * until the keg is emptied. Its name, style and ABV are only for showing (they can be copied from a brew); how much is
 * in it comes from the Laser Level's readings (or the scale's) and the keg it's in. A CO2 cylinder put on a scale is
 * kept the same way. Kegging up another ends the one before. Emits 'keg' (Keg) when one changes and 'removed' (Keg)
 * when one is deleted.
 */
export class KegService extends EventEmitter {
  /** Changes what a scale's platform is set up for, on the scale (set once there are scales). */
  changePlatform: ((pillId: string, patch: ScalePlatformPatch) => Promise<unknown>) | null = null;
  /** The scales, once there are any (likewise). */
  scales: KegScales | null = null;
  /**
   * Kegs a scale can't be given for now, by id: its platform is off or weighs something else, or it said no. They wait for
   * that to change (release()), with the platform set up as the scale has it meanwhile.
   */
  private readonly held = new Map<string, 'platform' | 'refused'>();
  /** Kegs whose scale's log was looked through: when, and how much went out of each (g) that it said nothing of. */
  private readonly looked = new Map<string, { at: number; g: number }>();
  /** Ones it may say more of since. */
  private readonly again = new Set<string>();

  constructor(
    private readonly store: Store,
    private readonly pills: KegPills,
    private readonly log: Logger,
    private readonly now: () => number = Date.now,
  ) {
    super();
    pills.kegOf = (pillId) => this.activeOf(pillId, 'keg');
    pills.cylinderOf = (pillId) => this.activeOf(pillId, 'co2');
    pills.measuredByKeg = (pillId) => this.settingsOver(pillId);
    pills.containerChanged = (pillId) => this.follow(pillId);
    pills.filledIn = (pillId, from, to) => this.filledIn(pillId, from, to);
    pills.leftOnTap = (pillId) => {
      const row = this.activeRow(pillId);
      return row && this.leftIn(row, jsonOf(row));
    };
  }

  /**
   * Gives kegs saved before they kept the keg they were in the one their device is set up for now, which is what they've
   * been shown by. Those on tap follow the device, which an older version may have changed.
   */
  load(): void {
    this.store.transaction(() => {
      for (const row of this.store.listKegRows()) {
        const json = jsonOf(row);
        if ((row.ended_at !== null || json.scale || json.toScale) && (json.container || json.vessel)) continue;
        const settings = this.current(row.pill_id, json);
        if (settings && !same({ ...json, ...settings }, json)) {
          this.store.saveKeg({ ...row, json: JSON.stringify({ ...json, ...settings } satisfies KegJson) });
        }
      }
    });
  }

  list(pillId?: string): Keg[] {
    return this.store.listKegRows(pillId).map((row) => this.view(row));
  }

  get(id: string): Keg | null {
    const row = this.store.getKegRow(id);
    return row ? this.view(row) : null;
  }

  activeFor(pillId: string): Keg | null {
    const row = this.activeRow(pillId);
    return row ? this.view(row) : null;
  }

  /** The scale keeps this keg too: what it's in comes with it from there, not from the platform's settings. */
  private shared(row: KegRow, json: KegJson): boolean {
    return (json.scale !== undefined || json.toScale === true) && this.scales?.keepsKegs(row.pill_id) === true;
  }

  /** A device on a scale that keeps its own kegs. */
  private onScale(pillId: string): boolean {
    return this.scales?.keepsKegs(pillId) === true;
  }

  /** The keg (or cylinder) that was on a device at a time. */
  at(pillId: string, ts: number): Keg | null {
    const row = this.store.listKegRows(pillId).find((r) => r.kegged_at <= ts && (r.ended_at === null || ts < r.ended_at));
    return row ? this.view(row) : null;
  }

  private activeRow(pillId: string): KegRow | undefined {
    return this.store.listKegRows(pillId).find((r) => r.ended_at === null);
  }

  private activeOf(pillId: string, kind: KegKind): Keg | null {
    const row = this.activeRow(pillId);
    return row && kindOf(jsonOf(row)) === kind ? this.view(row) : null;
  }

  /** What a device is set up for now, for this keg on it; null if that's something else (a cylinder, for a beer). */
  private current(pillId: string, json?: KegJson): KegSettings | null {
    const kind = this.pills.kind(pillId);
    if (kind === 'laser-level') return { vessel: { ...this.pills.vessel(pillId) } };
    if (kind !== 'scale') return null;
    const container = containerOn(this.pills.platform?.(pillId), json?.container?.name);
    return container && (!json || container.kind === kindOf(json)) ? { container } : null;
  }

  /** What a keg is measured by: the device's settings while it's on tap, and the ones it kept once it's empty. */
  private settings(row: KegRow, json: KegJson): KegSettings {
    const kept: KegSettings = json.container ? { container: json.container } : json.vessel ? { vessel: json.vessel } : {};
    if ((row.ended_at !== null || this.shared(row, json)) && (kept.container || kept.vessel)) return kept;
    return this.current(row.pill_id, json) ?? kept;
  }

  /**
   * What a device's readings were measured by at each time: a keg's own settings from when it was kegged up until the
   * next one was, and the device's as they are now (null) while one's on tap and after the last one was emptied.
   * Readings from before the first go with it. If the device was set up for something else in between (`before`), those
   * go by that. What's left in a keg that goes by its pours does so only while it was on. A cylinder goes by its weight, in
   * today's grams if its scale was calibrated with it on.
   */
  private settingsOver(pillId: string): ((ts: number) => MeasuredBy | null) | null {
    const rows = this.store.listKegRows(pillId).reverse();
    if (!rows.length) return null;
    const periods: { from: number; by: MeasuredBy | null }[] = [];
    let emptied: number | null = null;
    for (const row of rows) {
      const json = jsonOf(row);
      const kept = row.ended_at !== null && (json.container || json.vessel) ? measuredBy(json) : null;
      const before = json.before ? measuredBy(json.before) : null;
      if (!periods.length) periods.push({ from: -Infinity, by: before ?? kept });
      else if (before && emptied !== null && emptied < row.kegged_at) periods.push({ from: emptied, by: before });
      const pours = json.leftG === undefined ? null : { ...measuredBy(this.settings(row, json)), ...this.byPours(row, json) };
      periods.push({ from: row.kegged_at, by: pours ?? (json.container?.kind === 'co2' ? this.calibratedWith(row, kept) : kept) });
      if (pours && row.ended_at !== null) periods.push({ from: row.ended_at, by: kept });
      emptied = row.ended_at;
    }
    const last = rows.at(-1)!;
    if (last.ended_at !== null) periods.push({ from: last.ended_at, by: null });
    return (ts) => {
      for (let i = periods.length - 1; i > 0; i--) if (ts >= periods[i]!.from) return periods[i]!.by;
      return periods[0]!.by;
    };
  }

  /** What a cylinder is measured by (`kept`, or null: what the platform is set up for now), in today's grams. */
  private calibratedWith(row: KegRow, kept: MeasuredBy | null): MeasuredBy | null {
    const by = kept ?? { platform: this.pills.platform?.(row.pill_id) };
    let flow: KegFlow | null = null;
    return by.platform ? { ...by, ratio: (ts) => (flow ??= this.flow(row)).ratio(ts) } : kept;
  }

  /** What went out of a keg on a scale while it was on, as far as the hub knows, and when that was calibrated. */
  private flow(row: KegRow): KegFlow {
    const from = Math.floor(row.kegged_at / 1000) * 1000;
    const to = row.ended_at ?? Number.MAX_SAFE_INTEGER;
    const until = Math.min(to + POUR_TOLD_MS, Number.MAX_SAFE_INTEGER);
    const json = jsonOf(row);
    const now = json.givenBack ? json.scaleStart : json.startWeight;
    // (Nothing else says whether one that was over before the hub knew it was on for a calibration: a beer that was poured
    // from after was.)
    const guess = row.ended_at === null || kindOf(json) === 'co2' ? 'all' : 'used';
    const { settled } = json;
    const on = row.ended_at === null;
    const calibrated = settled && now !== undefined ? { at: settled.at, weight: settled.weight ?? now, now, on } : guess;
    return flowOf(this.store.scaleEventsBetween(row.pill_id, from - SETTLING_MS, until, FLOW_KINDS), from, to, calibrated);
  }

  /** It was kegged up at another time than was thought: what went in is worked out again, if that can be. */
  private startAgain(json: KegJson, keggedAt: number): void {
    if (json.settled) json.settled = { at: json.settled.at };
    // A scale that lost it only knows what was in it later: then what the hub had stays.
    if (json.givenBack && json.givenBackAt !== undefined && keggedAt < json.givenBackAt) return;
    delete json.startWeight;
    delete json.givenBack;
    delete json.givenBackAt;
    delete json.scaleStart;
  }

  /**
   * What a keg weighed when it was kegged up (g), if that's known. It's what its scale says, but one that lost it and got it
   * back only knows what was in it by then. The hub's own is in the grams of that time, and what was put in since is on top.
   */
  private startWeight(row: KegRow, json: KegJson): number | undefined {
    const { startWeight, scaleStart, givenBackAt } = json;
    if (startWeight === undefined || !json.givenBack || givenBackAt === undefined) return startWeight;
    const flow = this.flow(row);
    const own = round1(startWeight * flow.ratio(givenBackAt) + addedTo(flow, givenBackAt));
    // It may have been filled since.
    return givenBackAt < row.kegged_at + START_WINDOW_MS ? Math.max(own, scaleStart ?? 0) : own;
  }

  /** g that went into a keg on a scale, or null until that's known. */
  private startG(row: KegRow, json: KegJson): number | null {
    const weight = this.startWeight(row, json);
    return weight === undefined || !json.container ? null : weight - json.container.emptyG;
  }

  /** What a keg's scale has gone on from since it got it back. */
  private startedAgain(json: KegJson): { at: number; start: number } | null {
    const { givenBack, givenBackAt: at, scaleStart, container } = json;
    return givenBack && at !== undefined && scaleStart !== undefined && container ? { at, start: scaleStart - container.emptyG } : null;
  }

  /**
   * g left in a keg that goes by its pours (undefined: it doesn't): what its scale says. If that doesn't know what went in,
   * as it was reset since, but the hub does: that, less what went out.
   */
  private leftIn(row: KegRow, json: KegJson): number | null | undefined {
    if (json.leftG !== null) return json.leftG;
    const start = json.givenBack ? this.startG(row, json) : null;
    return start === null ? null : round1(Math.max(0, start - wentOut(this.flow(row))));
  }

  /** What a keg that goes by its pours had left at each time, and what makes the weights logged then today's grams. */
  private byPours(row: KegRow, json: KegJson): Pick<MeasuredBy, 'left' | 'ratio'> {
    const newest = row.ended_at === null ? (this.pills.lastReadingAt?.(row.pill_id) ?? null) : null;
    const left = this.leftIn(row, json) ?? null;
    let flow: KegFlow | null = null;
    let before: ((ts: number) => number | null) | null = null;
    return {
      left: (ts) => {
        if (newest !== null && ts >= newest) return left;
        before ??= leftOver((flow ??= this.flow(row)), this.startG(row, json), left, this.startedAgain(json));
        return before(ts);
      },
      ratio: (ts) => (flow ??= this.flow(row)).ratio(ts),
    };
  }

  /** How much more its scale says went out of a keg (g) than the hub knows of. Below 0: less, so some was put in or undone. */
  private unheard(row: KegRow, json: KegJson): number {
    const again = this.startedAgain(json);
    const start = again ? again.start : this.startG(row, json);
    if (start === null || json.leftG == null) return 0;
    const g = start - json.leftG - wentOut(this.flow(row), again?.at);
    // (More can go out than was in it, and then there's just nothing left.)
    return json.leftG === 0 ? Math.max(0, g) : g;
  }

  /**
   * Kegs of a device that go by their pours, whose scale's log may say more of what was in them than the hub knows: beer
   * that went without being poured or was put in later, a calibration, or a pour the hub never heard of. The log isn't
   * looked through again for what it doesn't have, like pours from before it starts. And cylinders, for calibrations
   * (`byPours`: the scale has firmware that logs those).
   */
  toLookUp(pillId: string, byPours: boolean): { id: string; from: number; to: number | null }[] {
    return this.store.listKegRows(pillId).flatMap((row) => {
      const json = jsonOf(row);
      if (json.leftG === undefined && !(byPours && json.scale && kindOf(json) === 'co2')) return [];
      const g = row.ended_at === null ? this.unheard(row, json) : 0;
      const had = this.looked.get(row.id);
      const all = row.ended_at === null && (had === undefined || (Math.abs(g) > POURS_OFF_G && Math.abs(g - had.g) >= 1));
      if (!all && !this.again.has(row.id)) return [];
      // Something new is from since then, or from just before the scale was off.
      const from = all || !had ? row.kegged_at : Math.max(row.kegged_at, had.at - 86_400_000);
      return [{ id: row.id, from, to: row.ended_at }];
    });
  }

  /** A keg's scale's log is being looked through (`done`: it has been), or couldn't be. */
  lookedUp(id: string, how: 'now' | 'done' | 'failed'): void {
    if (how === 'now') this.again.delete(id);
    else if (how === 'failed') this.again.add(id);
    else {
      const row = this.store.getKegRow(id);
      if (!row) return;
      const json = jsonOf(row);
      this.looked.set(id, { at: this.now(), g: this.unheard(row, json) });
      const settled = json.settled && this.flow(row).settled;
      if (settled && !same(settled, json.settled)) this.saveRow({ ...row, json: JSON.stringify({ ...json, settled } satisfies KegJson) });
    }
  }

  /** A keg was kegged up at another time than was thought: its scale's log matters from then. */
  private lookFromStart(id: string): void {
    this.looked.delete(id);
    this.again.add(id);
  }

  /** Something about a device's scale changed, which may be in its log (it was calibrated, say). */
  lookAgain(pillId: string): void {
    const row = this.activeRow(pillId);
    if (row) this.again.add(row.id);
  }

  /** What's left in the keg that's on, as its scale has just worked it out from the pours. */
  leftNow(pillId: string, id: string, g: number | null): void {
    const row = this.activeRow(pillId);
    if (row?.id !== id) return;
    const json = jsonOf(row);
    if (kindOf(json) !== 'keg' || json.leftG === g) return;
    this.setLeft(json, g);
    this.saveRow({ ...row, json: JSON.stringify(json) });
  }

  /** A keg goes by its pours, with this left; undefined: by its weight. */
  private setLeft(json: KegJson, g: number | null | undefined): void {
    if (g === undefined) {
      delete json.leftG;
      delete json.leftSince;
      return;
    }
    json.leftSince ??= this.now();
    json.leftG = g;
  }

  /** A device's settings changed: the keg on tap goes by them from now on (they were wrong before). */
  private follow(pillId: string): void {
    const row = this.activeRow(pillId);
    if (!row) return;
    const json = jsonOf(row);
    if (this.shared(row, json)) return;
    const settings = this.current(pillId, json);
    if (!settings || same({ ...json, ...settings }, json)) return;
    this.saveRow({ ...row, json: JSON.stringify({ ...json, ...settings } satisfies KegJson) });
  }

  /** Readings a scale kept while the hub was away: a keg may have been filled then, after how much went in was settled. */
  private filledIn(pillId: string, from: number, to: number): void {
    for (const row of this.store.listKegRows(pillId)) {
      const json = jsonOf(row);
      const until = this.startUntil(row);
      // One the scale has: it says what went in.
      if (json.startWeight === undefined || json.scale || from > until || to < row.kegged_at) continue;
      const weight = this.store.maxWeight(pillId, row.kegged_at, until);
      if (weight === null || weight <= json.startWeight) continue;
      this.saveRow({ ...row, json: JSON.stringify({ ...json, startWeight: weight } satisfies KegJson) });
    }
  }

  /** How much went in is looked for until then. */
  private startUntil(row: KegRow): number {
    return Math.min(row.ended_at ?? Infinity, row.kegged_at + START_WINDOW_MS);
  }

  /** Throws if this can't be kegged up on a device now. */
  private check(pillId: string, keggedAt: number, kind: KegKind): void {
    const device = this.pills.kind(pillId);
    if (!device) throw new KegError('Unknown device', 404);
    const fits = device === 'laser-level' ? kind === 'keg' : device === 'scale' && this.pills.platform?.(pillId)?.container === kind;
    if (!fits) {
      throw new KegError(
        kind === 'co2'
          ? 'Only a scale weighing a CO2 cylinder can have a new one put on'
          : 'Only a RAPT Laser Level or a scale weighing a keg can have a beer kegged up',
      );
    }
    const active = this.activeRow(pillId);
    const s = (ms: number) => Math.floor(ms / 1000);
    // A scale that keeps them can't have two that start in the same second, or one before another it has.
    const after = this.onScale(pillId)
      ? this.store.listKegRows(pillId).some((r) => s(keggedAt) <= s(r.kegged_at))
      : active !== undefined && keggedAt < active.kegged_at;
    if (after) {
      throw new KegError(
        kind === 'co2' ? 'A cylinder was put on after that: pick a later time' : 'A beer was kegged up after that: pick a later time',
        409,
      );
    }
  }

  /**
   * Kegs a beer up (or puts a new cylinder on), first setting the platform up for the keg it's in if that's another one
   * than it has now. If the scale can't be reached, nothing has changed.
   */
  async kegUp(pillId: string, input: KegInput & { container?: NewContainer }): Promise<Keg> {
    const { container, ...beer } = input;
    if (!container) return this.level(this.start(pillId, beer));
    if (this.pills.kind(pillId) === 'laser-level') throw new KegError("A Laser Level's keg is set up in its settings");
    const kind = container.kind;
    // Checked before the scale is told anything.
    this.check(pillId, Math.min(beer.keggedAt ?? this.now(), this.now()), kind);
    const was = this.current(pillId) ?? undefined;
    if (this.onScale(pillId)) {
      // The scale sets itself up for the keg when it's given it: the hub's copy goes ahead, so it needn't be on now.
      if (this.pills.platform?.(pillId)?.container !== kind) await this.putOn(pillId, container);
      else this.setUpFor(pillId, container);
    } else await this.putOn(pillId, container);
    return this.level(this.start(pillId, beer, { kind, name: container.name, was }));
  }

  /** The same for one a scale keeps too, unless it's waiting for the platform: that's as the scale has it. */
  private setUpForOn(row: KegRow, c: NewContainer): void {
    if (!this.held.has(row.id) && this.pills.platform?.(row.pill_id)?.container === c.kind) this.setUpFor(row.pill_id, c);
  }

  /** The hub's copy of a platform's settings, for this keg on it (`kind`: and what it weighs). */
  private setUpFor(pillId: string, c: NewContainer, kind?: KegKind): void {
    const { emptyG, capacityG, density } = c;
    this.pills.setPlatform?.(pillId, {
      ...(kind ? { container: kind } : {}),
      emptyG,
      capacityG,
      ...(density !== undefined ? { density } : {}),
    });
  }

  /**
   * Gives a keg that was changed here to its scale, if that keeps its own, and returns it as it is then. If the scale
   * can't be reached it gets it later; if it turns it down, the keg is as the scale has it and this throws why.
   */
  private async level(keg: Keg): Promise<Keg> {
    if (!this.onScale(keg.pillId)) return keg;
    const refused = await this.scales!.levelKegs(keg.pillId, { keg: keg.id });
    const why = refused.get(keg.id);
    if (why) throw new KegError(`The scale said no: ${why}`, 409);
    // The same beer had been kegged up on the scale too: it goes by the scale's id now.
    return this.get(keg.id) ?? this.activeFor(keg.pillId) ?? keg;
  }

  /** Sets a scale's platform up for this keg, if it isn't already. */
  private async putOn(pillId: string, c: NewContainer): Promise<void> {
    const p = this.pills.platform?.(pillId);
    if (!p) throw new KegError('Unknown device', 404);
    const patch: ScalePlatformPatch = {};
    if (c.kind !== p.container) patch.container = c.kind;
    if (Math.abs(c.emptyG - p.emptyG) >= 0.05) patch.emptyG = c.emptyG;
    if (Math.abs(c.capacityG - p.capacityG) >= 0.05) patch.capacityG = c.capacityG;
    if (c.density !== undefined && Math.abs(c.density - p.density) >= 0.0005) patch.density = c.density;
    if (!Object.keys(patch).length) return;
    if (!this.changePlatform) throw new KegError("This hub can't change what's on a scale", 409);
    await this.changePlatform(pillId, patch);
  }

  /**
   * Kegs a beer up (or puts a cylinder on). `was`: what the device was set up for before, if that has just been changed
   * for this one: the keg before it keeps that.
   */
  start(pillId: string, input: KegInput, on: { kind?: KegKind; name?: string; was?: KegSettings } = {}): Keg {
    const kind = on.kind ?? 'keg';
    const now = this.now();
    const keggedAt = Math.min(input.keggedAt ?? now, now);
    this.check(pillId, keggedAt, kind);
    const rows = this.store.listKegRows(pillId);
    // The beer before is gone once another is kegged up.
    const before = rows.find((r) => r.ended_at === null);
    const json: KegJson = clean(kind === 'co2' ? { name: input.name } : input, { name: '', style: '', abv: null, brewId: null });
    const settings = this.current(pillId) ?? {};
    if (settings.container) settings.container.name = (on.name || this.nameFor(rows, settings.container)).trim();
    Object.assign(json, settings);
    if (!before) {
      // With nothing on tap, the readings went by the device's settings: they still do.
      const until = on.was ?? settings;
      const next = rows[0] ? this.kept(rows[0]) : settings;
      if (!same(measuredBy(until), measuredBy(next))) json.before = until;
    }
    if (before) {
      this.again.add(before.id);
      this.saveRow({ ...before, ended_at: keggedAt, json: JSON.stringify(this.kept(before, on.was)) });
    }
    if (this.onScale(pillId)) json.toScale = true;
    const row: KegRow = {
      id: randomUUID(),
      pill_id: pillId,
      json: JSON.stringify(json),
      kegged_at: keggedAt,
      ended_at: null,
      created_at: now,
    };
    const keg = this.saveRow(row);
    this.log.info({ keg: keg.id, pill: pillId }, kind === 'co2' ? 'cylinder put on' : 'beer kegged up');
    return keg;
  }

  /** The type of keg a device's settings are, from the last one on it that was the same. */
  private nameFor(rows: readonly KegRow[], c: KegContainer): string {
    for (const row of rows) {
      const had = jsonOf(row).container;
      if (had?.name && same(asPlatform(had), asPlatform(c))) return had.name;
    }
    return '';
  }

  /** A keg's JSON as it's kept once it's empty: with what it was in (`was`, if the device has been changed since). */
  private kept(row: KegRow, was?: KegSettings): KegJson {
    const json = jsonOf(row);
    if (this.shared(row, json)) return json;
    if (was?.container && was.container.kind === kindOf(json)) {
      return { ...json, container: { ...was.container, name: json.container?.name ?? '' } };
    }
    if (was?.vessel) return { ...json, vessel: was.vessel };
    return { ...json, ...this.settings(row, json) };
  }

  /** When a keg was kegged up and emptied with a change made to it. Throws if that can't be. */
  private times(row: KegRow, patch: { keggedAt?: number; endedAt?: number | null }): { keggedAt: number; endedAt: number | null } {
    const keggedAt = patch.keggedAt ?? row.kegged_at;
    let endedAt = patch.endedAt === undefined ? row.ended_at : patch.endedAt;
    if (keggedAt > this.now()) throw new KegError("A keg can't be kegged up in the future");
    if (endedAt !== null) endedAt = Math.min(endedAt, this.now());
    if (endedAt !== null && endedAt < keggedAt) throw new KegError('A keg has to be emptied after it was kegged up');
    if (endedAt === null && row.ended_at !== null) {
      const other = this.store.listKegRows(row.pill_id).find((r) => r.ended_at === null && r.id !== row.id);
      if (other) throw new KegError('Another beer is kegged up on this device: empty it first', 409);
      // A scale that keeps them won't have it on while another was.
      if (this.onScale(row.pill_id) && this.store.listKegRows(row.pill_id).some((r) => r.id !== row.id && r.kegged_at > keggedAt)) {
        throw new KegError("Another beer has been kegged up on this device since, so this one can't be put back on", 409);
      }
    }
    return { keggedAt, endedAt };
  }

  update(id: string, patch: KegInput & { endedAt?: number | null }, was?: KegSettings): Keg {
    const row = this.store.getKegRow(id);
    if (!row) throw new KegError('Unknown keg', 404);
    const json = jsonOf(row);
    const { keggedAt, endedAt } = this.times(row, patch);
    const next = clean(kindOf(json) === 'co2' ? { name: patch.name } : patch, json);
    // Kegged up at another time: how much went in is worked out again.
    if (keggedAt !== row.kegged_at) {
      delete next.startDistance;
      this.startAgain(next, keggedAt);
      this.lookFromStart(row.id);
    }
    // Emptied now: it keeps what it was in. Back on tap: it goes by the device's settings again.
    if (row.ended_at === null && endedAt !== null) {
      this.again.add(row.id);
      const { container, vessel } = this.kept(row, was);
      Object.assign(next, container ? { container } : vessel ? { vessel } : {});
    } else if (row.ended_at !== null && endedAt === null) {
      // By its weight until its scale says what's left.
      this.setLeft(next, undefined);
      // On a scale that keeps its own, the platform goes by the keg.
      if (this.onScale(row.pill_id) && next.container) this.setUpForOn(row, next.container);
      else Object.assign(next, this.current(row.pill_id, next) ?? {});
    }
    return this.saveRow({ ...row, json: JSON.stringify(next), kegged_at: keggedAt, ended_at: endedAt });
  }

  /** Changes a keg, and what it's in: for the one that's on now, that's what the scale's platform is set up for. */
  async change(id: string, patch: KegInput & { endedAt?: number | null; container?: NewContainer; vessel?: Vessel }): Promise<Keg> {
    const { container, vessel, ...rest } = patch;
    const row = this.store.getKegRow(id);
    if (!row) throw new KegError('Unknown keg', 404);
    const json = jsonOf(row);
    const device = this.pills.kind(row.pill_id);
    if (container && (device !== 'scale' || container.kind !== kindOf(json))) throw new KegError("That isn't what it was in");
    if (vessel && (device !== 'laser-level' || row.ended_at === null)) {
      throw new KegError(
        "Only an earlier keg under a Laser Level can be put in another keg: the one on tap goes by the Laser Level's settings",
      );
    }
    // Checked before anything's changed.
    this.times(row, rest);
    if (container && row.ended_at === null) {
      if (this.shared(row, json)) this.setUpForOn(row, container);
      else await this.putOn(row.pill_id, container);
    }
    if (container || vessel) {
      // As it is after that: the platform's settings may have come back with it.
      const now = this.store.getKegRow(id);
      if (!now) throw new KegError('Unknown keg', 404);
      const next = jsonOf(now);
      if (vessel) next.vessel = { ...vessel };
      if (container) {
        const density = container.density ?? next.container?.density ?? this.pills.platform?.(row.pill_id)?.density ?? 1.01;
        // What went in was so much more or less, and so is what's left.
        if (next.leftG != null && next.container) next.leftG = round1(next.leftG + next.container.emptyG - container.emptyG);
        next.container = { ...container, name: container.name.trim(), density };
      }
      const keg = this.saveRow({ ...now, json: JSON.stringify(next) });
      if (!Object.keys(rest).length) return this.level(keg);
    }
    return this.level(this.update(id, rest));
  }

  /** Marks a keg empty, on its scale too. */
  async finish(id: string, at?: number): Promise<Keg> {
    return this.level(this.end(id, at));
  }

  /** Deletes a keg, on its scale too. */
  async remove(id: string): Promise<void> {
    const { pillId } = this.delete(id);
    if (this.onScale(pillId)) await this.scales!.levelKegs(pillId);
  }

  /**
   * Changes a device's settings for another keg than the one that's on it, which is over: it keeps the settings it had.
   * If the change fails, nothing has.
   */
  async swap<T>(pillId: string, change: () => T | Promise<T>): Promise<T> {
    const was = this.current(pillId) ?? undefined;
    const row = this.activeRow(pillId);
    if (row && this.held.has(row.id)) {
      // The scale never had it, so it needn't be told: it's over before the platform is set up for another.
      this.end(row.id);
      try {
        const result = await change();
        const over = this.store.getKegRow(row.id);
        if (over) this.keepHere(over, (r) => this.saveRow(r));
        return result;
      } catch (err) {
        this.update(row.id, { endedAt: null });
        throw err;
      }
    }
    if (row && this.shared(row, jsonOf(row))) return this.swapOnScale(row, was, change);
    const result = await change();
    if (row && this.store.getKegRow(row.id)?.ended_at === null) this.end(row.id, undefined, was);
    return result;
  }

  /** The same on a scale that keeps its own kegs: it has to know the keg is over before it's set up for another. */
  private async swapOnScale<T>(row: KegRow, was: KegSettings | undefined, change: () => T | Promise<T>): Promise<T> {
    this.end(row.id, undefined, was);
    try {
      const refused = await this.scales!.levelKegs(row.pill_id, { sure: true });
      const ended = this.store.getKegRow(row.id);
      if (refused.size || !ended || this.owed(ended, jsonOf(ended))) {
        throw new KegError(`The scale didn't answer: ${[...refused.values()][0] ?? 'try again once it does'}`, 502);
      }
      return await change();
    } catch (err) {
      if (this.store.getKegRow(row.id)?.ended_at != null) {
        this.update(row.id, { endedAt: null });
        void this.scales!.levelKegs(row.pill_id);
      }
      throw err;
    }
  }

  // ---- kegs on a scale that keeps its own

  /** A keg the way its scale would have it. */
  private asShared(row: KegRow, json: KegJson): SharedKeg {
    const c = this.settings(row, json).container;
    return asShared({
      name: json.name,
      style: json.style,
      abv: json.abv,
      keggedAt: row.kegged_at,
      endedAt: row.ended_at,
      type: c?.name ?? '',
      emptyG: c?.emptyG ?? 0,
      capacityG: c?.capacityG ?? 0,
      density: c?.density ?? 1.01,
    });
  }

  /** The scale hasn't got this keg, or a change to it, yet. */
  private owed(row: KegRow, json: KegJson): boolean {
    return json.toScale === true || (json.scale !== undefined && differences(this.asShared(row, json), json.scale).length > 0);
  }

  /** Whether the scale is still to be given anything about a device's kegs, that it could take. */
  owesScale(pillId: string): boolean {
    return this.store.listKegRows(pillId).some((row) => !this.held.has(row.id) && this.owed(row, jsonOf(row)));
  }

  /** The scale under a device has gone back to firmware that keeps no kegs. */
  apart(pillId: string): void {
    const row = this.activeRow(pillId);
    const json = row && jsonOf(row);
    if (!json?.scale) return;
    this.setLeft(json, undefined);
    this.saveRow({ ...row!, json: JSON.stringify({ ...json, apart: true } satisfies KegJson) });
  }

  /** A platform was set up for a kind of keg the one waiting for it can go in: with these settings, if they were given. */
  fits(pillId: string, patch: ScalePlatformPatch): void {
    const row = this.activeRow(pillId);
    const json = row && jsonOf(row);
    const { container, emptyG, capacityG, density } = patch;
    if (!json?.container || !this.held.has(row!.id) || (container ?? this.pills.platform?.(pillId)?.container) !== kindOf(json)) return;
    const typed = {
      ...(emptyG !== undefined && { emptyG }),
      ...(capacityG !== undefined && { capacityG }),
      ...(density !== undefined && { density }),
    };
    this.saveRow({ ...row!, json: JSON.stringify({ ...json, container: { ...json.container, ...typed } } satisfies KegJson) });
  }

  /** Something has changed: a device's kegs the scale said no to can be tried again. */
  release(pillId: string): void {
    for (const row of this.store.listKegRows(pillId)) this.held.delete(row.id);
  }

  /** The keg that's on is the scale's too, so what the platform is set up for comes with it, not from the settings. */
  setsUp(pillId: string): boolean {
    const row = this.activeRow(pillId);
    return row !== undefined && !this.held.has(row.id) && this.shared(row, jsonOf(row));
  }

  /** Kegs that were over when a device's scale was last level with the hub, and that it no longer has. */
  goneFrom(pillId: string, ids: ReadonlySet<string>): number {
    return this.store.listKegRows(pillId).filter((r) => !ids.has(r.id) && jsonOf(r).scale?.ended != null).length;
  }

  /**
   * Takes what a scale has for a device: kegs started, changed or deleted there. Returns what the scale is to be asked
   * for in turn, in order. `known`: they're the ones that have been level before (not a scale that's new to the hub, or
   * lost them), so one that's gone was deleted there, unless it ended before `oldest` (s): then it made room. `weighs`: what
   * its platform is set up for on the scale (null: it's off).
   */
  takeFromScale(
    pillId: string,
    index: number,
    theirs: readonly ScaleKeg[],
    opts: {
      known: boolean;
      oldest: number | null;
      deleted: ReadonlySet<string>;
      weighs: ContainerKind | null;
      /** It works out what's left in a keg from what's been poured. */
      byPours: boolean;
      /** The time, if some of its kegs are from after it (ms). */
      now: number | null;
      /** The time its clock has, that its log goes by (ms). */
      clock: number;
    },
  ): { changes: KegPush[]; starts: { start: KegPush; end: KegPush | null }[] } {
    const changes: KegPush[] = [];
    const starts: { start: KegPush; end: KegPush | null }[] = [];
    const tell: (() => void)[] = [];
    this.store.transaction(() => {
      const rows = new Map(this.store.listKegRows(pillId).map((r) => [r.id, r]));
      const ids = new Set(theirs.map((k) => k.id));
      const save = (row: KegRow, was: KegRow | undefined) => {
        rows.set(row.id, row);
        if (was && was.ended_at === null && row.ended_at !== null) this.again.add(row.id);
        if (was && was.json === row.json && was.kegged_at === row.kegged_at && was.ended_at === row.ended_at) return;
        this.store.saveKeg(row);
        tell.push(() => this.emit('keg', this.view(row)));
      };
      const drop = (row: KegRow) => {
        const keg = this.view(row);
        rows.delete(row.id);
        this.held.delete(row.id);
        this.store.deleteKeg(row.id);
        tell.push(() => this.emit('removed', keg));
      };

      for (const k of theirs) {
        if (opts.deleted.has(k.id)) continue;
        const scale = sharedOf(k);
        let row = rows.get(k.id);
        let value = scale;
        let send: ReturnType<typeof mergeKeg>['send'] = [];
        if (row) {
          const json = jsonOf(row);
          const mine = this.asShared(row, json);
          // One given to the scale whose answer got lost: what's different has been changed here since.
          const base = json.scale ?? (json.toScale ? scale : null);
          const missed = json.apart === true && mine.ended !== null && scale.ended === null;
          const theirs = base && missed ? withDetails(scale, base, ['container']) : scale;
          value = mergeKeg(mine, base, theirs).value;
          send = differences(value, scale);
        } else {
          // The same beer, kegged up on both before they knew of each other: one keg, the scale's.
          const twin = [...rows.values()].find((r) => {
            const json = jsonOf(r);
            return !ids.has(r.id) && !json.scale && kindOf(json) === k.kind && sameBeer(this.asShared(r, json), scale);
          });
          if (twin) {
            value = fillIn(scale, this.asShared(twin, jsonOf(twin)));
            send = differences(value, scale);
            drop(twin);
            row = { ...twin, id: k.id };
          }
        }
        if (opts.now !== null) {
          value = notInFuture(value, Math.floor(opts.now / 1000));
          send = differences(value, scale);
        }
        const had = row ? jsonOf(row) : null;
        const at = (s: number, ms: number | null | undefined) => (ms != null && Math.floor(ms / 1000) === s ? ms : s * 1000);
        const container = (c: { empty_g: number; capacity_g: number; density?: number }, name: string): KegContainer => ({
          kind: k.kind,
          name,
          emptyG: c.empty_g,
          capacityG: c.capacity_g,
          density: c.density ?? 1.01,
        });
        const json: KegJson = {
          ...(had ?? { brewId: null }),
          name: value.name,
          style: value.style,
          abv: value.abv,
          container: { kind: k.kind, name: value.type, emptyG: value.emptyG, capacityG: value.capacityG, density: value.density },
          scale,
          ...(k.before ? { before: { container: container(k.before, '') } } : {}),
        };
        delete json.toScale;
        const wasApart = json.apart === true;
        delete json.apart;
        // What went in, as it weighed then: the scale's figure, but not for another time than it's kegged up at now.
        if (row && value.kegged !== Math.floor(row.kegged_at / 1000)) {
          this.startAgain(json, value.kegged * 1000);
          this.lookFromStart(row.id);
        }
        const start = (j: KegJson | null) => (j?.givenBack ? j.scaleStart : j?.startWeight) ?? 0;
        if (!send.includes('kegged') && k.start_g !== null && Number.isFinite(k.start_g)) {
          const weight = round1(k.start_g + k.empty_g);
          if (json.givenBack) json.scaleStart = weight;
          else json.startWeight = weight;
          if (opts.byPours && k.start_final) {
            // (The one that's on has been on for all there've been up to now. An earlier one hasn't.)
            if (json.settled?.weight === undefined && value.ended === null) json.settled = { at: opts.clock, weight };
            else if (json.settled) json.settled = { at: json.settled.at, weight: json.settled.weight ?? weight };
          }
        } else if (k.start_g === null && opts.byPours && k.kind === 'keg' && !json.givenBack) delete json.startWeight;
        // (By the keg as it is here: the scale may still have to be told what it weighs empty.)
        if (opts.byPours && k.kind === 'keg' && k.left_g !== undefined)
          this.setLeft(json, k.left_g === null ? null : round1(k.left_g + k.empty_g - value.emptyG));
        else if (value.ended === null) this.setLeft(json, undefined);
        // What went in changed after that was settled: beer was put in, or the scale was calibrated.
        const over = k.start_final === true || this.now() >= value.kegged * 1000 + START_WINDOW_MS;
        const later = over && Math.abs(start(json) - start(had)) >= 1;
        if (row && later) this.again.add(k.id);
        const next: KegRow = {
          id: k.id,
          pill_id: pillId,
          json: JSON.stringify(json),
          kegged_at: at(value.kegged, row?.kegged_at),
          ended_at: value.ended === null ? null : at(value.ended, row?.ended_at),
          created_at: row?.created_at ?? this.now(),
        };
        save(next, rows.get(k.id));
        // Over first, so what it was in isn't what the platform is set up for now.
        const parts =
          wasApart && send.includes('ended') ? [send.filter((d) => d !== 'container'), send.filter((d) => d === 'container')] : [send];
        for (const part of parts) if (part.length) changes.push(changePush(k.id, k.kind, value, part));
      }

      for (const row of [...rows.values()]) {
        if (ids.has(row.id)) continue;
        const json = jsonOf(row);
        if (json.scale) {
          const { ended } = json.scale;
          const madeRoom = ended !== null && opts.oldest !== null && ended <= opts.oldest;
          if (opts.known && !madeRoom) {
            drop(row);
            continue;
          }
          // It's only the hub's now, apart from the one that's on: the scale gets that one back.
          delete json.scale;
          if (row.ended_at === null) {
            json.toScale = true;
            // What went in, as far as it's known by now.
            const weight = this.startWeight(row, json);
            delete json.settled;
            delete json.scaleStart;
            if (weight !== undefined) Object.assign(json, { startWeight: weight, givenBack: true, givenBackAt: this.now() });
            // Nothing says what's left by its pours until the scale has it again.
            this.setLeft(json, undefined);
          }
        } else if (row.ended_at === null && json.container) json.toScale = true;
        else continue;
        save({ ...row, json: JSON.stringify(json) }, row);
      }

      // Only one is on at a time: the last one kegged up. A scale can't be given one from before another it has, so that
      // stays with the hub, and was over by the time the scale's was on.
      const s = (r: KegRow) => Math.floor(r.kegged_at / 1000);
      const inOrder = () => [...rows.values()].sort((a, b) => s(a) - s(b) || Number(ids.has(a.id)) - Number(ids.has(b.id)));
      const order = inOrder();
      order.forEach((row, i) => {
        const json = jsonOf(row);
        const after = order.slice(i + 1);
        const theirs = json.scale ? undefined : after.find((r) => ids.has(r.id));
        const next = theirs ?? after.find((r) => r.ended_at === null);
        if (theirs) delete json.toScale;
        const ended = row.ended_at ?? (next ? Math.max(row.kegged_at, next.kegged_at) : null);
        if (row.ended_at === null || theirs) save({ ...row, ended_at: ended, json: JSON.stringify(json) }, row);
      });

      for (const row of inOrder()) {
        const json = jsonOf(row);
        if (!json.toScale) {
          this.held.delete(row.id);
          continue;
        }
        const kind = kindOf(json);
        if (kind !== opts.weighs) {
          // One that's over has no need to be on the scale.
          if (row.ended_at !== null) this.keepHere(row, save);
          else this.held.set(row.id, 'platform');
          continue;
        }
        if (this.held.get(row.id) === 'refused') continue;
        this.held.delete(row.id);
        const value = this.asShared(row, json);
        starts.push({
          start: startPush(row.id, index, kind, value),
          end: value.ended === null ? null : changePush(row.id, kind, value, ['ended']),
        });
      }

      // The platform is set up for the one that's on.
      const active = [...rows.values()].find((r) => r.ended_at === null);
      const c = active && jsonOf(active).container;
      if (c && ids.has(active.id)) this.setUpFor(pillId, c, c.kind);
      else if (c && !this.held.has(active.id) && this.pills.platform?.(pillId)?.container === c.kind) this.setUpFor(pillId, c);
    });
    for (const t of tell) t();
    return { changes, starts };
  }

  /**
   * The scale has said yes or no to this. Either way they've agreed on it: if it was no, the scale's is different from
   * that, which counts as its change.
   */
  settled(push: KegPush): void {
    const row = this.store.getKegRow(push.id);
    if (!row) return;
    const json = jsonOf(row);
    if (push.how === 'start') {
      json.scale = push.value;
      delete json.toScale;
      this.held.delete(row.id);
    } else if (json.scale) json.scale = withDetails(json.scale, push.value, push.details);
    this.saveRow({ ...row, json: JSON.stringify(json) });
  }

  /** The scale wouldn't start this one: it waits for something to change, or stays with the hub if it's over. */
  notStarted(id: string): void {
    const row = this.store.getKegRow(id);
    if (!row) return;
    if (row.ended_at !== null) this.keepHere(row, (r) => this.saveRow(r));
    else this.held.set(id, 'refused');
  }

  private keepHere(row: KegRow, save: (row: KegRow, was: KegRow) => unknown): void {
    const json = jsonOf(row);
    delete json.toScale;
    this.held.delete(row.id);
    save({ ...row, json: JSON.stringify(json) }, row);
  }

  end(id: string, at?: number, was?: KegSettings): Keg {
    const row = this.store.getKegRow(id);
    if (!row) throw new KegError('Unknown keg', 404);
    if (row.ended_at !== null) throw new KegError('That keg has already been emptied', 409);
    const keg = this.update(id, { endedAt: at ?? this.now() }, was);
    this.log.info({ keg: id }, 'keg emptied');
    return keg;
  }

  delete(id: string): Keg {
    const keg = this.get(id);
    if (!keg) throw new KegError('Unknown keg', 404);
    const { scale, toScale } = jsonOf(this.store.getKegRow(id)!);
    this.store.deleteKeg(id);
    this.held.delete(id);
    if (scale || toScale) this.scales?.kegDeleted(keg.pillId, id);
    this.emit('removed', keg);
    return keg;
  }

  private saveRow(row: KegRow): Keg {
    this.store.saveKeg(row);
    const keg = this.view(row);
    this.emit('keg', keg);
    return keg;
  }

  private view(row: KegRow): Keg {
    const json = jsonOf(row);
    const settings = this.settings(row, json);
    const until = this.startUntil(row);
    const scale = this.pills.kind(row.pill_id) === 'scale';
    const leftG = this.leftIn(row, json);
    const left = leftG !== undefined && settings.container ? levelsOf(leftG, asPlatform(settings.container)) : undefined;
    let startVolume: number | null;
    let startContents: number | null = null;
    if (scale) {
      // On a scale: the heaviest it was soon after kegging up.
      let weight = this.startWeight(row, json) ?? null;
      // (Its scale doesn't know yet, if it's to go by its pours: nothing has been put on.)
      if (weight === null && json.leftG !== null) {
        weight = this.store.maxWeight(row.pill_id, row.kegged_at, until);
        if (weight !== null && this.now() >= until) {
          this.store.saveKeg({ ...row, json: JSON.stringify({ ...json, startWeight: weight } satisfies KegJson) });
        }
      }
      const v = settings.container ? platformLevels(weight, asPlatform(settings.container)) : null;
      startVolume = v?.volume ?? null;
      startContents = v?.contents ?? null;
    } else {
      let distance = json.startDistance ?? null;
      if (distance === null) {
        distance = this.store.minDistance(row.pill_id, row.kegged_at, until);
        // Kept once the window is over, as the readings may be pruned later.
        if (distance !== null && this.now() >= until) {
          this.store.saveKeg({ ...row, json: JSON.stringify({ ...json, startDistance: distance } satisfies KegJson) });
        }
      }
      startVolume = distance === null ? null : (vesselFill(distance, settings.vessel ?? this.pills.vessel(row.pill_id))?.volume ?? null);
    }
    return {
      id: row.id,
      pillId: row.pill_id,
      name: json.name ?? '',
      style: json.style ?? '',
      abv: json.abv ?? null,
      brewId: json.brewId ?? null,
      keggedAt: row.kegged_at,
      endedAt: row.ended_at,
      createdAt: row.created_at,
      startVolume,
      ...(scale ? { startContents, container: settings.container ?? null } : settings.vessel ? { vessel: settings.vessel } : {}),
      ...(left !== undefined
        ? {
            leftVolume: left?.volume ?? null,
            leftContents: left?.contents ?? null,
            ...(json.leftSince ? { leftSince: json.leftSince } : {}),
          }
        : {}),
      ...(this.shared(row, json) && this.owed(row, json) ? { waiting: true } : {}),
    };
  }
}

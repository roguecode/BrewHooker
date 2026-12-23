import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import {
  asPlatform,
  containerOn,
  platformValues,
  vesselFill,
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
import type { MeasuredBy } from './pills.js';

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
  kegOf: (pillId: string) => Keg | null;
  cylinderOf?: (pillId: string) => Keg | null;
  measuredByKeg?: (pillId: string) => ((ts: number) => MeasuredBy | null) | null;
  containerChanged?: (pillId: string) => void;
  filledIn?: (pillId: string, from: number, to: number) => void;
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
  /** What the device was set up for until this was kegged up, if that was neither this keg nor the one before it. */
  before?: KegSettings;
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

const clean = (input: KegInput, base: KegJson): KegJson => ({
  ...base,
  name: (input.name ?? base.name).trim(),
  style: (input.style ?? base.style).trim(),
  abv: input.abv === undefined ? base.abv : input.abv === null ? null : Math.round(input.abv * 100) / 100,
  brewId: input.brewId === undefined ? base.brewId : input.brewId,
});

const jsonOf = (row: KegRow): KegJson => JSON.parse(row.json) as KegJson;
const kindOf = (json: KegSettings): KegKind => json.container?.kind ?? 'keg';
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
  }

  /**
   * Gives kegs saved before they kept the keg they were in the one their device is set up for now, which is what they've
   * been shown by. Those on tap follow the device, which an older version may have changed.
   */
  load(): void {
    this.store.transaction(() => {
      for (const row of this.store.listKegRows()) {
        const json = jsonOf(row);
        if (row.ended_at !== null && (json.container || json.vessel)) continue;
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
    if (row.ended_at !== null && (kept.container || kept.vessel)) return kept;
    return this.current(row.pill_id, json) ?? kept;
  }

  /**
   * What a device's readings were measured by at each time: a keg's own settings from when it was kegged up until the
   * next one was, and the device's as they are now (null) while one's on tap and after the last one was emptied.
   * Readings from before the first go with it. If the device was set up for something else in between (`before`), those
   * go by that.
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
      periods.push({ from: row.kegged_at, by: kept });
      emptied = row.ended_at;
    }
    const last = rows.at(-1)!;
    if (last.ended_at !== null) periods.push({ from: last.ended_at, by: null });
    return (ts) => {
      for (let i = periods.length - 1; i > 0; i--) if (ts >= periods[i]!.from) return periods[i]!.by;
      return periods[0]!.by;
    };
  }

  /** A device's settings changed: the keg on tap goes by them from now on (they were wrong before). */
  private follow(pillId: string): void {
    const row = this.activeRow(pillId);
    if (!row) return;
    const json = jsonOf(row);
    const settings = this.current(pillId, json);
    if (!settings || same({ ...json, ...settings }, json)) return;
    this.saveRow({ ...row, json: JSON.stringify({ ...json, ...settings } satisfies KegJson) });
  }

  /** Readings a scale kept while the hub was away: a keg may have been filled then, after how much went in was settled. */
  private filledIn(pillId: string, from: number, to: number): void {
    for (const row of this.store.listKegRows(pillId)) {
      const json = jsonOf(row);
      const until = this.startUntil(row);
      if (json.startWeight === undefined || from > until || to < row.kegged_at) continue;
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
    const before = this.activeRow(pillId);
    if (before && keggedAt < before.kegged_at) {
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
    if (!container) return this.start(pillId, beer);
    if (this.pills.kind(pillId) === 'laser-level') throw new KegError("A Laser Level's keg is set up in its settings");
    const kind = container.kind;
    // Checked before the scale is told anything.
    this.check(pillId, Math.min(beer.keggedAt ?? this.now(), this.now()), kind);
    const was = this.current(pillId) ?? undefined;
    await this.putOn(pillId, container);
    return this.start(pillId, beer, { kind, name: container.name, was });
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
    if (before) this.saveRow({ ...before, ended_at: keggedAt, json: JSON.stringify(this.kept(before, on.was)) });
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
      delete next.startWeight;
    }
    // Emptied now: it keeps what it was in. Back on tap: it goes by the device's settings again.
    if (row.ended_at === null && endedAt !== null) {
      const { container, vessel } = this.kept(row, was);
      Object.assign(next, container ? { container } : vessel ? { vessel } : {});
    } else if (row.ended_at !== null && endedAt === null) Object.assign(next, this.current(row.pill_id, next) ?? {});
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
    if (container && row.ended_at === null) await this.putOn(row.pill_id, container);
    if (container || vessel) {
      // As it is after that: the platform's settings may have come back with it.
      const now = this.store.getKegRow(id);
      if (!now) throw new KegError('Unknown keg', 404);
      const next = jsonOf(now);
      if (vessel) next.vessel = { ...vessel };
      if (container) {
        const density = container.density ?? next.container?.density ?? this.pills.platform?.(row.pill_id)?.density ?? 1.01;
        next.container = { ...container, name: container.name.trim(), density };
      }
      const keg = this.saveRow({ ...now, json: JSON.stringify(next) });
      if (!Object.keys(rest).length) return keg;
    }
    return this.update(id, rest);
  }

  /**
   * Changes a device's settings for another keg than the one that's on it, which is over: it keeps the settings it had.
   * If the change fails, nothing has.
   */
  async swap<T>(pillId: string, change: () => T | Promise<T>): Promise<T> {
    const was = this.current(pillId) ?? undefined;
    const row = this.activeRow(pillId);
    const result = await change();
    if (row && this.store.getKegRow(row.id)?.ended_at === null) this.end(row.id, undefined, was);
    return result;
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
    this.store.deleteKeg(id);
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
    let startVolume: number | null;
    let startContents: number | null = null;
    if (scale) {
      // On a scale: the heaviest it was soon after kegging up.
      let weight = json.startWeight ?? null;
      if (weight === null) {
        weight = this.store.maxWeight(row.pill_id, row.kegged_at, until);
        if (weight !== null && this.now() >= until) {
          this.store.saveKeg({ ...row, json: JSON.stringify({ ...json, startWeight: weight } satisfies KegJson) });
        }
      }
      const v = settings.container ? platformValues(weight, asPlatform(settings.container)) : null;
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
    };
  }
}

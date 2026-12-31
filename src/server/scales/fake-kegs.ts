import { randomInt, randomUUID } from 'node:crypto';
import { KEG_TYPES } from '@rapthooker/shared';

/** A platform of the pretend scale, as far as kegs go. */
export interface FakeKegPlatform {
  enabled: boolean;
  kind: 'co2' | 'keg' | 'other';
  container: number;
  capacity: number;
  density: number;
}

interface FakeVessel {
  container: number;
  capacity: number;
  density: number;
}

export interface FakeKeg {
  id: string;
  scale: number;
  kind: 'keg' | 'co2';
  name: string;
  style: string;
  abv: number | null;
  /** Epoch s. */
  kegged: number;
  ended: number | null;
  type: string;
  typeId: string;
  vessel: FakeVessel;
  before: FakeVessel;
  startGross: number | null;
  startFinal: boolean;
  endGross: number | null;
  pours: number;
  pouredG: number;
  purgedG: number;
  /** Went without being poured, as far as it knows. */
  otherG: number;
  /** What to times all of these by once it's back on: the platform was calibrated without it. */
  ratio: number;
  lastPour: { t: number; g: number } | null;
}

export interface FakeKegType {
  id: string;
  name: string;
  kind: 'keg' | 'co2';
  empty: number;
  /** ml for a keg, g for a cylinder. */
  holds: number;
}

/** What the kegs need of the scale they're on. */
export interface FakeKegHost {
  platforms: readonly FakeKegPlatform[];
  /** Sets a platform up, without changing what it weighs. */
  setUp(index: number, vessel: FakeVessel): void;
  gross(index: number): number;
  /** Its container has been lifted off. */
  isOff(index: number): boolean;
  /** Whatever was being poured is over: the keg changes. */
  finishPours(index: number): void;
  /** What it logged: [t s, g]. */
  records: readonly (readonly [number, number][])[];
  /** It works out what's left from what's been poured (the "left-by-pours" feature), rather than from the weight. */
  byPours: boolean;
  /** What its log says was poured from a platform, run off to purge the line, or went some other way, since a time (s), g. */
  pouredSince(index: number, from: number): { poured: number; purged: number; other: number };
  /** What to times what it logged at a time (s) by, for how it's been calibrated since. */
  ratio(index: number, t: number): number;
  clockValid: boolean;
  now(): number;
  emit(event: 'keg_up' | 'keg_empty', index: number, at: number, data: Record<string, unknown>): void;
}

const START_WINDOW_S = 6 * 3600;
const MAX_OLD = 100;
const MAX_TYPES = 12;

class Refused extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const same = (a: FakeVessel, b: FakeVessel) => a.container === b.container && a.capacity === b.capacity && a.density === b.density;
const round = (v: number, d: number) => Math.round(v * 10 ** d) / 10 ** d;

/**
 * The pretend scale's kegs and types, by the rules of the firmware's src/kegs.cpp: ids from either side, one on a
 * platform at a time, its settings the platform's while it's on, and a `rev` that goes up by one with each change.
 */
export class FakeKegs {
  readonly on = new Map<number, FakeKeg>();
  old: FakeKeg[] = [];
  types: FakeKegType[] = [];
  private revision = 0;

  constructor(private readonly host: FakeKegHost) {}

  get rev(): string {
    return this.revision.toString(16).padStart(8, '0');
  }

  private bump(): void {
    // From somewhere random the first time, so one that has been reset is never taken for how it was before.
    this.revision = this.revision ? (this.revision + 1) >>> 0 : randomInt(1, 2 ** 31);
  }

  /** A factory reset, or its flash wiped. */
  forget(): void {
    this.on.clear();
    this.old = [];
    this.types = [];
    this.revision = 0;
  }

  private vessel(index: number): FakeVessel {
    const { container, capacity, density } = this.host.platforms[index]!;
    return { container, capacity, density };
  }

  list(index = -1): FakeKeg[] {
    const mine = (k: FakeKeg) => index < 0 || k.scale === index;
    for (const k of this.on.values()) this.findStart(k);
    return [...[...this.on.values()].filter(mine), ...this.old.filter(mine).sort((a, b) => b.kegged - a.kegged)];
  }

  json(k: FakeKeg): Record<string, unknown> {
    const { container, capacity, density } = k.vessel;
    const keg = k.kind === 'keg';
    const amount = (key: string, g: number | null) => ({
      [`${key}_g`]: g === null ? null : round(g, 1),
      ...(keg ? { [`${key}_ml`]: g === null ? null : Math.round(g / density) } : {}),
    });
    const start = k.startGross === null ? null : k.startGross - container;
    const gross = k.ended !== null ? k.endGross : this.host.isOff(k.scale) ? null : this.host.gross(k.scale);
    const weighed = gross === null ? null : gross - container;
    const byPours = keg && this.host.byPours;
    const left = !byPours ? weighed : start === null ? null : Math.max(0, start - k.pouredG - k.purgedG - k.otherG);
    return {
      id: k.id,
      scale: k.scale,
      kind: k.kind,
      name: k.name,
      style: k.style,
      abv: k.abv,
      kegged: k.kegged,
      ended: k.ended,
      type: k.type,
      type_id: k.typeId,
      empty_g: round(container, 2),
      ...amount('capacity', capacity),
      density,
      ...amount('start', start),
      start_final: k.startFinal,
      ...amount('left', left),
      ...(this.host.byPours ? { percent: left === null || !(capacity > 0) ? null : round((left / capacity) * 100, 1) } : {}),
      ...amount('poured', start === null || left === null ? null : Math.max(0, start - left)),
      ...(byPours ? { ...amount('weighed', k.ended === null ? weighed : null), ...amount('other', k.otherG) } : {}),
      ...(keg
        ? {
            pours: k.pours,
            ...amount('pours', k.pouredG),
            ...amount('purged', k.purgedG),
            last_pour: k.lastPour && { t: k.lastPour.t, g: k.lastPour.g, ml: Math.round(k.lastPour.g / density) },
          }
        : {}),
      before: { empty_g: round(k.before.container, 2), capacity_g: k.before.capacity, density: k.before.density },
    };
  }

  brief(index: number): Record<string, unknown> | null {
    const k = this.on.get(index);
    if (!k) return null;
    this.findStart(k);
    const all = this.json(k);
    return Object.fromEntries(
      [
        ...['id', 'name', 'style', 'abv', 'kegged', 'start_g', 'start_ml', 'left_g', 'left_ml', 'percent'],
        ...['poured_g', 'poured_ml', 'pours'],
      ].flatMap((key) => (key in all ? [[key, all[key]]] : [])),
    );
  }

  /** Something was poured from the one that's on (at `at`, s). `another`: not more of the last drink. */
  poured(index: number, g: number, at: number, another: boolean): void {
    const k = this.on.get(index);
    if (!k || at < k.kegged) return;
    k.pouredG += g;
    if (another) {
      k.pours++;
      k.lastPour = { t: at, g: 0 };
    }
    if (k.lastPour) k.lastPour.g += g;
  }

  /** Some was run off to purge the line. */
  purged(index: number, g: number): void {
    const k = this.on.get(index);
    if (k) k.purgedG += g;
  }

  /** Some went without being poured (below 0: it hadn't, after all). */
  gone(index: number, g: number): void {
    const k = this.on.get(index);
    if (k) k.otherG += g;
  }

  /** Beer was put in, after what went in was settled (below 0: less than it said). */
  added(index: number, g: number): void {
    const k = this.on.get(index);
    if (k?.startGross == null) return;
    k.startGross += g;
    this.bump();
  }

  /** It was calibrated: what it logged before, times this, is grams now. So is what's on, once it's there. */
  calibrated(index: number, ratio: number): void {
    const k = this.on.get(index);
    if (!k) return;
    k.ratio *= ratio;
    this.seen(index);
  }

  /** The one that's on is on the platform. */
  seen(index: number): void {
    const k = this.on.get(index);
    if (!k || k.ratio === 1 || this.host.isOff(index)) return;
    const { ratio } = k;
    if (k.startGross !== null) k.startGross *= ratio;
    k.pouredG *= ratio;
    k.purgedG *= ratio;
    k.otherG *= ratio;
    if (k.lastPour) k.lastPour.g *= ratio;
    k.ratio = 1;
    // What it logged so far is in the old grams, so what went in is settled.
    if (k.startGross !== null) k.startFinal = true;
    this.bump();
  }

  /** The fullest it read soon after it was kegged up. */
  private findStart(k: FakeKeg): void {
    if (k.startFinal || !this.host.clockValid) return;
    const end = Math.min(k.kegged + START_WINDOW_S, k.ended ?? Infinity);
    // One that goes by its pours has to be on for that: until it is, what went in isn't known, however long that takes.
    const byPours = k.kind === 'keg' && this.host.byPours;
    const least = byPours ? Math.max(200, k.vessel.container / 2) : -Infinity;
    const there = k.ended === null && !this.host.isOff(k.scale) ? this.host.gross(k.scale) : null;
    const logged = this.host.records[k.scale]!.filter(([t, g]) => t >= k.kegged && t <= end && g >= least).map(
      ([t, g]) => g * this.host.ratio(k.scale, t),
    );
    const now = this.host.now();
    if (now <= end && there !== null) logged.push(there);
    // Or its log doesn't go back that far (it was given back after a reset), and it goes on from what's there now.
    if (!logged.length && there !== null && there >= least) logged.push(there + k.pouredG + k.purgedG + k.otherG);
    if (!logged.length && byPours && k.ended === null) return;
    const was = k.startGross;
    if (logged.length) k.startGross = Math.max(...logged);
    if (now >= end) k.startFinal = true;
    if (k.startFinal || (was === null) !== (k.startGross === null) || Math.abs((k.startGross ?? 0) - (was ?? 0)) >= 10) this.bump();
  }

  // ---- what the hub asks for (each answers the keg, or throws what's wrong)

  /** Runs one of the calls below, for the scale's web server to answer with. */
  answer(run: () => unknown): { status: number; body: Record<string, unknown> } {
    try {
      const got = run();
      return { status: 200, body: { ok: true, ...(got as object) } };
    } catch (err) {
      if (!(err instanceof Refused)) throw err;
      return { status: err.status, body: { ok: false, error: err.message } };
    }
  }

  private keg(k: FakeKeg) {
    return { rev: this.rev, keg: this.json(k) };
  }

  private needClock(): void {
    if (!this.host.clockValid) throw new Refused(409, "The clock isn't set yet, so it can't say when");
  }

  private find(id: unknown): FakeKeg | undefined {
    return [...this.on.values(), ...this.old].find((k) => k.id === id);
  }

  private readTime(b: Record<string, unknown>, key: string, fallback: number): number {
    const v = b[key];
    if (v === undefined || v === null) return fallback;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 1_600_000_000) throw new Refused(400, `${key}: epoch seconds`);
    return v;
  }

  private read(b: Record<string, unknown>, k: FakeKeg): void {
    const text = (key: string, most: number, was: string) => {
      if (!(key in b)) return was;
      if (b[key] !== null && typeof b[key] !== 'string') throw new Refused(400, `${key} should be text`);
      const s = String(b[key] ?? '').trim();
      if (s.length > most) throw new Refused(400, `${key}: up to ${most} characters`);
      return s;
    };
    const number = (key: string, lo: number, hi: number, was: number) => {
      const v = b[key];
      if (v === undefined || v === null) return was;
      if (typeof v !== 'number' || !(v >= lo && v <= hi)) throw new Refused(400, `${key} should be ${lo} to ${hi}`);
      return v;
    };
    k.name = text('name', 60, k.name);
    k.style = text('style', 60, k.style);
    if ('abv' in b) k.abv = b.abv === null ? null : round(number('abv', 0, 30, 0), 2);
    const v = { ...k.vessel };
    const keg = k.kind === 'keg';
    let holds = keg ? v.capacity / v.density : v.capacity;
    if (keg) v.density = number('density', 0.5, 2, v.density);
    if ('type_id' in b) {
      const id = String(b.type_id ?? '');
      const own = this.types.find((t) => t.id === id);
      const built = KEG_TYPES.find((t) => t.id === id);
      const t =
        own ?? (built && { ...built, empty: built.emptyG, holds: built.capacityL !== null ? built.capacityL * 1000 : built.capacityG! });
      if (!id) Object.assign(k, { typeId: '', type: '' });
      else if (t) {
        if (t.kind !== k.kind) throw new Refused(400, `type_id: that's a type of ${t.kind === 'keg' ? 'keg' : 'cylinder'}`);
        if (t.empty === null && b.empty_g == null) throw new Refused(400, "empty_g: that type's empty weight isn't known");
        Object.assign(k, { typeId: id, type: t.name });
        if (t.empty !== null) v.container = t.empty;
        holds = t.holds;
      } else if (b.empty_g == null) throw new Refused(400, "type_id: there's no such type");
      else k.typeId = id;
    }
    k.type = text('type', 60, k.type);
    v.container = number('empty_g', 0, 500_000, v.container);
    if (b.capacity_g != null) holds = keg ? number('capacity_g', 0, 500_000, 0) / v.density : number('capacity_g', 0, 500_000, 0);
    if (keg) holds = number('capacity_ml', 0, 500_000, holds);
    v.capacity = round(keg ? holds * v.density : holds, 1);
    k.vessel = v;
  }

  /** One kegged up a while ago (or at another time than was thought): what's been poured since is in the log. */
  private countPours(k: FakeKeg): void {
    const { poured, purged, other } = this.host.pouredSince(k.scale, k.kegged);
    Object.assign(k, { pouredG: poured, purgedG: purged, otherG: other });
  }

  /** Ends the one on a platform: into the old ones. */
  private retire(index: number, at: number): FakeKeg {
    const k = this.on.get(index)!;
    this.host.finishPours(index);
    this.findStart(k);
    Object.assign(k, { ended: at, startFinal: true, endGross: this.host.gross(index) });
    this.on.delete(index);
    if (this.old.length >= MAX_OLD) {
      const oldest = Math.min(...this.old.map((o) => o.ended!));
      this.old.splice(
        this.old.findIndex((o) => o.ended === oldest),
        1,
      );
    }
    this.old.push(k);
    this.bump();
    return k;
  }

  private save(k: FakeKeg): void {
    if (!same(k.vessel, this.vessel(k.scale))) this.host.setUp(k.scale, k.vessel);
  }

  start(b: Record<string, unknown>) {
    this.needClock();
    const now = this.host.now();
    if (b.id != null && !/^[\w-]{1,40}$/.test(String(b.id))) throw new Refused(400, 'id: up to 40 letters, digits, - or _');
    const had = b.id == null ? undefined : this.find(b.id);
    if (had) return this.keg(had);
    const s = typeof b.scale === 'number' ? b.scale : -1;
    const p = this.host.platforms[s];
    if (!p?.enabled) throw new Refused(400, "scale: one that's turned on, 0-3");
    if (p.kind === 'other') throw new Refused(409, 'Set the platform to a keg or a CO2 cylinder first');
    const k: FakeKeg = {
      id: b.id == null ? randomUUID() : String(b.id),
      scale: s,
      kind: p.kind,
      name: '',
      style: '',
      abv: null,
      kegged: now,
      ended: null,
      type: '',
      typeId: '',
      vessel: this.vessel(s),
      before: this.vessel(s),
      startGross: null,
      startFinal: false,
      endGross: null,
      pours: 0,
      pouredG: 0,
      purgedG: 0,
      otherG: 0,
      ratio: 1,
      lastPour: null,
    };
    this.read(b, k);
    k.kegged = Math.min(now, this.readTime(b, 'kegged', now));
    const before = this.on.get(s);
    const after = (o: FakeKeg) => new Refused(409, `${o.name || 'Another'} was kegged up after that: pick a later time`);
    if (before && k.kegged <= before.kegged) throw after(before);
    for (const o of this.old) {
      if (o.scale !== s || o.ended! <= k.kegged) continue;
      if (o.kegged >= k.kegged) throw after(o);
      o.ended = k.kegged;
    }
    this.host.finishPours(s);
    const last = before ? this.retire(s, k.kegged) : null;
    this.on.set(s, k);
    this.save(k);
    if (k.kegged < now) this.countPours(k);
    this.findStart(k);
    this.bump();
    if (last) this.host.emit('keg_empty', s, last.ended!, { keg: this.json(last), replaced: true });
    this.host.emit('keg_up', s, k.kegged, { keg: this.json(k) });
    return this.keg(k);
  }

  change(b: Record<string, unknown>) {
    this.needClock();
    const now = this.host.now();
    const had = this.find(b.id);
    if (!had) throw new Refused(404, "There's no such keg");
    const k = structuredClone(had);
    this.read(b, k);
    k.kegged = this.readTime(b, 'kegged', k.kegged);
    if ('ended' in b) k.ended = b.ended === null ? null : Math.min(now, this.readTime(b, 'ended', now));
    if (k.kegged > now) throw new Refused(400, "kegged: it can't be in the future");
    if (k.ended !== null && k.ended < k.kegged) throw new Refused(400, 'ended: it has to end after it was kegged up');
    for (const o of [...this.on.values(), ...this.old]) {
      if (o.scale !== k.scale || o.id === k.id) continue;
      if (k.kegged < (o.ended ?? Infinity) && o.kegged < (k.ended ?? Infinity)) {
        throw new Refused(409, `${o.name || 'Another one'} was on the platform then`);
      }
    }
    if (had.ended !== null && k.ended === null) {
      const p = this.host.platforms[k.scale]!;
      if (!p.enabled || p.kind !== k.kind) throw new Refused(409, 'Its platform weighs something else now');
    }
    if (k.kegged !== had.kegged) {
      Object.assign(k, { startGross: null, startFinal: false });
      if (k.ended === null) this.countPours(k);
    }
    const ends = had.ended === null && k.ended !== null ? k.ended : null;
    this.old = this.old.filter((o) => o.id !== k.id);
    if (had.ended !== null && k.ended !== null) this.old.push(k);
    else {
      this.on.set(k.scale, { ...k, ended: null });
      this.save(k);
    }
    this.findStart(k);
    this.bump();
    if (ends !== null) this.host.emit('keg_empty', k.scale, ends, { keg: this.json(this.retire(k.scale, ends)) });
    return this.keg(this.find(k.id)!);
  }

  end(b: Record<string, unknown>) {
    this.needClock();
    const k = this.find(b.id);
    if (!k) throw new Refused(404, "There's no such keg");
    if (k.ended !== null) throw new Refused(409, 'That one has ended already');
    const at = Math.min(this.host.now(), this.readTime(b, 'at', this.host.now()));
    if (at < k.kegged) throw new Refused(400, 'at: it has to end after it was kegged up');
    const ended = this.retire(k.scale, at);
    this.host.emit('keg_empty', k.scale, at, { keg: this.json(ended) });
    return this.keg(ended);
  }

  delete(b: Record<string, unknown>) {
    const k = this.find(b.id);
    if (!k) throw new Refused(404, "There's no such keg");
    if (k.ended === null) this.on.delete(k.scale);
    this.old = this.old.filter((o) => o.id !== k.id);
    this.bump();
    return { msg: 'Deleted' };
  }

  /** The platforms' settings changed: the keg that's on has them too, and is over if its platform weighs something else. */
  settingsChanged(): void {
    for (const [index, k] of [...this.on]) {
      const p = this.host.platforms[index]!;
      if (p.kind !== k.kind) {
        const ended = this.retire(index, Math.max(this.host.now(), k.kegged));
        this.host.emit('keg_empty', index, ended.ended!, { keg: this.json(ended) });
      } else if (!same(this.vessel(index), k.vessel)) {
        k.vessel = this.vessel(index);
        this.bump();
      }
    }
  }

  // ---- types

  typeJson(t: FakeKegType, builtIn = false) {
    return {
      id: t.id,
      name: t.name,
      kind: t.kind,
      empty_g: t.empty as number | null,
      [t.kind === 'keg' ? 'capacity_ml' : 'capacity_g']: t.holds,
      built_in: builtIn,
    };
  }

  typeList() {
    const built = KEG_TYPES.map((t) => ({
      ...this.typeJson(
        { id: t.id, name: t.name, kind: t.kind, empty: 0, holds: t.capacityL !== null ? Math.round(t.capacityL * 1000) : t.capacityG! },
        true,
      ),
      empty_g: t.emptyG,
    }));
    return { types: [...this.types.map((t) => this.typeJson(t)), ...built] };
  }

  saveType(b: Record<string, unknown>) {
    if (KEG_TYPES.some((t) => t.id === b.id)) throw new Refused(409, "That's a built-in one: add your own");
    const had = this.types.find((t) => t.id === b.id);
    const kind = (b.kind ?? had?.kind ?? 'keg') as 'keg' | 'co2';
    const t: FakeKegType = {
      id: had?.id ?? (b.id == null ? randomUUID() : String(b.id)),
      name: String(b.name ?? had?.name ?? '').trim(),
      kind,
      empty: Number(b.empty_g ?? had?.empty ?? NaN),
      holds: Number(b[kind === 'keg' ? 'capacity_ml' : 'capacity_g'] ?? had?.holds ?? NaN),
    };
    if (!t.name || t.name.length > 40) throw new Refused(400, 'name: give it a name');
    if (Number.isNaN(t.empty)) throw new Refused(400, 'empty_g: say what it weighs empty');
    if (Number.isNaN(t.holds)) throw new Refused(400, 'capacity: say how much it holds');
    if (this.types.some((x) => x.id !== t.id && x.kind === t.kind && x.name === t.name)) {
      throw new Refused(409, "There's one called that already");
    }
    if (!had && this.types.length >= MAX_TYPES) throw new Refused(409, `That's ${MAX_TYPES} types already: delete one first`);
    this.types = had ? this.types.map((x) => (x.id === t.id ? t : x)) : [...this.types, t];
    return { type: this.typeJson(t) };
  }

  deleteType(b: Record<string, unknown>) {
    if (!this.types.some((t) => t.id === b.id)) throw new Refused(404, "There's no such type of yours");
    this.types = this.types.filter((t) => t.id !== b.id);
    return { msg: 'Deleted' };
  }
}

import type { KegKind, KegType } from '@rapthooker/shared';
import type { ScaleKeg, ScaleKegType } from './client.js';

/**
 * Keeping the hub's kegs and types level with a scale's own (firmware with the "kegs" and "keg-types" features). Both
 * sides can change them, and neither may hear from the other for a while, so the hub remembers how each was when they
 * last agreed: what's different from that on one side goes to the other. Where both changed the same thing, the scale's
 * is kept.
 */

/** What both sides keep about a keg, as both would have it. */
export interface SharedKeg {
  name: string;
  style: string;
  abv: number | null;
  /** Epoch s, as the scale has them. */
  kegged: number;
  ended: number | null;
  /** What it's in: the type's name, empty weight, how much it holds (g) and the beer's density. */
  type: string;
  emptyG: number;
  capacityG: number;
  density: number;
}

/** What can be changed on its own. The keg it's in goes together. */
export type KegDetail = 'name' | 'style' | 'abv' | 'kegged' | 'ended' | 'container';
const DETAILS: readonly KegDetail[] = ['name', 'style', 'abv', 'kegged', 'ended', 'container'];

/** Something to ask of the scale about a keg: to start it, or change these details of it to what they are in `value`. */
export interface KegPush {
  id: string;
  how: 'start' | 'change';
  kind: KegKind;
  details: readonly KegDetail[];
  body: Record<string, unknown>;
  value: SharedKeg;
}

/** Text as the scale keeps it: up to 60 characters. */
const text = (s: string): string => [...s.replace(/[\n\r\t]/g, ' ').trim()].slice(0, 60).join('');
const near = (a: number, b: number, by: number): boolean => Math.abs(a - b) <= by;

export const sharedOf = (k: ScaleKeg): SharedKeg => ({
  name: k.name ?? '',
  style: k.style ?? '',
  abv: k.abv ?? null,
  kegged: k.kegged,
  ended: k.ended ?? null,
  type: k.type ?? '',
  emptyG: k.empty_g,
  capacityG: k.capacity_g,
  density: k.density ?? 1.01,
});

/** A hub's keg the way the scale would have it. */
export const asShared = (k: Omit<SharedKeg, 'kegged' | 'ended'> & { keggedAt: number; endedAt: number | null }): SharedKeg => ({
  name: text(k.name),
  style: text(k.style),
  abv: k.abv === null ? null : Math.round(k.abv * 100) / 100,
  kegged: Math.floor(k.keggedAt / 1000),
  ended: k.endedAt === null ? null : Math.floor(k.endedAt / 1000),
  type: text(k.type),
  emptyG: k.emptyG,
  capacityG: k.capacityG,
  density: k.density,
});

const sameDetail = (what: KegDetail, a: SharedKeg, b: SharedKeg): boolean => {
  switch (what) {
    case 'container':
      // The scale keeps them as 32-bit numbers.
      return (
        a.type === b.type && near(a.emptyG, b.emptyG, 0.15) && near(a.capacityG, b.capacityG, 0.15) && near(a.density, b.density, 6e-4)
      );
    case 'abv':
      return a.abv === b.abv || (a.abv !== null && b.abv !== null && near(a.abv, b.abv, 0.005));
    default:
      return a[what] === b[what];
  }
};

/** What's different between two copies of a keg. */
export const differences = (a: SharedKeg, b: SharedKeg): KegDetail[] => DETAILS.filter((d) => !sameDetail(d, a, b));

const take = (into: SharedKeg, from: SharedKeg, what: KegDetail): SharedKeg =>
  what === 'container'
    ? { ...into, type: from.type, emptyG: from.emptyG, capacityG: from.capacityG, density: from.density }
    : { ...into, [what]: from[what] };

/** A keg with these details as another copy has them. */
export const withDetails = (into: SharedKeg, from: SharedKeg, details: readonly KegDetail[]): SharedKeg =>
  details.reduce((k, what) => take(k, from, what), into);

/**
 * What a scale has for a keg the hub ended while it couldn't say so, if the scale's platform was then set up for the
 * `next` one: the scale took that for a change to this keg, still being on there. It's as it was when they last agreed.
 */
export function beforeNext(scale: SharedKeg, hub: SharedKeg, base: SharedKeg, next: readonly SharedKeg[]): SharedKeg {
  if (hub.ended === null || scale.ended !== null || sameDetail('container', scale, base)) return scale;
  const weighs = (k: SharedKeg) => sameDetail('container', { ...k, type: scale.type }, scale);
  return next.some(weighs) ? take(scale, base, 'container') : scale;
}

/**
 * A keg both sides have, put together from what each changed since they agreed (`base`; null if they never have: then
 * the scale's is kept). `send` is what the scale is still to be told.
 */
export function mergeKeg(hub: SharedKeg, base: SharedKeg | null, scale: SharedKeg): { value: SharedKeg; send: KegDetail[] } {
  let value = scale;
  const send: KegDetail[] = [];
  for (const what of differences(hub, scale)) {
    if (!base || !sameDetail(what, scale, base)) continue;
    value = take(value, hub, what);
    send.push(what);
  }
  return { value, send };
}

/** Nobody has said what it's in yet: a platform that was never set up. */
const unset = (k: SharedKeg): boolean => k.emptyG === 0 && k.capacityG === 0;

const container = (k: SharedKeg, kind: KegKind) => ({
  // Not one of the scale's types: what the hub says it is.
  type_id: '',
  type: k.type,
  empty_g: k.emptyG,
  capacity_g: k.capacityG,
  ...(kind === 'keg' ? { density: k.density } : {}),
});

export const startPush = (id: string, scale: number, kind: KegKind, value: SharedKeg): KegPush => ({
  id,
  how: 'start',
  kind,
  details: DETAILS,
  // Without one, it's in what the scale is set up for.
  body: {
    ...{ id, scale, name: value.name, style: value.style, abv: value.abv, kegged: value.kegged },
    ...(unset(value) ? {} : container(value, kind)),
  },
  value: { ...value, ended: null },
});

export const changePush = (id: string, kind: KegKind, value: SharedKeg, send: readonly KegDetail[]): KegPush => ({
  id,
  how: 'change',
  kind,
  details: send,
  body: Object.assign({ id }, ...send.map((d) => (d === 'container' ? container(value, kind) : { [d]: value[d] }))) as Record<
    string,
    unknown
  >,
  value,
});

const isTime = (d: KegDetail): boolean => d === 'kegged' || d === 'ended';

/** A change the scale wouldn't have, a detail at a time (its times together), so one of them needn't take the rest with it. */
export function inParts(push: KegPush): KegPush[] {
  const { id, kind, value, details } = push;
  const parts = [details.filter(isTime), ...details.filter((d) => !isTime(d)).map((d) => [d])].filter((p) => p.length);
  return parts.length > 1 ? parts.map((p) => changePush(id, kind, value, p)) : [push];
}

const DAY_S = 86_400;

/**
 * Whether a keg the hub has and one the scale has, which don't know of each other, are the same beer kegged up on both:
 * within a day, under the same name (or one without).
 */
export const sameBeer = (hub: SharedKeg, scale: SharedKeg): boolean =>
  Math.abs(hub.kegged - scale.kegged) <= DAY_S &&
  (!hub.name || !scale.name || hub.name.localeCompare(scale.name, undefined, { sensitivity: 'accent' }) === 0);

/** The scale's copy of a beer kegged up on both, with what it doesn't say filled in from the hub's. */
export const fillIn = (scale: SharedKeg, hub: SharedKeg): SharedKeg => ({
  ...scale,
  name: scale.name || hub.name,
  style: scale.style || hub.style,
  abv: scale.abv ?? hub.abv,
  type: scale.type || (near(scale.emptyG, hub.emptyG, 0.15) ? hub.type : ''),
});

/** Changes to a scale's kegs the hub could have missed and still know them for the same ones. */
const MAX_CHANGES = 1_000_000;

/**
 * Whether the scale's kegs are still the ones that had `before` as their `rev`. It goes up by one with each change, and
 * starts somewhere at random (or at 0, with none) on a scale that has lost them all.
 */
export function followsRev(before: string | null, now: string): boolean {
  if (before === null || !/^[0-9a-f]{8}$/i.test(before) || !/^[0-9a-f]{8}$/i.test(now)) return false;
  if (before === now) return true;
  return parseInt(now, 16) !== 0 && (parseInt(now, 16) - parseInt(before, 16)) >>> 0 < MAX_CHANGES;
}

// ---- types of keg and cylinder

/** What both sides keep about a type of one's own. `holds`: ml for a keg, g for a cylinder. */
export interface SharedType {
  kind: KegKind;
  name: string;
  emptyG: number | null;
  holds: number;
}

export const sharedType = (t: KegType): SharedType => ({
  kind: t.kind,
  name: t.name.trim().slice(0, 40),
  emptyG: t.emptyG,
  holds: Math.round(t.kind === 'keg' ? (t.capacityL ?? 0) * 1000 : (t.capacityG ?? 0)),
});

export const typeOf = (t: ScaleKegType): SharedType => ({
  kind: t.kind,
  name: t.name,
  emptyG: t.empty_g,
  holds: Math.round((t.kind === 'keg' ? t.capacity_ml : t.capacity_g) ?? 0),
});

const sameType = (a: SharedType, b: SharedType): boolean =>
  a.kind === b.kind &&
  a.name === b.name &&
  a.holds === b.holds &&
  (a.emptyG === b.emptyG || (a.emptyG !== null && b.emptyG !== null && near(a.emptyG, b.emptyG, 0.15)));

export interface TypePlan {
  /** For the hub: types to save (with these ids), and ones to delete. */
  hub: { put: Map<string, SharedType>; remove: string[] };
  scale: { put: Map<string, SharedType>; remove: string[] };
}

/**
 * What it takes for the hub and a scale to have the same types of one's own. `base` is how they last agreed (null for a
 * scale that's new to the hub: then the hub's are kept where both have one). The scale can't have one without an empty
 * weight, so those stay with the hub.
 */
export function planTypes(
  hub: ReadonlyMap<string, SharedType>,
  base: ReadonlyMap<string, SharedType> | null,
  theirs: readonly ScaleKegType[],
): TypePlan {
  const plan: TypePlan = { hub: { put: new Map(), remove: [] }, scale: { put: new Map(), remove: [] } };
  const scale = new Map(theirs.filter((t) => !t.built_in).map((t) => [t.id, typeOf(t)]));
  const give = (id: string, t: SharedType) => t.emptyG !== null && plan.scale.put.set(id, t);
  const paired = new Set<string>();
  for (const [id, t] of scale) {
    const mine = hub.get(id);
    const was = base?.get(id);
    if (mine) {
      if (sameType(mine, t)) continue;
      // Both changed it: the scale's. Changed here only, or never agreed on: the hub's.
      if (was && !sameType(t, was)) plan.hub.put.set(id, t);
      else give(id, mine);
    } else if (was) plan.scale.remove.push(id);
    else {
      const twin = [...hub].find(
        ([other, m]) =>
          !scale.has(other) && !paired.has(other) && m.kind === t.kind && m.name.toLowerCase() === t.name.trim().toLowerCase(),
      );
      if (!twin) {
        plan.hub.put.set(id, t);
        continue;
      }
      // The same one, added on both: the hub's, with the scale's empty weight if it has none.
      paired.add(twin[0]);
      plan.scale.remove.push(id);
      if (twin[1].emptyG === null) plan.hub.put.set(twin[0], { ...twin[1], emptyG: t.emptyG });
      give(twin[0], { ...twin[1], emptyG: twin[1].emptyG ?? t.emptyG });
    }
  }
  for (const [id, t] of hub) {
    if (scale.has(id) || paired.has(id)) continue;
    if (base?.has(id)) plan.hub.remove.push(id);
    else give(id, t);
  }
  return plan;
}

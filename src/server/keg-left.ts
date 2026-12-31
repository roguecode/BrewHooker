/**
 * What was left over time in a keg on a scale that goes by its pours. The scale says what's left now: what was left before
 * that is worked out from what its log says went out since.
 */

/**
 * What a scale only logs, and the hub keeps for this but never lists: beer that went without being poured ("gone"), beer
 * put in long after kegging up ("added"), and a calibration that changed what the grams logged before it are ("calibrate").
 */
export const LOG_KINDS = ['gone', 'added', 'calibrate'] as const;
export type LogKind = (typeof LOG_KINDS)[number];

export const isLogKind = (kind: unknown): kind is LogKind => (LOG_KINDS as readonly unknown[]).includes(kind);

/** The events that say what was in a keg, and when it was put down. */
export const FLOW_KINDS: readonly string[] = ['pour', 'placed', ...LOG_KINDS];

/** Firmware from before it went by the pours could take a keg settling, just after it was put down, for a pour this small. */
export const SETTLING_MS = 60_000;
const SETTLING_G = 150;

/** What a scale says went in can be this far (g) from what a calibration or added beer makes it, and still be that. */
const SAME_START_G = 5;

export interface KegFlow {
  /**
   * What went out (g, poured or gone) and what was put in later, oldest first, in the grams of the last calibration. Either
   * can be below 0, to undo an earlier one.
   */
  steps: { at: number; out: number; added: number }[];
  /** What to times grams logged at a time by to have them in those too. */
  ratio: (ts: number) => number;
  /** With a Settled to go by: that brought up to now, if what's happened since explains what the scale says now. */
  settled: { at: number; weight: number } | null;
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** What a calibration makes of the grams logged before it: nothing, if it's too far out to be one. */
const ratioOf = (data: Record<string, unknown>): number => (num(data.ratio) > 0.5 && num(data.ratio) < 2 ? num(data.ratio) : 1);

/**
 * What a scale said a keg weighed when it was kegged up (g), once that was settled, and what it says `now`. The keg was on
 * for the calibrations up to `at` (ms) that are known of.
 */
export interface Settled {
  at: number;
  weight: number;
  now: number;
  /** It's on now, so the last calibration was for it too unless `now` says it wasn't. */
  on: boolean;
}

/**
 * What a scale's events (FLOW_KINDS) say of the keg that was on from `from` until `to` (ms).
 *
 * A calibration only counts for a keg once that's back on the platform: not for one that was off then and never came back.
 * `calibrated`: the scale changes what went in to the new grams then, so that says which did. Or all of them, or those from
 * before the last time anything went in or out of it.
 */
export function flowOf(
  events: readonly { at: number; kind: string; json: string }[],
  from: number,
  to: number,
  calibrated: Settled | 'all' | 'used' = 'used',
): KegFlow {
  const parsed = events
    .map(({ at, kind, json }) => {
      const data = JSON.parse(json) as Record<string, unknown>;
      // A pour is told of once it's over, but was from when it began.
      return { at: kind === 'pour' && num(data.started) ? num(data.started) * 1000 : at, kind, data };
    })
    .sort((a, b) => a.at - b.at);
  const placed = parsed.filter((e) => e.kind === 'placed');
  const settling = (at: number, g: number) => g < SETTLING_G && placed.some((p) => at >= p.at && at - p.at < SETTLING_MS);
  const said = parsed.filter((e) => e.at >= from && e.at < to);
  const raw = said.flatMap(({ at, kind, data }) => {
    const g = num(data.g);
    // (`grams_at`: the scale had been calibrated by when it worked this out, s.)
    const grams = Math.max(at, num(data.grams_at) * 1000);
    if (kind === 'added') return [{ at, grams, out: 0, added: g }];
    if (kind === 'gone') return [{ at, grams, out: g, added: 0 }];
    if (kind !== 'pour') return [];
    const out = (data.top_up !== true && settling(at, g) ? 0 : g) + num(data.purged_g);
    return out ? [{ at, grams, out, added: 0 }] : [];
  });
  const all = said.flatMap(({ at, kind, data }) => (kind === 'calibrate' && ratioOf(data) !== 1 ? [{ at, by: ratioOf(data) }] : []));
  const by = (cals: typeof all) => (ts: number) => cals.reduce((r, c) => (ts < c.at ? r * c.by : r), 1);
  const upTo = (ts: number) => all.filter((c) => c.at <= ts).length;
  let used = all.length;
  let settled: KegFlow['settled'] = null;
  if (calibrated === 'used') used = upTo(raw.reduce((t, s) => Math.max(t, s.grams), -Infinity));
  else if (calibrated !== 'all') {
    // As many of the ones since as make what it said then what it says now, with what was put in later.
    const { at, weight, now, on } = calibrated;
    const first = upTo(at);
    const later = raw.filter((s) => s.added && s.at > at);
    const off = (n: number) => {
      const ratio = by(all.slice(first, n));
      return Math.abs(weight * ratio(at) + later.reduce((g, s) => g + s.added * ratio(s.grams), 0) - now);
    };
    used = first;
    for (let n = first + 1; n <= all.length; n++) if (off(n) < off(used)) used = n;
    // It can change for another reason: something that had rested on the keg all along was taken off.
    const explained = off(used) < SAME_START_G;
    if (!explained && on) used = all.length;
    if (explained || on || first === all.length) {
      settled = { at: Math.max(at, ...all.slice(first, used).map((c) => c.at), ...later.map((s) => s.at)), weight: now };
    }
  }
  const ratio = by(all.slice(0, used));
  return { steps: raw.map((s) => ({ at: s.at, out: s.out * ratio(s.grams), added: s.added * ratio(s.grams) })), ratio, settled };
}

/** g that went out of a keg from a time on (or at all), as far as is known. */
export const wentOut = ({ steps }: KegFlow, from = -Infinity): number => steps.reduce((g, s) => (s.at >= from ? g + s.out : g), 0);

/** g that was put in a keg from a time on, after what went in was settled. */
export const addedTo = ({ steps }: KegFlow, from: number): number => steps.reduce((g, s) => (s.at >= from ? g + s.added : g), 0);

/**
 * g left at each time: what's left now (`left`), and what went out since then. So it always ends at what the scale says,
 * and a pour that's only heard of later puts right what's before it. `start`: what went in, with what was put in later.
 * `again`: the scale lost the keg and has gone on since `at` from what it weighed then (`start`), so what was left before
 * that is what went in, less what had gone by then.
 */
export function leftOver(
  flow: KegFlow,
  start: number | null,
  left: number | null,
  again: { at: number; start: number } | null = null,
): (ts: number) => number | null {
  const { steps } = flow;
  // With nothing left, more may have gone out than was in it: then it goes by what went in. So it does if nobody knows.
  const from = again ? again.start : start;
  const end = left !== null && left > 0 ? left : from === null ? left : Math.min(left ?? Infinity, from - wentOut(flow, again?.at));
  if (end === null) return () => null;
  const total = { out: wentOut(flow), added: addedTo(flow, -Infinity) };
  let out = 0;
  let added = 0;
  // What had gone out, and been put in, once each was over.
  const by = steps.map((s) => ({ at: s.at, out: (out += s.out), added: (added += s.added) }));
  const until = (ts: number) => {
    let lo = 0;
    for (let hi = by.length; lo < hi;) {
      const mid = (lo + hi) >> 1;
      if (by[mid]!.at > ts) hi = mid;
      else lo = mid + 1;
    }
    return by[lo - 1] ?? { out: 0, added: 0 };
  };
  return (ts) => {
    const then = until(ts);
    // Never more than went in, less what wasn't in yet.
    const most = (start ?? Infinity) - (total.added - then.added);
    if (again && start !== null && ts < again.at) return Math.max(0, most - then.out);
    return Math.min(most, end + (total.out - then.out) - (total.added - then.added));
  };
}

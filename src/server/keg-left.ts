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

/** The events that say what was in a keg. */
export const FLOW_KINDS: readonly string[] = ['pour', ...LOG_KINDS];

export interface KegFlow {
  /** What went out (g, poured or gone) or was put in (less than 0), oldest first, in the grams of the last calibration. */
  steps: { at: number; g: number }[];
  /** What to times grams logged at a time by to have them in those too. */
  ratio: (ts: number) => number;
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** What a scale's events (FLOW_KINDS) say of the keg that was on from `from` until `to` (ms). */
export function flowOf(events: readonly { at: number; kind: string; json: string }[], from: number, to: number): KegFlow {
  const said = events
    .map(({ at, kind, json }) => {
      const data = JSON.parse(json) as Record<string, unknown>;
      // A pour is told of once it's over, but was from when it began.
      return { at: kind === 'pour' && num(data.started) ? num(data.started) * 1000 : at, kind, data };
    })
    .filter((e) => e.at >= from && e.at < to)
    .sort((a, b) => a.at - b.at);
  const calibrated = said.flatMap(({ at, kind, data }) =>
    kind === 'calibrate' && num(data.ratio) > 0 ? [{ at, by: num(data.ratio) }] : [],
  );
  const ratio = (ts: number) => calibrated.reduce((r, c) => (ts < c.at ? r * c.by : r), 1);
  const steps = said.flatMap(({ at, kind, data }) => {
    if (kind === 'calibrate') return [];
    const g = kind === 'added' ? -num(data.g) : num(data.g) + (kind === 'pour' ? num(data.purged_g) : 0);
    return [{ at, g: g * ratio(at) }];
  });
  return { steps, ratio };
}

/** g that went out of a keg, as far as is known. */
export const wentOut = ({ steps }: KegFlow): number => steps.reduce((sum, s) => sum + Math.max(0, s.g), 0);

/**
 * g left at each time: what's left now (`left`), and what went out since then. So it always ends at what the scale says,
 * and a pour that's only heard of later puts right what's before it. `start`: what went in, with what was put in later.
 */
export function leftOver(flow: KegFlow, start: number | null, left: number | null): (ts: number) => number | null {
  // With nothing left, more may have gone out than was in it: then it goes by what went in. So it does if nobody knows.
  const end = left !== null && left > 0 ? left : start === null ? left : Math.min(left ?? Infinity, start - wentOut(flow));
  if (end === null) return () => null;
  let after = 0;
  let added = 0;
  const since = [...flow.steps]
    .reverse()
    .map(({ at, g }) => ({ at, after: (after += g), added: (added += Math.max(0, -g)) }))
    .reverse();
  return (ts) => {
    let lo = 0;
    for (let hi = since.length; lo < hi;) {
      const mid = (lo + hi) >> 1;
      if (since[mid]!.at > ts) hi = mid;
      else lo = mid + 1;
    }
    const then = since[lo];
    // Never more than went in, less what wasn't in yet.
    return Math.min((start ?? Infinity) - (then?.added ?? 0), end + (then?.after ?? 0));
  };
}

/**
 * A chart's points for the board's own screen (main/ui_chart.c draws them): a device's history as the web app's
 * Sparkline (src/web/app/components/Sparkline.tsx) scales it, in the screen's few slices of time.
 */

/** A slice with no reading worth drawing: the line goes on to the next. */
export const CHART_SKIP = -1;
/** A slice where the device was quiet (the history has a gap): the line breaks. */
export const CHART_GAP = -2;

export interface SeriesOptions {
  from: number;
  to: number;
  /** Slices of time, each the average of its readings. */
  points: number;
  /** Room above and below the line, as a part of the height (the Sparkline's padding). */
  pad: number;
  /** The smallest span shown, so a flat line's noise isn't blown up. */
  minSpan: number;
  /** Readings to leave out without breaking the line (History.implausible: the pill wasn't floating). */
  skip?: readonly (boolean | null)[];
}

/**
 * Each slice from 0 (the bottom) to 1000 (the top), or CHART_SKIP or CHART_GAP. Empty when there's less than two
 * slices to draw a line through.
 */
export function chartSeries(ts: readonly number[], values: readonly (number | null | undefined)[], o: SeriesOptions): number[] {
  const step = (o.to - o.from) / o.points;
  if (!(step > 0)) return [];
  const sums = new Array<number>(o.points).fill(0);
  const counts = new Array<number>(o.points).fill(0);
  const gaps = new Array<boolean>(o.points).fill(false);
  for (let i = 0; i < ts.length; i++) {
    const t = ts[i]!;
    if (t < o.from || t >= o.to) continue;
    const k = Math.min(o.points - 1, Math.floor((t - o.from) / step));
    const v = values[i];
    if (v === null || v === undefined || !Number.isFinite(v)) {
      gaps[k] = true;
      continue;
    }
    if (o.skip?.[i] === true) continue;
    sums[k]! += v;
    counts[k]!++;
  }
  const avg = sums.map((s, k) => (counts[k] ? s / counts[k]! : null));
  let min = Infinity;
  let max = -Infinity;
  let n = 0;
  for (const v of avg) {
    if (v === null) continue;
    min = Math.min(min, v);
    max = Math.max(max, v);
    n++;
  }
  if (n < 2) return [];
  const span = Math.max(o.minSpan, 1e-6);
  if (max - min < span) {
    const mid = (min + max) / 2;
    min = mid - span / 2;
    max = mid + span / 2;
  }
  return avg.map((v, k) =>
    v === null ? (gaps[k] ? CHART_GAP : CHART_SKIP) : Math.round(1000 * (o.pad + ((1 - 2 * o.pad) * (v - min)) / (max - min))),
  );
}

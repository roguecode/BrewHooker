import type { History, TimeWindow } from '@rapthooker/shared';
import { t, tk } from '../i18n';

export type { TimeWindow } from '@rapthooker/shared';

export interface HistoryRange extends TimeWindow {
  /** Follows new readings as they arrive. */
  live: boolean;
}

const MIN = 60_000;
const H = 60 * MIN;
const D = 24 * H;

/** The narrowest the chart zooms in. */
export const MIN_SPAN_MS = 15 * MIN;

// Zooming and panning

/** Keeps a window inside the bounds and at least `minSpan` wide (or as wide as the bounds when they're narrower). */
export function clampWindow(win: TimeWindow, bounds: TimeWindow, minSpan = MIN_SPAN_MS): TimeWindow {
  const boundSpan = Math.max(0, bounds.to - bounds.from);
  const span = Math.min(Math.max(win.to - win.from, Math.min(minSpan, boundSpan)), boundSpan);
  let from = win.to - win.from < span ? (win.from + win.to) / 2 - span / 2 : win.from;
  from = Math.min(Math.max(from, bounds.from), bounds.to - span);
  return { from, to: from + span };
}

/** Zooms by `factor` (below 1 zooms in) keeping `anchor` (a time) where it is on screen. */
export function zoomWindow(win: TimeWindow, anchor: number, factor: number, bounds: TimeWindow, minSpan = MIN_SPAN_MS): TimeWindow {
  const span = win.to - win.from;
  const boundSpan = Math.max(0, bounds.to - bounds.from);
  const frac = span > 0 ? Math.min(1, Math.max(0, (anchor - win.from) / span)) : 0.5;
  const next = Math.min(boundSpan, Math.max(span * factor, Math.min(minSpan, boundSpan)));
  const from = anchor - frac * next;
  return clampWindow({ from, to: from + next }, bounds, minSpan);
}

/** Moves the window by `delta` ms, stopping at the bounds. */
export function panWindow(win: TimeWindow, delta: number, bounds: TimeWindow): TimeWindow {
  return clampWindow({ from: win.from + delta, to: win.to + delta }, bounds, 0);
}

/**
 * The window for a two-finger pinch: the time under the fingers' midpoint at the start stays under their midpoint, and
 * the span scales with the distance between them. Positions are CSS px from the plot's left edge.
 */
export function pinchWindow(
  start: TimeWindow,
  startPx: [number, number],
  nowPx: [number, number],
  plotWidth: number,
  bounds: TimeWindow,
  minSpan = MIN_SPAN_MS,
): TimeWindow {
  const span = start.to - start.from;
  const w = Math.max(1, plotWidth);
  // Fingers almost on top of each other (or one above the other) would make huge jumps.
  const d0 = Math.max(Math.abs(startPx[1] - startPx[0]), 24);
  const d1 = Math.max(Math.abs(nowPx[1] - nowPx[0]), 24);
  const c0 = (startPx[0] + startPx[1]) / 2;
  const c1 = (nowPx[0] + nowPx[1]) / 2;
  const anchor = start.from + (c0 / w) * span;
  const boundSpan = Math.max(0, bounds.to - bounds.from);
  const next = Math.min(boundSpan, Math.max((span * d0) / d1, Math.min(minSpan, boundSpan)));
  const from = anchor - (c1 / w) * next;
  return clampWindow({ from, to: from + next }, bounds, minSpan);
}

/** The window for a drag-selection across the plot (CSS px from the plot's left edge). */
export function windowFromSelection(
  win: TimeWindow,
  left: number,
  width: number,
  plotWidth: number,
  bounds: TimeWindow,
  minSpan = MIN_SPAN_MS,
): TimeWindow {
  const span = win.to - win.from;
  const w = Math.max(1, plotWidth);
  const from = win.from + (left / w) * span;
  const to = win.from + ((left + width) / w) * span;
  return clampWindow({ from, to }, bounds, minSpan);
}

/** Drags one end of the window (the overview strip's handles). */
export function resizeWindow(start: TimeWindow, edge: 'from' | 'to', delta: number, bounds: TimeWindow, minSpan = MIN_SPAN_MS): TimeWindow {
  const min = Math.min(minSpan, Math.max(0, bounds.to - bounds.from));
  if (edge === 'from') {
    const from = Math.min(Math.max(bounds.from, start.from + delta), start.to - min);
    return { from, to: start.to };
  }
  const to = Math.max(Math.min(bounds.to, start.to + delta), start.from + min);
  return { from: start.from, to };
}

/** True when the window shows less than the whole range. */
export const isZoomed = (win: TimeWindow, bounds: TimeWindow): boolean => win.to - win.from < (bounds.to - bounds.from) * 0.995;

/** A view of a range just excluded with some of the readings either side (as much again), or null for everything. */
export function contextWindow(range: TimeWindow, bounds: TimeWindow): TimeWindow | null {
  const span = range.to - range.from;
  const next = clampWindow({ from: range.from - span, to: range.to + span }, bounds);
  return isZoomed(next, bounds) ? next : null;
}

// Ranges

export type RangePreset = '6h' | '24h' | '3d' | '7d' | '14d' | '30d' | 'brew' | 'keg' | 'all' | 'custom';

/** Labels and titles are English (marked with tk): show them with t(). */
export const RANGE_PRESETS: { id: Exclude<RangePreset, 'custom'>; label: string; title: string; ms: number }[] = [
  // i18n: short button labels: 6 hours, 24 hours, 3 days... (H is hours, D is days)
  { id: '6h', label: tk('6H'), title: tk('Last 6 hours'), ms: 6 * H },
  { id: '24h', label: tk('24H'), title: tk('Last 24 hours'), ms: D },
  { id: '3d', label: tk('3D'), title: tk('Last 3 days'), ms: 3 * D },
  { id: '7d', label: tk('7D'), title: tk('Last 7 days'), ms: 7 * D },
  { id: '14d', label: tk('14D'), title: tk('Last 14 days'), ms: 14 * D },
  { id: '30d', label: tk('30D'), title: tk('Last 30 days'), ms: 30 * D },
  // i18n: "Brew" is a noun: the time the brew has been running
  { id: 'brew', label: tk('Brew'), title: tk('Since the brew started'), ms: 0 },
  // i18n: the time since the beer under a keg level was kegged
  { id: 'keg', label: tk('Kegged'), title: tk('Since it was kegged'), ms: 0 },
  { id: 'all', label: tk('All'), title: tk('Everything recorded'), ms: 0 },
];

export interface RangeContext {
  now: number;
  /** The first reading (or when the pill was added). */
  firstAt: number;
  brewStart?: number | null;
  brewEnd?: number | null;
  /** When the beer under a Laser Level was kegged up. */
  kegStart?: number | null;
  custom?: TimeWindow | null;
}

/** The history to fetch for a preset. Ranges that run to now follow new readings. */
export function presetRange(preset: RangePreset, ctx: RangeContext): HistoryRange {
  const { now } = ctx;
  if (preset === 'custom' && ctx.custom && Math.min(ctx.custom.to, now) > ctx.custom.from) {
    return { from: ctx.custom.from, to: Math.min(ctx.custom.to, now), live: ctx.custom.to >= now - MIN };
  }
  if (preset === 'brew' && ctx.brewStart) {
    const end = ctx.brewEnd ?? null;
    return { from: ctx.brewStart, to: end ?? now, live: end === null };
  }
  // Never from before it (that was another beer): for its first hour the rest is still to come.
  if (preset === 'keg' && ctx.kegStart) return { from: ctx.kegStart, to: Math.max(now, ctx.kegStart + H), live: true };
  const fixed = RANGE_PRESETS.find((p) => p.id === preset && p.ms > 0);
  if (fixed) return { from: now - fixed.ms, to: now, live: true };
  return { from: Math.min(ctx.firstAt, now - H), to: now, live: true };
}

/** Checks a custom range typed into two datetime-local inputs: the range, or what's wrong with it. */
export function checkCustomRange(fromText: string, toText: string, now: number): TimeWindow | string {
  const from = fromText ? new Date(fromText).getTime() : NaN;
  const to = toText ? new Date(toText).getTime() : NaN;
  if (!Number.isFinite(from) || !Number.isFinite(to)) return t('Pick a start and an end');
  if (from >= to) return t('The start has to be before the end');
  if (from >= now) return t('The start is in the future');
  if (to - from < MIN_SPAN_MS) return t('Pick at least 15 minutes');
  return { from, to };
}

// Two-level history: the whole range, plus a closer look at the zoomed-in part

const STEPS = [MIN, 5 * MIN, 15 * MIN, 30 * MIN, H, 2 * H, 3 * H, 6 * H, 12 * H, D, 2 * D, 4 * D, 7 * D, 14 * D, 28 * D];

/**
 * The range to fetch in more detail for a zoomed-in view, or null when the whole-range history is detailed enough
 * (it has every reading, or the view shows most of it). Padded and snapped to a grid so small pans don't refetch.
 */
export function detailRange(view: TimeWindow | null, bounds: TimeWindow, overviewBucketMs: number, live: boolean): HistoryRange | null {
  if (!view || overviewBucketMs <= 0) return null;
  const span = view.to - view.from;
  if (span <= 0 || span >= (bounds.to - bounds.from) * 0.6) return null;
  const q = STEPS.find((s) => s >= span / 4) ?? STEPS[STEPS.length - 1]!;
  const from = Math.max(Math.floor(bounds.from / MIN) * MIN, Math.floor((view.from - span / 2) / q) * q);
  const to = Math.ceil((view.to + span / 2) / q) * q;
  // Past the end of the range, keep the snapped end (it doesn't move as readings arrive) and follow new readings.
  return to >= bounds.to ? { from, to, live } : { from, to, live: false };
}

type Column = Exclude<keyof History, 'pillId' | 'from' | 'to' | 'bucketMs' | 'ts'>;
// As an object, so leaving one out doesn't compile.
const COLUMNS = Object.keys({
  gravity: 1,
  temperature: 1,
  velocity: 1,
  battery: 1,
  rssi: 1,
  tilt: 1,
  distance: 1,
  pressure: 1,
  weight: 1,
  volume: 1,
  contents: 1,
  weighed: 1,
  weighedVolume: 1,
  byPours: 1,
  implausible: 1,
  pillGravity: 1,
  pillVelocity: 1,
} satisfies Record<Column, 1>) as Column[];

/** The whole-range history with the detailed part swapped in where it covers. */
export function mergeHistory(base: History | null, detail: History | null): History | null {
  if (!base || !detail) return base ?? detail;
  const lo = Math.min(detail.from, detail.ts[0] ?? Infinity);
  const hi = Math.max(detail.to, detail.ts[detail.ts.length - 1] ?? -Infinity);
  let a = 0;
  while (a < base.ts.length && base.ts[a]! < lo) a++;
  let b = a;
  while (b < base.ts.length && base.ts[b]! <= hi) b++;
  const out: History = {
    ...base,
    from: Math.min(base.from, detail.from),
    to: Math.max(base.to, detail.to),
    bucketMs: Math.min(base.bucketMs, detail.bucketMs),
    ts: [...base.ts.slice(0, a), ...detail.ts, ...base.ts.slice(b)],
  };
  // A stretch with nothing that goes by its pours has none of this said: what's in it is by weight.
  const { weighed = detail.contents, weighedVolume = detail.volume } = detail;
  const zoomed: History = base.byPours ? { ...detail, weighed, weighedVolume } : detail;
  for (const c of COLUMNS) {
    const x = base[c] as unknown[] | undefined;
    const y = zoomed[c] as unknown[] | undefined;
    if (!x && !y) continue;
    const pad = (arr: unknown[] | undefined, n: number) => arr ?? new Array<null>(n).fill(null);
    (out as unknown as Record<string, unknown[]>)[c] = [
      ...pad(x, base.ts.length).slice(0, a),
      ...pad(y, detail.ts.length),
      ...pad(x, base.ts.length).slice(b),
    ];
  }
  return out;
}

// What's left in kegs that go by their pours

/** Whether everything on a chart goes by its pours, to draw as steps: a weight, or a cylinder's gas, goes smoothly. */
export const allByPours = (byPours: History['byPours']): boolean => byPours?.includes(true) === true && !byPours.includes(false);

/** Smooths what's left in kegs, apart from where it goes by the pours: there's nothing to smooth in that. */
export function smoothLeft(
  ts: readonly number[],
  values: readonly (number | null | undefined)[],
  byPours: History['byPours'],
  ms: number,
): (number | null | undefined)[] {
  if (!byPours) return smoothColumn(ts, values, ms);
  const smoothed = smoothColumn(
    ts,
    values.map((v, i) => (byPours[i] ? null : v)),
    ms,
  );
  return values.map((v, i) => (byPours[i] ? v : smoothed[i]));
}

// Implausible readings

export interface GravitySplit<T> {
  /** Plausible values; implausible ones are `undefined` so the line joins its neighbours (a `null` breaks the line). */
  main: (T | null | undefined)[];
  /** Only the implausible values, pulled into the plausible range so they don't squash the chart. */
  faded: (number | null)[];
  /** The implausible values as they were. */
  fadedRaw: (number | null)[];
  any: boolean;
}

/** Splits gravity into the line to draw and the readings where the pill didn't look like it was floating. */
export function splitImplausible(values: (number | null)[], implausible: (boolean | null)[] | undefined): GravitySplit<number> {
  const n = values.length;
  const main: (number | null | undefined)[] = new Array(n);
  const faded: (number | null)[] = new Array<number | null>(n).fill(null);
  const fadedRaw: (number | null)[] = new Array<number | null>(n).fill(null);
  let lo = Infinity;
  let hi = -Infinity;
  let any = false;
  for (let i = 0; i < n; i++) {
    const v = values[i] ?? null;
    if (v !== null && implausible?.[i] === true) {
      main[i] = undefined;
      fadedRaw[i] = v;
      any = true;
    } else {
      main[i] = v;
      if (v !== null) {
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
    }
  }
  if (any) {
    const clampable = lo <= hi;
    for (let i = 0; i < n; i++) {
      const v = fadedRaw[i];
      if (v !== null && v !== undefined) faded[i] = clampable ? Math.min(hi, Math.max(lo, v)) : v;
    }
  }
  return { main, faded, fadedRaw, any };
}

/** Removes the values at implausible readings without breaking the line. */
export function skipImplausible<T>(values: (T | null)[], implausible: (boolean | null)[] | undefined): (T | null | undefined)[] {
  if (!implausible) return values;
  return values.map((v, i) => (implausible[i] === true && v !== null ? undefined : v));
}

/** Index of the first of the (sorted) times at or after `t` (`after`: strictly after). */
function firstFrom(ts: readonly number[], t: number, after = false): number {
  let lo = 0;
  let hi = ts.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (ts[mid]! < t || (after && ts[mid] === t)) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// Smoothing for the eye

/** How wide a moving average each step of the chart's smoothing draws the lines with (step 0: the readings as they are). */
export const SMOOTHING_STEPS_MS: readonly number[] = [0, 15 * MIN, 30 * MIN, H, 2 * H, 4 * H, 8 * H, 16 * H];

/**
 * Smooths a line for drawing: each value becomes a straight line fitted through the values within half `windowMs`
 * either side of it, read off at its own time (a local linear fit). In the middle of a run that's a moving average;
 * near the ends, where the window has only one side, it still follows a steady trend instead of leaning or going raw.
 * A null breaks a run (a gap stays a gap); undefined values (left out of the line) are skipped and stay undefined.
 */
export function smoothColumn(
  ts: readonly number[],
  values: ArrayLike<number | null | undefined>,
  windowMs: number,
): (number | null | undefined)[] {
  const out: (number | null | undefined)[] = Array.from(values);
  if (!(windowMs > 0)) return out;
  const half = windowMs / 2;
  for (let start = 0; start < out.length;) {
    if (values[start] === null) {
      start++;
      continue;
    }
    let end = start;
    while (end < out.length && values[end] !== null) end++;
    const at: number[] = [];
    for (let i = start; i < end; i++) {
      const v = values[i];
      if (typeof v === 'number' && Number.isFinite(v)) at.push(i);
    }
    const t = at.map((i) => ts[i]!);
    // Running sums of x (hours into the run), y, x² and xy, for a least-squares line over any stretch of them.
    const x = t.map((v) => (v - (t[0] ?? 0)) / H);
    const sx = [0];
    const sy = [0];
    const sxx = [0];
    const sxy = [0];
    at.forEach((i, k) => {
      const y = values[i] as number;
      sx.push(sx[k]! + x[k]!);
      sy.push(sy[k]! + y);
      sxx.push(sxx[k]! + x[k]! * x[k]!);
      sxy.push(sxy[k]! + x[k]! * y);
    });
    at.forEach((i, k) => {
      const a = firstFrom(t, t[k]! - half);
      const b = firstFrom(t, t[k]! + half, true);
      const n = b - a;
      const mx = (sx[b]! - sx[a]!) / n;
      const my = (sy[b]! - sy[a]!) / n;
      const vx = (sxx[b]! - sxx[a]!) / n - mx * mx;
      const cxy = (sxy[b]! - sxy[a]!) / n - mx * my;
      out[i] = vx > 1e-12 ? my + (cxy / vx) * (x[k]! - mx) : my;
    });
    start = end;
  }
  return out;
}

// Labels and the exported image

/**
 * Steps between an axis's ticks when its labels have `decimals` decimals: 1, 2, 2.5 and 5 times powers of ten, none
 * finer than the labels can show (which would label two ticks the same).
 */
export function axisIncrs(decimals: number): number[] {
  const out: number[] = [];
  for (let e = -decimals; e <= 6; e++) {
    for (const m of [1, 2, 2.5, 5]) {
      const step = Number((m * 10 ** e).toFixed(Math.max(0, decimals + 2)));
      if (Number(step.toFixed(Math.max(0, decimals))) === step) out.push(step);
    }
  }
  return out;
}

/** The decimals an axis's labels need for its step: 2.5 needs one, 0.25 two, and 5 none. */
export function stepDecimals(step: number): number {
  let d = 0;
  while (d < 4 && Math.abs(Number(step.toFixed(d)) - step) > step * 1e-6) d++;
  return d;
}

/**
 * Rows for labels along the x axis so they don't overlap: each label goes in the first row where it fits, or -1 when
 * there's no room. Boxes must be sorted by x.
 */
export function stackLabels(boxes: { x: number; width: number }[], rows: number, gap = 4): number[] {
  const ends = new Array<number>(Math.max(0, rows)).fill(-Infinity);
  return boxes.map((b) => {
    for (let r = 0; r < ends.length; r++) {
      if (b.x >= ends[r]! + gap) {
        ends[r] = b.x + b.width;
        return r;
      }
    }
    return -1;
  });
}

/**
 * Where to draw a mark's vertical line, in canvas px on a pixel's centre: at `x`, but kept a line's width inside the
 * plot, so a mark right at its edge (an alert that has just gone off, at the end of the chart) isn't clipped away.
 */
export function markLineX(x: number, left: number, width: number, lineWidth = 1): number {
  const first = Math.ceil(left);
  const last = Math.max(first, Math.floor(left + width) - Math.ceil(lineWidth));
  return Math.min(Math.max(Math.round(x), first), last) + 0.5;
}

export interface TipArea {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/**
 * Where a w × h tooltip goes for the pointer at (x, y): beside it, to the right or to the left when there's no room,
 * level with it and inside `area`. When neither side has room (a narrow phone), it goes above the pointer, or below.
 */
export function placeTip(x: number, y: number, w: number, h: number, area: TipArea, gap = 16): { left: number; top: number } {
  const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(v, hi));
  const level = clamp(y - h / 2, area.top, area.bottom - h);
  if (x + gap + w <= area.right) return { left: x + gap, top: level };
  if (x - gap - w >= area.left) return { left: x - gap - w, top: level };
  const left = clamp(x - w / 2, area.left, area.right - w);
  const above = y - gap - h;
  return { left, top: above >= area.top ? above : clamp(y + gap, area.top, area.bottom - h) };
}

/**
 * How tall a chart's plot is (CSS px). On a page set wider than standard (`grow`, for big and ultrawide screens) a chart
 * gets taller as it gets wider, keeping the shape it has on a standard page, as far as fits on the screen.
 */
export function plotHeight(opts: {
  width: number;
  viewport: { width: number; height: number };
  compact?: boolean;
  grow?: boolean;
}): number {
  if (opts.compact) return 180;
  if (opts.viewport.width < 640) return 260;
  if (!opts.grow) return 360;
  return Math.max(360, Math.min(Math.round(opts.width * 0.3), Math.round(opts.viewport.height * 0.6)));
}

/** Lays items out left to right, wrapping onto new rows. */
export function flowLayout(widths: number[], maxWidth: number, gap: number): { x: number; row: number }[] {
  let x = 0;
  let row = 0;
  return widths.map((w) => {
    if (x > 0 && x + w > maxWidth) {
      x = 0;
      row++;
    }
    const at = { x, row };
    x += w + gap;
    return at;
  });
}

export interface PngLayout {
  width: number;
  height: number;
  pad: number;
  titleY: number;
  subtitleY: number;
  plot: { x: number; y: number };
  legend: { x: number; y: number }[];
  footerY: number;
}

/** Where everything goes in the exported image (device px). */
export function pngLayout(opts: { plotWidth: number; plotHeight: number; scale: number; legendWidths: number[] }): PngLayout {
  const s = opts.scale;
  const pad = Math.round(18 * s);
  const titleH = Math.round(50 * s);
  const rowH = Math.round(20 * s);
  const width = opts.plotWidth + pad * 2;
  const flow = flowLayout(opts.legendWidths, opts.plotWidth, Math.round(16 * s));
  const rows = flow.length ? flow[flow.length - 1]!.row + 1 : 0;
  const plotY = pad + titleH;
  const legendY = plotY + opts.plotHeight + Math.round(12 * s);
  const footerY = legendY + rows * rowH + Math.round(8 * s);
  return {
    width,
    height: footerY + Math.round(16 * s) + pad,
    pad,
    titleY: pad + Math.round(18 * s),
    subtitleY: pad + Math.round(38 * s),
    plot: { x: pad, y: plotY },
    legend: flow.map((f) => ({ x: pad + f.x, y: legendY + f.row * rowH + Math.round(10 * s) })),
    footerY: footerY + Math.round(8 * s),
  };
}

/** "<pill>-<date>.png", safe for any file system. */
export function pngFileName(name: string, at: number): string {
  const slug =
    name
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'chart';
  const d = new Date(at);
  const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return `${slug}-${date}.png`;
}

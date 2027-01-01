import {
  useEffect,
  useId,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type Ref,
} from 'react';
import uPlot, { type AlignedData, type Options, type Range, type Series } from 'uplot';
import 'uplot/dist/uPlot.min.css';
import './Chart.css';
import {
  bridgeAt,
  DEFAULT_VESSEL,
  excludeColumn,
  mergeWindows,
  vesselFill,
  type Bridge,
  type ChartExclusion,
  type History,
  type Vessel,
} from '@rapthooker/shared';
import { scaleOf, useUnits, type VolumeScale } from '../units';
import { useTheme } from '../theme';
import { dateTime, fixed, timeOnly } from '../format';
import { t, tk } from '../i18n';
import { Icon } from './Icon';
import { ChartTip, type ChartTipHandle, type ChartTipRow } from './ChartTip';
import { keepTappedValues } from './tapCursor';
import { spansIn, type ChartAnnotation } from './annotations';
import {
  axisIncrs,
  clampWindow,
  fitLabel,
  isZoomed,
  markLineX,
  MIN_SPAN_MS,
  panWindow,
  pinchWindow,
  plotHeight,
  skipImplausible,
  smoothColumn,
  spanLanes,
  splitImplausible,
  stackLabels,
  windowFromSelection,
  zoomWindow,
  type TimeWindow,
} from './chartMath';
import { exportChartPng, type PngLegendItem } from './pngExport';
import { currentPageWidth } from '../pageWidth';

export type { ChartAnnotation } from './annotations';
export type { TimeWindow } from './chartMath';

export type SeriesKey = 'gravity' | 'temperature' | 'velocity' | 'battery' | 'rssi' | 'tilt' | 'volume' | 'pressure';

/** Labels are English (marked with tk): show them with t(). */
export const SERIES: { key: SeriesKey; label: string; color: string }[] = [
  { key: 'gravity', label: tk('Gravity'), color: '--series-gravity' },
  { key: 'volume', label: tk('Volume'), color: '--series-gravity' },
  { key: 'pressure', label: tk('Pressure'), color: '--series-gravity' },
  { key: 'temperature', label: tk('Temperature'), color: '--series-temp' },
  { key: 'velocity', label: tk('Velocity'), color: '--series-velocity' },
  { key: 'battery', label: tk('Battery'), color: '--series-battery' },
  { key: 'rssi', label: tk('Signal'), color: '--series-rssi' },
  { key: 'tilt', label: tk('Tilt'), color: '--series-tilt' },
];

/** What `ref` gives you. */
export interface ChartHandle {
  /** Downloads the chart, with a title and its legend, as a PNG. */
  exportPng: (opts: { title: string; subtitle?: string; fileName: string }) => Promise<void>;
}

export interface ChartProps {
  history: History | null;
  series: SeriesKey[];
  /** The visible window, Unix ms. */
  from: number;
  to: number;
  /**
   * How far the user can zoom out and pan. When given, the parent zooms on the client: `onZoom` is called continuously
   * while pinching or dragging. Without it, zooming stays inside from–to and `onZoom` is called once a gesture ends
   * (suits a parent that fetches the zoomed range).
   */
  bounds?: TimeWindow;
  gravityColor?: string;
  /** Called with the new visible window when the user zooms or pans. Zooming is off without it. */
  onZoom?: (from: number, to: number) => void;
  /** Double-click, double-tap, 0 or Escape. Defaults to onZoom(bounds) when `bounds` is given. */
  onResetZoom?: () => void;
  /** Smaller, no legend, no zooming. */
  compact?: boolean;
  /** Draws the target final gravity as a dashed line. */
  targetFg?: number | null;
  /** Draws the original gravity as a dotted line. */
  og?: number | null;
  /** Dashed vertical lines with small labels (brew events...). */
  annotations?: ChartAnnotation[];
  /** Names annotations that lasted a while in bars above the plot, rather than in labels on it. */
  titleBars?: boolean;
  /**
   * Smooths the lines as drawn: a moving average over this many ms, centred on each reading (0: the readings as they
   * are). Only the drawing changes; the legend still shows the readings.
   */
  smoothMs?: number;
  /** Ranges left out: their readings are hidden, and a curve from the readings either side is drawn instead. */
  exclusions?: ChartExclusion[];
  /** Lets the user put an excluded range back, from its label on the chart. */
  onRemoveExclusion?: (exclusion: ChartExclusion) => void;
  /** For screen readers, e.g. "History of Pill 1". */
  label?: string;
  /** The keg under a RAPT Laser Level, to chart how much is in it (the volume series). */
  vessel?: Vessel;
  /** The unit the volume is shown in (litres by default). */
  volumeScale?: VolumeScale;
  /** The temperature line's name when it isn't just "Temperature" (a Pressure Controller's own). */
  temperatureLabel?: string;
  ref?: Ref<ChartHandle>;
}

type ColKey = SeriesKey | 'pillGravity' | 'pillVelocity' | 'implausible';

interface Col {
  key: ColKey;
  values: (number | null | undefined)[];
  /** Values to show in the legend when `values` were moved (implausible readings pulled into range). */
  raw?: (number | null)[];
  /** The readings as they are, for the legend, when `values` are smoothed. */
  actual?: (number | null | undefined)[];
  /** Curves standing in for the readings in excluded ranges. */
  bridges?: Bridge[];
}

/** An excluded range's label on the chart, CSS px within the chart. */
interface BandLabel {
  id: string;
  /** Middle of the visible part of the range. */
  x: number;
  /** The label's top (`below` false: it sits at the top of the plot) or bottom edge. */
  y: number;
  narrow: boolean;
  below: boolean;
}

/** Lines with curves through excluded ranges; the pill's own values (dotted, for comparison) just break there. */
const BRIDGED: ReadonlySet<ColKey> = new Set<ColKey>([
  'gravity',
  'temperature',
  'velocity',
  'battery',
  'rssi',
  'tilt',
  'volume',
  'pressure',
]);

/** A title bar's lane above the plot, CSS px (the bar and the space under it). */
const TITLE_LANE = 19;
const TITLE_BAR = 16;
const MAX_TITLE_LANES = 3;
/** Something shorter than this on screen (CSS px) can still be pointed at as if it were this wide. */
const MIN_SPAN_HIT = 14;
/** The mouse events a browser makes up after a tap. */
const TAP_MOUSE = ['mousemove', 'mousedown', 'click'] as const;

const cssVar = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim() || '#a78bfa';

/** A canvas colour from any CSS colour, including var(--name). */
function resolveColor(c: string | undefined, fallback: string): string {
  if (!c) return fallback;
  const v = /^var\((--[\w-]+)\)$/.exec(c.trim());
  if (v) return cssVar(v[1]!);
  if (c.startsWith('--')) return cssVar(c);
  return c;
}

function alpha(color: string, a: number): string {
  const hex = /^#([0-9a-f]{6})$/i.exec(color);
  if (!hex) return color;
  const n = parseInt(hex[1]!, 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
}

const heightFor = (width: number, compact: boolean) =>
  plotHeight({
    width,
    viewport: { width: window.innerWidth, height: window.innerHeight },
    compact,
    grow: currentPageWidth() !== 'standard',
  });
const sameWindow = (a: TimeWindow, b: TimeWindow) => Math.abs(a.from - b.from) < 1 && Math.abs(a.to - b.to) < 1;
const finite = (v: number | null | undefined): v is number => v !== null && v !== undefined && Number.isFinite(v);

/** Pads a scale's range, with a smallest span so sensor noise on a flat line isn't blown up. */
function padRange(min: number | null, max: number | null, pad: number, minSpan: number, fallback: [number, number]): [number, number] {
  if (!finite(min) || !finite(max)) return fallback;
  let lo = min;
  let hi = max;
  if (hi - lo < minSpan) {
    const mid = (lo + hi) / 2;
    lo = mid - minSpan / 2;
    hi = mid + minSpan / 2;
  }
  const p = (hi - lo) * pad;
  return [lo - p, hi + p];
}

/** "<start> to <end>", without the day again when it ends on the same one. */
const rangeText = (from: number, to: number) =>
  t('{from} to {to}', {
    from: dateTime(from),
    to: new Date(from).toDateString() === new Date(to).toDateString() ? timeOnly(to) : dateTime(to),
  });

function MinusIcon() {
  return (
    <svg
      width={15}
      height={15}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M5 12h14" />
    </svg>
  );
}

/**
 * A pill's history (uPlot). Pointing at it, or tapping, shows the values there beside the pointer. Drag across it (mouse
 * or one finger) to zoom in, pinch or Ctrl+wheel to zoom, double-click or double-tap to show it all. Readings where the
 * pill didn't look like it was floating are faded dots, left out of the line.
 */
export function Chart({
  history,
  series,
  from,
  to,
  bounds,
  gravityColor,
  onZoom,
  onResetZoom,
  compact = false,
  targetFg,
  og,
  annotations,
  titleBars = false,
  smoothMs = 0,
  exclusions,
  onRemoveExclusion,
  label = t('Chart'),
  vessel = DEFAULT_VESSEL,
  volumeScale,
  temperatureLabel,
  ref,
}: ChartProps) {
  const wrap = useRef<HTMLDivElement | null>(null);
  const box = useRef<HTMLDivElement | null>(null);
  const plot = useRef<uPlot | null>(null);
  const tip = useRef<ChartTipHandle | null>(null);
  const legendItems = useRef<PngLegendItem[]>([]);
  const ignoreSelect = useRef(true);
  const commitRef = useRef<((win: TimeWindow) => void) | null>(null);
  const resetRef = useRef<() => void>(() => {});
  const hintId = useId();
  const u = useUnits();
  const [bandLabels, setBandLabels] = useState<BandLabel[]>([]);
  const [openBand, setOpenBand] = useState<string | null>(null);
  /** Excluded ranges shown in full (shaded, with their label): pointed at, tapped, focused or open. */
  const [hot, setHot] = useState<string[]>([]);
  const zoomable = !compact && onZoom !== undefined;
  const vScale = volumeScale ?? scaleOf('l');
  const perLitre = vScale.perLitre;
  /** A volume (already in the unit shown) as text with its unit. */
  const volumeText = (v: number, decimals: number) => vScale.amount(Number(v.toFixed(decimals)), fixed(v, decimals));

  const active = useMemo(() => SERIES.filter((s) => series.includes(s.key)).map((s) => s.key), [series]);

  // Live updates bring a new pill (and array) with every reading: only a change to the ranges counts.
  const exclusionKey = (exclusions ?? []).map((e) => `${e.id}:${e.from}-${e.to}`).join(',');
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const excluded = useMemo(() => [...(exclusions ?? [])].sort((a, b) => a.from - b.from), [exclusionKey]);

  const cols = useMemo<Col[]>(() => {
    const h = history;
    if (!h) return active.map((key) => ({ key, values: [] }));
    const out: Col[] = [];
    const g = (v: number | null) => (v === null ? null : u.gravityValue(v));
    for (const key of active) {
      switch (key) {
        case 'gravity': {
          const split = splitImplausible(h.gravity.map(g), h.implausible);
          out.push({ key, values: split.main });
          if (h.pillGravity) out.push({ key: 'pillGravity', values: skipImplausible(h.pillGravity.map(g), h.implausible) });
          if (split.any) out.push({ key: 'implausible', values: split.faded, raw: split.fadedRaw });
          break;
        }
        case 'temperature':
          out.push({ key, values: h.temperature.map((v) => (v === null ? null : u.tempValue(v))) });
          break;
        case 'volume': {
          const fill = (d: number | null) => vesselFill(d, vessel)?.volume;
          out.push({ key, values: (h.distance ?? h.ts.map(() => null)).map((d) => (fill(d) == null ? null : fill(d)! * perLitre)) });
          break;
        }
        case 'pressure':
          out.push({ key, values: (h.pressure ?? h.ts.map(() => null)).map((v) => (v === null ? null : u.pressureValue(v))) });
          break;
        case 'velocity':
          out.push({ key, values: skipImplausible(h.velocity, h.implausible) });
          if (h.pillVelocity) out.push({ key: 'pillVelocity', values: h.pillVelocity });
          break;
        default:
          out.push({ key, values: h[key] });
      }
    }
    // Excluded readings go first, so they neither show nor smear into their neighbours when smoothed; the curves
    // through them are worked out from the lines as drawn.
    const windows = mergeWindows(excluded);
    const smoothing = smoothMs > 0;
    if (windows.length === 0 && !smoothing) return out;
    return out.map((c) => {
      let values = c.values;
      let raw = c.raw;
      if (windows.length) {
        const r = excludeColumn(h.ts, values, windows, false);
        values = r.values;
        raw = raw?.map((v, i) => (r.hidden[i] ? null : v));
      }
      const smooth = smoothing && c.key !== 'implausible';
      const actual = smooth ? values : undefined;
      if (smooth) values = smoothColumn(h.ts, values, smoothMs);
      const bridges = windows.length && BRIDGED.has(c.key) ? excludeColumn(h.ts, values, windows).bridges : [];
      return { ...c, values, raw, actual, bridges: bridges.length ? bridges : undefined };
    });
  }, [history, active, u, excluded, smoothMs, vessel, perLitre]);

  const data = useMemo<AlignedData>(
    () => [history ? history.ts.map((t) => t / 1000) : [], ...cols.map((c) => c.values)] as AlignedData,
    [history, cols],
  );
  const hasData = (history?.ts.length ?? 0) > 0;
  const hasG = active.includes('gravity');
  // Lanes come from the whole range, not what's in view, so the plot keeps its height while zooming.
  const spans = titleBars && !compact ? spansIn(annotations ?? [], bounds ?? { from, to }) : [];
  const lanes = spanLanes(
    spans.map((a) => ({ from: a.ts, to: a.endTs })),
    MAX_TITLE_LANES,
  );
  const titles = spans.flatMap((a, i) => (lanes[i]! < 0 ? [] : [{ a, lane: lanes[i]! }]));
  const fadedAuto = useMemo(
    () => cols.some((c) => c.key === 'implausible') && !cols.find((c) => c.key === 'gravity')?.values.some(finite),
    [cols],
  );

  // What the uPlot hooks and gesture handlers need, without rebuilding the plot.
  const latest = useRef({
    data,
    cols,
    view: { from, to } as TimeWindow,
    bounds: bounds ?? { from, to },
    onZoom,
    onResetZoom,
    liveZoom: bounds !== undefined,
    zoomable,
    lines: { og: null as number | null, target: null as number | null },
    annotations: [] as ChartAnnotation[],
    titles: [] as typeof titles,
    titleLanes: 0,
    excluded: [] as ChartExclusion[],
    bandKey: '',
    // Which excluded range the pointer is over (on the plot or on its label), has keyboard focus, or is open.
    hoverId: null as string | null,
    labelId: null as string | null,
    focusId: null as string | null,
    openBand: null as string | null,
    hot: [] as string[],
    refreshHot: () => {},
  });
  const L = latest.current;
  L.data = data;
  L.cols = cols;
  L.bounds = bounds ?? { from, to };
  L.onZoom = onZoom;
  L.onResetZoom = onResetZoom;
  L.liveZoom = bounds !== undefined;
  L.zoomable = zoomable;
  L.lines = {
    og: og != null && hasG ? u.gravityValue(og) : null,
    target: targetFg != null && hasG ? u.gravityValue(targetFg) : null,
  };
  L.annotations = annotations ?? [];
  L.titles = titles;
  L.titleLanes = Math.max(0, ...titles.map((x) => x.lane + 1));
  L.excluded = excluded;
  L.openBand = openBand;

  // Colours come from CSS variables, so a theme or palette change rebuilds the chart too.
  const { look } = useTheme();
  const key = `${cols.map((c) => c.key).join(',')}|${fadedAuto}|${u.gravity}|${u.temperature}|${u.gravityDecimals}|${u.tempDecimals}|${gravityColor ?? ''}|${compact}|${zoomable}|${look}|${vessel.capacity}|${perLitre}|${vScale.symbol}|${vScale.decimals}|${u.pressure}|${temperatureLabel ?? ''}`;

  useEffect(() => {
    const el = box.current;
    const tooltip = tip.current;
    if (!el) return;
    const muted = cssVar('--muted');
    const grid = cssVar('--grid');
    const gColor = gravityColor ?? cssVar('--series-gravity');
    const plato = u.gravity === 'plato';
    const gText = (v: number) => (plato ? `${u.gravityNumber(v)} °P` : u.gravityNumber(v));
    const fmt: Record<ColKey, (v: number) => string> = {
      gravity: gText,
      pillGravity: gText,
      implausible: gText,
      temperature: (v) => `${u.tempNumber(v)} ${u.tempLabel}`,
      velocity: (v) => t('{n} pts/day', { n: fixed(v, 1) }),
      pillVelocity: (v) => t('{n} pts/day', { n: fixed(v, 1) }),
      battery: (v) => `${fixed(v, 0)}%`,
      rssi: (v) => `${fixed(v, 0)} dBm`,
      tilt: (v) => `${fixed(v, 1)}°`,
      volume: (v) => volumeText(v, vScale.decimals),
      pressure: (v) => `${u.pressureNumber(v)} ${u.pressureLabel}`,
    };
    const axisBase = { stroke: muted, grid: { stroke: grid, width: 1 }, ticks: { show: false }, font: '11px system-ui, sans-serif' };
    const colsNow = latest.current.cols;
    const has = (k: ColKey) => colsNow.some((c) => c.key === k);

    /** A line's value at a reading, for the legend and the tooltip: the reading itself, or ≈ the curve in an excluded range. */
    const valueAt = (key: ColKey, i: number, v: number | null | undefined, idx: number | null): string => {
      const col = latest.current.cols[i];
      const real = col?.raw ?? col?.actual;
      const shown = real && idx !== null ? (real[idx] ?? null) : v;
      if (shown == null && idx !== null && col?.bridges) {
        const at = (latest.current.data[0] as number[])[idx];
        const b = at === undefined ? undefined : bridgeAt(col.bridges, at * 1000);
        if (b && at !== undefined) return `≈ ${fmt[key](b.at(at * 1000))}`;
      }
      return shown == null ? '–' : fmt[key](shown);
    };

    const seriesFor = (c: Col, i: number): { s: Series; png: PngLegendItem } => {
      const value = (_p: uPlot, v: number | null, _s: number, idx: number | null) => valueAt(c.key, i, v, idx);
      const base: Series = { spanGaps: false, points: { show: false }, value };
      switch (c.key) {
        case 'gravity': {
          const name = t('Gravity ({unit})', { unit: u.gravityLabel });
          return {
            s: {
              ...base,
              label: name,
              scale: 'g',
              stroke: gColor,
              width: 2.4,
              fill: (p: uPlot) => {
                const { top, height } = p.bbox ?? { top: NaN, height: NaN };
                // uPlot asks for the fill before the plot has a size.
                if (!Number.isFinite(top) || !Number.isFinite(height) || height <= 0) return alpha(gColor, 0.12);
                const grad = p.ctx.createLinearGradient(0, top, 0, top + height);
                grad.addColorStop(0, alpha(gColor, 0.28));
                grad.addColorStop(1, alpha(gColor, 0));
                return grad;
              },
            },
            png: { label: name, color: gColor },
          };
        }
        case 'pillGravity': {
          const color = alpha(gColor, 0.85);
          const name = t("Pill's own gravity");
          return {
            s: { ...base, label: name, scale: 'g', stroke: color, width: 1.3, dash: [2, 4] },
            png: { label: name, color, dash: true },
          };
        }
        case 'implausible':
          return {
            s: {
              ...base,
              label: t('Pill not floating?'),
              class: 'u-implausible',
              scale: 'g',
              auto: fadedAuto,
              stroke: alpha(muted, 0.7),
              fill: alpha(muted, 0.22),
              paths: () => null,
              points: { show: true, size: 6, width: 1, stroke: alpha(muted, 0.55), fill: alpha(muted, 0.2) },
            },
            png: { label: t('Pill not floating? (left out)'), color: muted, dots: true },
          };
        case 'temperature': {
          const color = cssVar('--series-temp');
          const name = temperatureLabel ?? t('Temperature');
          return { s: { ...base, label: name, scale: 't', stroke: color, width: 1.8 }, png: { label: name, color } };
        }
        case 'volume': {
          const name = t('Volume ({unit})', { unit: vScale.symbol });
          return {
            s: { ...base, label: name, scale: 'v', stroke: gColor, width: 2.4, fill: alpha(gColor, 0.14) },
            png: { label: name, color: gColor },
          };
        }
        case 'pressure': {
          const name = t('Pressure ({unit})', { unit: u.pressureLabel });
          return {
            s: { ...base, label: name, scale: 'p', stroke: gColor, width: 2.4, fill: alpha(gColor, 0.12) },
            png: { label: name, color: gColor },
          };
        }
        case 'velocity': {
          const color = cssVar('--series-velocity');
          const name = has('pillVelocity') ? t('Velocity (BrewHooker)') : t('Velocity');
          return {
            s: { ...base, label: name, scale: 'velocity', stroke: color, width: 1.4, dash: [5, 4] },
            png: { label: name, color, dash: true },
          };
        }
        case 'pillVelocity': {
          const color = alpha(cssVar('--series-velocity'), 0.8);
          const name = t("Pill's own velocity");
          return {
            s: { ...base, label: name, scale: 'velocity', stroke: color, width: 1.1, dash: [2, 4] },
            png: { label: name, color, dash: true },
          };
        }
        default: {
          const meta = SERIES.find((x) => x.key === c.key)!;
          const color = cssVar(meta.color);
          const name = t(meta.label);
          return {
            s: { ...base, label: name, scale: c.key, stroke: color, width: 1.4, dash: [5, 4] },
            png: { label: name, color, dash: true },
          };
        }
      }
    };
    const built = colsNow.map(seriesFor);
    legendItems.current = built.map((b) => b.png);
    // A line's curve through an excluded range: its own colour, dashed.
    const curveStyle = built.map((b) => ({ color: typeof b.s.stroke === 'string' ? b.s.stroke : gColor, width: b.s.width ?? 1.4 }));

    /** Widens a scale's data range to take in the curves through excluded ranges in view. */
    const widen = (p: uPlot, scale: string, min: number | null, max: number | null): [number | null, number | null] => {
      const { cols: cs, view } = latest.current;
      let lo = min;
      let hi = max;
      cs.forEach((c, i) => {
        const s = p.series[i + 1];
        if (!c.bridges || !s || s.show === false || s.scale !== scale) return;
        for (const b of c.bridges) {
          const a = Math.max(b.from, view.from);
          const z = Math.min(b.to, view.to);
          if (z < a) continue;
          for (let k = 0; k <= 24; k++) {
            const v = b.at(a + ((z - a) * k) / 24);
            lo = lo === null || v < lo ? v : lo;
            hi = hi === null || v > hi ? v : hi;
          }
        }
      });
      return [lo, hi];
    };
    const numRange =
      (scale: string): Range.Function =>
      (p, min, max) => {
        const [lo, hi] = widen(p, scale, min, max);
        return lo === null || hi === null ? [null, null] : uPlot.rangeNum(lo, hi, 0.1, true);
      };

    /** The excluded range under `left` (CSS px across the plot), with narrow ones widened so they can be pointed at. */
    const bandAt = (p: uPlot, left: number): string | null => {
      if (compact || left < 0) return null;
      for (const e of latest.current.excluded) {
        let a = p.valToPos(e.from / 1000, 'x');
        let b = p.valToPos(e.to / 1000, 'x');
        if (b - a < 12) {
          const mid = (a + b) / 2;
          a = mid - 6;
          b = mid + 6;
        }
        if (left >= a && left <= b) return e.id;
      }
      return null;
    };

    /** Follows the pointer (or a tap) over excluded ranges; only the one it's on is shown in full. */
    const trackHover = (p: uPlot) => {
      const l = latest.current;
      if (l.excluded.length === 0 && l.hoverId === null) return;
      const id = bandAt(p, p.cursor.left ?? -1);
      p.over.style.cursor = id ? 'pointer' : '';
      if (id === l.hoverId) return;
      l.hoverId = id;
      l.refreshHot();
    };

    /** Excluded ranges being pointed at (see `hot`): shaded and hatched, under the grid and the lines. */
    const drawBands = (p: uPlot) => {
      const { excluded: all, hot: shown } = latest.current;
      const ex = all.filter((e) => shown.includes(e.id));
      if (ex.length === 0) return;
      const dpr = devicePixelRatio;
      const ctx = p.ctx;
      const { left, top, width, height } = p.bbox;
      const xMin = p.scales.x?.min ?? -Infinity;
      const xMax = p.scales.x?.max ?? Infinity;
      ctx.save();
      ctx.beginPath();
      ctx.rect(left, top, width, height);
      ctx.clip();
      ctx.fillStyle = muted;
      ctx.strokeStyle = muted;
      ctx.lineWidth = dpr;
      for (const e of ex) {
        if (e.to / 1000 < xMin || e.from / 1000 > xMax) continue;
        let x0 = p.valToPos(e.from / 1000, 'x', true);
        let x1 = p.valToPos(e.to / 1000, 'x', true);
        if (x1 - x0 < 3 * dpr) {
          const mid = (x0 + x1) / 2;
          x0 = mid - 1.5 * dpr;
          x1 = mid + 1.5 * dpr;
        }
        const a = Math.max(x0, left);
        const b = Math.min(x1, left + width);
        ctx.globalAlpha = 0.07;
        ctx.fillRect(a, top, b - a, height);
        // Hatching, fixed to the range so it moves with it.
        ctx.save();
        ctx.beginPath();
        ctx.rect(a, top, b - a, height);
        ctx.clip();
        ctx.globalAlpha = 0.13;
        ctx.beginPath();
        const step = 7 * dpr;
        let x = x0 - height;
        if (x < a - height) x += Math.ceil((a - height - x) / step) * step;
        for (; x < b; x += step) {
          ctx.moveTo(x, top + height);
          ctx.lineTo(x + height, top);
        }
        ctx.stroke();
        ctx.restore();
        ctx.globalAlpha = 0.45;
        ctx.setLineDash([3 * dpr, 3 * dpr]);
        ctx.beginPath();
        for (const edge of [x0, x1]) {
          if (edge < left || edge > left + width) continue;
          ctx.moveTo(Math.round(edge) + 0.5, top);
          ctx.lineTo(Math.round(edge) + 0.5, top + height);
        }
        ctx.stroke();
        ctx.setLineDash([]);
      }
      ctx.restore();
    };

    /** How long marked things lasted (a dry hop over a few days): lightly shaded in their colour, under the grid and the lines. */
    const drawSpans = (p: uPlot) => {
      const spans = latest.current.annotations.filter((a) => a.endTs !== undefined && a.endTs > a.ts);
      if (spans.length === 0) return;
      const ctx = p.ctx;
      const { left, top, width, height } = p.bbox;
      ctx.save();
      ctx.globalAlpha = 0.1;
      for (const a of spans) {
        const x0 = Math.max(left, p.valToPos(a.ts / 1000, 'x', true));
        const x1 = Math.min(left + width, p.valToPos(a.endTs! / 1000, 'x', true));
        if (!(x1 > x0)) continue;
        ctx.fillStyle = resolveColor(a.color, muted);
        ctx.fillRect(x0, top, x1 - x0, height);
      }
      ctx.restore();
    };

    /** Whether `left` (CSS px across the plot) is on something that lasted a while, with short ones widened. */
    const onSpan = (p: uPlot, a: ChartAnnotation, left: number): boolean => {
      if (a.endTs === undefined || a.endTs <= a.ts) return false;
      const x0 = p.valToPos(a.ts / 1000, 'x');
      const x1 = p.valToPos(a.endTs / 1000, 'x');
      const extra = Math.max(0, MIN_SPAN_HIT - (x1 - x0)) / 2;
      return left >= x0 - extra && left <= x1 + extra;
    };
    const tipEvent = (a: ChartAnnotation) => ({ label: a.title ?? a.label, color: a.color });

    /** The bars naming what lasted a while, above the plot. Their names are cut to fit; the tooltip has them in full. */
    const drawTitles = (p: uPlot) => {
      const { titles: shown } = latest.current;
      if (shown.length === 0) return;
      const dpr = devicePixelRatio;
      const ctx = p.ctx;
      const { left, top, width } = p.bbox;
      const h = TITLE_BAR * dpr;
      const bars = shown.flatMap(({ a, lane }) => {
        const x0 = Math.max(left, p.valToPos(a.ts / 1000, 'x', true));
        const x1 = Math.min(left + width, p.valToPos(a.endTs / 1000, 'x', true));
        if (!(x1 > x0)) return [];
        const y = Math.round(top - (lane + 1) * TITLE_LANE * dpr);
        return [{ text: a.title ?? a.label, color: resolveColor(a.color, muted), x: x0, w: Math.max(2 * dpr, x1 - x0), y }];
      });
      ctx.save();
      // The shading goes on up to each bar, under the other lanes' bars.
      ctx.globalAlpha = 0.1;
      for (const b of bars) {
        ctx.fillStyle = b.color;
        ctx.fillRect(b.x, b.y + h, b.w, top - b.y - h);
      }
      ctx.font = `600 ${10.5 * dpr}px system-ui, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const ink = cssVar('--text');
      for (const b of bars) {
        ctx.fillStyle = b.color;
        ctx.globalAlpha = 0.3;
        ctx.fillRect(b.x, b.y, b.w, h);
        ctx.globalAlpha = 0.9;
        ctx.fillRect(b.x, b.y, b.w, 2 * dpr);
        ctx.globalAlpha = 1;
        ctx.fillStyle = ink;
        const text = fitLabel(b.text, b.w - 8 * dpr, (s) => ctx.measureText(s).width);
        if (text) ctx.fillText(text, b.x + b.w / 2, b.y + h / 2 + dpr);
      }
      ctx.restore();
    };

    /** Curves standing in for the readings in excluded ranges, dashed: estimates, not readings. */
    const drawBridges = (p: uPlot) => {
      const cs = latest.current.cols;
      if (!cs.some((c) => c.bridges)) return;
      const dpr = devicePixelRatio;
      const ctx = p.ctx;
      const { top, height } = p.bbox;
      const xMin = p.scales.x?.min ?? -Infinity;
      const xMax = p.scales.x?.max ?? Infinity;
      cs.forEach((c, i) => {
        const s = p.series[i + 1];
        const style = curveStyle[i];
        if (!c.bridges || !s || s.show === false || !s.scale || !style) return;
        const scale = s.scale;
        // uPlot nudges each line (its fill and gaps too) by half its odd part of a pixel to keep strokes crisp; the curve
        // takes the same nudge so its fill meets the line's without a seam.
        const lineWidth = Math.round((s.width ?? 1) * uPlot.pxRatio * 1000) / 1000;
        const nudge = s.pxAlign === 0 ? 0 : (lineWidth % 2) / 2;
        ctx.translate(nudge, nudge);
        for (const b of c.bridges) {
          const t0 = Math.max(b.from / 1000, xMin);
          const t1 = Math.min(b.to / 1000, xMax);
          if (!(t1 > t0)) continue;
          const n = Math.max(2, Math.min(600, Math.ceil((p.valToPos(t1, 'x', true) - p.valToPos(t0, 'x', true)) / (2 * dpr))));
          const pts: [number, number][] = [];
          for (let k = 0; k <= n; k++) {
            const x = t0 + ((t1 - t0) * k) / n;
            pts.push([p.valToPos(x, 'x', true), p.valToPos(b.at(x * 1000), scale, true)]);
          }
          if (c.key === 'gravity') {
            // The same fill as the line's, so only the dashes set the range apart until it's pointed at.
            const grad = ctx.createLinearGradient(0, top, 0, top + height);
            grad.addColorStop(0, alpha(style.color, 0.28));
            grad.addColorStop(1, alpha(style.color, 0));
            ctx.fillStyle = grad;
            ctx.beginPath();
            // Whole pixels at the ends, as uPlot draws the line's own fill, so no seam shows where they meet.
            ctx.moveTo(Math.round(pts[0]![0]), top + height);
            ctx.lineTo(Math.round(pts[0]![0]), pts[0]![1]);
            for (const [x, y] of pts) ctx.lineTo(x, y);
            ctx.lineTo(Math.round(pts[n]![0]), pts[n]![1]);
            ctx.lineTo(Math.round(pts[n]![0]), top + height);
            ctx.closePath();
            ctx.fill();
          }
          ctx.strokeStyle = style.color;
          ctx.lineWidth = style.width * dpr;
          ctx.setLineDash([5 * dpr, 4 * dpr]);
          ctx.lineCap = 'round';
          ctx.globalAlpha = 0.85;
          ctx.beginPath();
          pts.forEach(([x, y], k) => (k ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
          ctx.stroke();
          ctx.globalAlpha = 1;
          ctx.lineCap = 'butt';
          ctx.setLineDash([]);
        }
        ctx.translate(-nudge, -nudge);
      });
    };

    /** Puts each visible excluded range's label at the bottom of the plot, or the top when a curve runs low there. */
    const placeBands = (p: uPlot) => {
      const l = latest.current;
      const w = wrap.current;
      if (compact || !w) return;
      const xMin = p.scales.x?.min ?? -Infinity;
      const xMax = p.scales.x?.max ?? Infinity;
      const o = p.over.getBoundingClientRect();
      const r = w.getBoundingClientRect();
      const labels: BandLabel[] = [];
      for (const e of l.excluded) {
        if (e.to / 1000 < xMin || e.from / 1000 > xMax) continue;
        const a = Math.max(0, p.valToPos(e.from / 1000, 'x'));
        const b = Math.min(o.width, p.valToPos(e.to / 1000, 'x'));
        const mid = (a + b) / 2;
        const at = p.posToVal(mid, 'x') * 1000;
        const low = l.cols.some((c, i) => {
          const s = p.series[i + 1];
          const br = s?.show !== false && s?.scale ? bridgeAt(c.bridges, at) : undefined;
          return br !== undefined && p.valToPos(br.at(at), s!.scale!) > o.height - 40;
        });
        labels.push({ id: e.id, x: o.left - r.left + mid, y: o.top - r.top + (low ? 6 : o.height - 6), below: low, narrow: b - a < 96 });
      }
      const k = labels.map((x) => `${x.id}:${Math.round(x.x)}:${Math.round(x.y)}:${x.narrow}`).join('|');
      if (k !== l.bandKey) {
        l.bandKey = k;
        setBandLabels(labels);
      }
    };

    const drawExtras = (p: uPlot) => {
      const dpr = devicePixelRatio;
      const ctx = p.ctx;
      const { left, top, width, height } = p.bbox;
      const { lines, annotations: anns } = latest.current;
      ctx.save();
      ctx.beginPath();
      ctx.rect(left, top, width, height);
      ctx.clip();
      drawBridges(p);
      ctx.font = `${11 * dpr}px system-ui, sans-serif`;
      const hline = (v: number | null, color: string, dash: number[], text: string, right: boolean) => {
        if (v === null || !has('gravity')) return;
        const y = p.valToPos(v, 'g', true);
        if (!(y >= top && y <= top + height)) return;
        ctx.strokeStyle = color;
        ctx.setLineDash(dash.map((x) => x * dpr));
        ctx.lineWidth = 1.2 * dpr;
        ctx.beginPath();
        ctx.moveTo(left, y);
        ctx.lineTo(left + width, y);
        ctx.stroke();
        ctx.fillStyle = muted;
        const tw = ctx.measureText(text).width;
        ctx.fillText(text, right ? left + width - tw - 6 * dpr : left + 6 * dpr, y - 5 * dpr);
      };
      // i18n: label on the chart's dashed line for the target final gravity
      hline(lines.target, alpha(gColor, 0.7), [6, 6], t('target FG'), false);
      if (lines.og !== null) hline(lines.og, alpha(gColor, 0.6), [2, 3], t('OG {gravity}', { gravity: gText(lines.og) }), true);

      if (anns.length) {
        const xMin = p.scales.x?.min ?? -Infinity;
        const xMax = p.scales.x?.max ?? Infinity;
        const surface = cssVar('--surface-solid');
        ctx.font = `${10 * dpr}px system-ui, sans-serif`;
        const inView = (ts: number) => ts / 1000 >= xMin && ts / 1000 <= xMax;
        // Something that lasted a while shows while any of it is in view, its label at the left edge once its start is out.
        const shown = anns
          .filter((a) => (a.endTs ?? a.ts) / 1000 >= xMin && a.ts / 1000 <= xMax)
          .sort((a, b) => a.ts - b.ts)
          .map((a) => {
            const x = p.valToPos(a.ts / 1000, 'x', true);
            const w = ctx.measureText(a.label).width + 8 * dpr;
            return { a, w, color: resolveColor(a.color, muted), boxX: Math.max(left, Math.min(x + 3 * dpr, left + width - w)) };
          });
        // One named in a title bar needs no label.
        const titled = new Set<ChartAnnotation>(latest.current.titles.map((x) => x.a));
        const labelled = shown.filter((s) => !titled.has(s.a));
        const stacked = stackLabels(
          labelled.map((s) => ({ x: s.boxX, width: s.w })),
          3,
          4 * dpr,
        );
        const rows = new Map(labelled.map((s, i) => [s, stacked[i]!]));
        shown.forEach((s) => {
          ctx.strokeStyle = alpha(s.color, 0.75);
          ctx.setLineDash([4 * dpr, 4 * dpr]);
          ctx.lineWidth = dpr;
          ctx.beginPath();
          for (const ts of s.a.endTs === undefined ? [s.a.ts] : [s.a.ts, s.a.endTs]) {
            if (!inView(ts)) continue;
            const lineX = markLineX(p.valToPos(ts / 1000, 'x', true), left, width, dpr);
            ctx.moveTo(lineX, top);
            ctx.lineTo(lineX, top + height);
          }
          ctx.stroke();
          const row = rows.get(s) ?? -1;
          if (row < 0) return;
          const y = top + 3 * dpr + row * 15 * dpr;
          ctx.setLineDash([]);
          ctx.fillStyle = alpha(surface, 0.85);
          ctx.fillRect(s.boxX, y, s.w, 13 * dpr);
          ctx.fillStyle = s.color;
          ctx.textBaseline = 'middle';
          ctx.fillText(s.a.label, s.boxX + 4 * dpr, y + 6.5 * dpr);
          ctx.textBaseline = 'alphabetic';
        });
      }
      ctx.restore();
      drawTitles(p);
      placeBands(p);
    };

    let tapTimer = 0;
    const reset = () => {
      const l = latest.current;
      window.clearTimeout(tapTimer);
      if (!l.zoomable) return;
      if (l.onResetZoom) l.onResetZoom();
      else if (l.liveZoom) l.onZoom?.(l.bounds.from, l.bounds.to);
    };

    // With nothing hovered, the legend shows the latest reading.
    const legendToLatest = (p: uPlot) => {
      if ((p.cursor.left ?? -1) >= 0) return;
      const last = (p.data[0]?.length ?? 0) - 1;
      if (last >= 0 && p.legend.idx !== last) p.setLegend({ idx: last });
    };

    // Whether the tooltip is a title bar's (see showTitle), and whether it was tapped rather than pointed at.
    let onTitle = false;
    let titleTouch = false;

    /**
     * The values under the pointer, beside it: the lines that are shown and have one there, and what was going on then.
     * Not while dragging to zoom.
     */
    const showTip = (p: uPlot) => {
      if (onTitle) return;
      const w = wrap.current;
      const idx = p.cursor.idx;
      const x = p.cursor.left ?? -1;
      const ts = idx == null ? undefined : p.data[0][idx];
      if (!w || idx == null || ts == null || x < 0 || p.select.width > 0) return tooltip?.hide();
      const events = latest.current.annotations.filter((a) => onSpan(p, a, x)).map(tipEvent);
      const rows: ChartTipRow[] = [];
      colsNow.forEach((c, i) => {
        const s = p.series[i + 1];
        const b = built[i];
        if (!b || s?.show === false) return;
        const value = valueAt(c.key, i, p.data[i + 1]?.[idx], idx);
        if (value === '–') return;
        const label = typeof b.s.label === 'string' ? b.s.label : b.png.label;
        rows.push({ label, value, color: b.png.color, line: b.png.dots ? 'dots' : b.png.dash ? 'dashed' : 'solid' });
      });
      if (rows.length === 0 && events.length === 0) return tooltip?.hide();
      const o = p.over.getBoundingClientRect();
      const r = w.getBoundingClientRect();
      const top = o.top - r.top;
      tooltip?.show({
        x: o.left - r.left + x,
        y: top + (p.cursor.top ?? 0),
        area: { left: 0, top, right: r.width, bottom: top + o.height },
        title: dateTime(ts * 1000),
        events,
        rows,
      });
    };

    const width = Math.max(260, el.clientWidth);
    const opts: Options = {
      width,
      height: heightFor(width, compact),
      padding: [() => Math.max(12, latest.current.titleLanes * TITLE_LANE + 3), 8, 0, 4],
      cursor: {
        drag: { x: zoomable, y: false, setScale: false, dist: 8 },
        points: { size: 7 },
        bind: {
          dblclick: () => () => {
            reset();
            return null;
          },
        },
      },
      legend: { show: !compact, live: true },
      scales: {
        x: { time: true },
        g: {
          auto: true,
          range: (p, min, max) => {
            const [lo, hi] = widen(p, 'g', min, max);
            return padRange(lo, hi, 0.08, plato ? 0.8 : 0.003, plato ? [0, 12] : [1, 1.05]);
          },
        },
        t: {
          auto: true,
          range: (p, min, max) => {
            const [lo, hi] = widen(p, 't', min, max);
            return padRange(lo, hi, 0.15, 1, [15, 25]);
          },
        },
        // A keg's volume: from empty, so how much is left looks like it.
        v: {
          auto: true,
          range: (p, min, max) => {
            const [, hi] = widen(p, 'v', min, max);
            return [0, Math.max(hi ?? 0, vessel.capacity * perLitre) * 1.05];
          },
        },
        // A pressure: a smallest span of about 2 psi, so the 0.1 psi steps it's measured in don't look like jumps.
        p: {
          auto: true,
          range: (p, min, max) => {
            const [lo, hi] = widen(p, 'p', min, max);
            return padRange(lo, hi, 0.12, u.pressureValue(14), [0, u.pressureValue(100)]);
          },
        },
        ...Object.fromEntries(
          (['velocity', 'battery', 'rssi', 'tilt'] as const).filter(has).map((k) => [k, { auto: true, range: numRange(k) }]),
        ),
      },
      axes: [
        { ...axisBase, space: 70 },
        ...(has('volume')
          ? [
              {
                ...axisBase,
                scale: 'v',
                // Room for a custom unit's name ("cans").
                size: Math.max(44, 30 + vScale.symbol.length * 6),
                values: (_p: uPlot, vals: number[], _a: number, _s: number, incr: number) =>
                  vals.map((v) => volumeText(v, incr < 1 ? 1 : 0)),
              },
            ]
          : []),
        ...(has('pressure')
          ? [
              {
                ...axisBase,
                scale: 'p',
                size: 52,
                values: (_p: uPlot, vals: number[], _a: number, _s: number, incr: number) =>
                  vals.map((v) => `${fixed(v, incr < 0.1 ? 2 : incr < 1 ? 1 : 0)} ${u.pressureLabel}`),
              },
            ]
          : []),
        ...(has('gravity')
          ? [
              {
                ...axisBase,
                scale: 'g',
                size: 52,
                incrs: axisIncrs(u.gravityDecimals),
                values: (_p: uPlot, vals: number[]) => vals.map((v) => u.gravityNumber(v)),
              },
            ]
          : []),
        ...(has('temperature')
          ? [
              {
                ...axisBase,
                scale: 't',
                side: 1,
                size: 48,
                grid: { show: false },
                values: (_p: uPlot, vals: number[], _a: number, _s: number, incr: number) =>
                  vals.map((v) => `${fixed(v, incr < 1 ? 1 : 0)}°`),
              },
            ]
          : []),
      ],
      series: [{ value: (_p, v) => (v == null ? '–' : dateTime(v * 1000)) }, ...built.map((b) => b.s)],
      hooks: {
        setSelect: [
          (p) => {
            if (ignoreSelect.current || p.select.width < 8) return;
            const l = latest.current;
            const win = windowFromSelection(l.view, p.select.left, p.select.width, p.over.clientWidth, l.bounds);
            p.setSelect({ left: 0, top: 0, width: 0, height: 0 }, false);
            commit(win);
          },
        ],
        drawClear: [drawSpans, drawBands],
        draw: [drawExtras],
        setCursor: [legendToLatest, trackHover, showTip],
      },
    };

    ignoreSelect.current = true;
    const cur = latest.current;
    const chart = new uPlot(opts, cur.data, el);
    chart.setScale('x', { min: cur.view.from / 1000, max: cur.view.to / 1000 });
    plot.current = chart;
    const ready = window.setTimeout(() => (ignoreSelect.current = false));

    // Which excluded ranges are shown in full, worked out a frame later: moving from the plot onto a range's label
    // leaves one and enters the other, and it should stay shown throughout.
    let hotRaf = 0;
    cur.refreshHot = () => {
      if (hotRaf) return;
      hotRaf = window.requestAnimationFrame(() => {
        hotRaf = 0;
        const l = latest.current;
        const ids = l.excluded.map((e) => e.id);
        const next = ids.filter((id) => id === l.hoverId || id === l.labelId || id === l.focusId || id === l.openBand);
        if (next.join() === l.hot.join()) return;
        l.hot = next;
        setHot(next);
        chart.redraw(false, false);
      });
    };

    // Zooming and panning: the plot follows straight away; the parent hears about it as it goes (when it zooms on the
    // client) or once the gesture ends.
    let raf = 0;
    let pending: TimeWindow | null = null;
    let wheelTimer = 0;
    const show = (win: TimeWindow) => {
      latest.current.view = win;
      chart.setScale('x', { min: win.from / 1000, max: win.to / 1000 });
    };
    const preview = (win: TimeWindow) => {
      pending = win;
      if (raf) return;
      raf = window.requestAnimationFrame(() => {
        raf = 0;
        const w = pending;
        pending = null;
        if (!w) return;
        show(w);
        if (latest.current.liveZoom) latest.current.onZoom?.(w.from, w.to);
      });
    };
    const commit = (win: TimeWindow) => {
      window.cancelAnimationFrame(raf);
      raf = 0;
      pending = null;
      show(win);
      latest.current.onZoom?.(win.from, win.to);
    };
    commitRef.current = commit;
    resetRef.current = reset;

    const over = chart.over;
    const local = (e: { clientX: number; clientY: number }) => {
      const r = over.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top, w: r.width, h: r.height };
    };

    // A click or tap on an excluded range opens its details (the only way in on a touch screen); anywhere else closes
    // them. It waits a moment, so a double click or tap zooms out without anything popping up first.
    const scheduleTap = (x: number, ms: number) => {
      window.clearTimeout(tapTimer);
      const band = bandAt(chart, x);
      if (band) tapTimer = window.setTimeout(() => setOpenBand(band), ms);
      else setOpenBand(null);
    };

    // Mouse: uPlot handles drag-to-zoom; a plain click is a tap.
    let downAt: { x: number; y: number } | null = null;
    let lastTouchUp = 0;
    const onMouseDown = (e: MouseEvent) => {
      downAt = { x: e.clientX, y: e.clientY };
    };
    const onClick = (e: MouseEvent) => {
      if (performance.now() - lastTouchUp < 800) return;
      if (e.detail > 1) return window.clearTimeout(tapTimer);
      if (downAt && Math.hypot(e.clientX - downAt.x, e.clientY - downAt.y) > 4) return;
      scheduleTap(local(e).x, 250);
    };

    // The title bars are above the plot, out of uPlot's reach: pointing at one, or tapping it, shows its name in full.
    const showTitle = (e: MouseEvent) => {
      const w = wrap.current;
      const o = over.getBoundingClientRect();
      const up = o.top - e.clientY;
      const x = e.clientX - o.left;
      const lane = Math.floor(up / TITLE_LANE);
      const hit = up > 0 && w ? latest.current.titles.find((s) => s.lane === lane && onSpan(chart, s.a, x)) : undefined;
      if (!w || !hit) {
        if (onTitle) tooltip?.hide();
        onTitle = false;
        return;
      }
      onTitle = true;
      const r = w.getBoundingClientRect();
      const top = o.top - r.top;
      tooltip?.show({
        x: e.clientX - r.left,
        y: e.clientY - r.top,
        area: { left: 0, top, right: r.width, bottom: top + o.height },
        title: rangeText(hit.a.ts, hit.a.endTs),
        events: [tipEvent(hit.a)],
        rows: [],
      });
    };
    const onTitleDown = (e: PointerEvent) => {
      titleTouch = e.pointerType !== 'mouse';
      if (!titleTouch) return;
      showTitle(e);
      if (onTitle) hideCursor();
    };
    const onTitlePointer = (e: PointerEvent) => {
      if (e.pointerType === 'mouse') titleTouch = false;
    };
    // Ahead of uPlot: browsers hand a tap this close to the plot to the plot, and that one is the title bar's.
    const onTitleMouse = (e: MouseEvent) => {
      if (onTitle && titleTouch) e.stopPropagation();
      else if (e.type === 'mousemove') showTitle(e);
    };
    // After a tap it stays until the next one elsewhere, as the values do.
    const onTitleLeave = () => {
      if (!onTitle || titleTouch) return;
      onTitle = false;
      tooltip?.hide();
    };
    const plotWrap = over.parentElement;
    plotWrap?.addEventListener('pointermove', onTitlePointer, true);
    for (const type of TAP_MOUSE) plotWrap?.addEventListener(type, onTitleMouse, true);
    plotWrap?.addEventListener('mouseleave', onTitleLeave);
    document.addEventListener('pointerdown', onTitleDown, true);

    // Touch: one finger across the plot selects a range to zoom to (up and down still scrolls the page), two fingers
    // pinch and pan, a tap shows the values there and a double tap shows it all.
    const touches = new Map<number, { x: number; y: number }>();
    let mode: 'none' | 'pending' | 'select' | 'pinch' | 'done' = 'none';
    let start = { x: 0, y: 0 };
    let pinch: { win: TimeWindow; px: [number, number] } | null = null;
    let lastTap = { t: 0, x: 0 };
    const pair = (): [number, number] => {
      const [a, b] = [...touches.values()];
      return [a?.x ?? 0, b?.x ?? 0];
    };
    const clearSelect = () => chart.setSelect({ left: 0, top: 0, width: 0, height: 0 }, false);
    // A tap leaves its values showing; dragging or pinching puts them away.
    const hideCursor = () => chart.setCursor({ left: -10, top: -10 });
    const capture = (id: number) => {
      try {
        over.setPointerCapture(id);
      } catch {}
    };

    const onPointerDown = (e: PointerEvent) => {
      if (e.pointerType === 'mouse' || onTitle) return;
      const p = local(e);
      touches.set(e.pointerId, p);
      if (touches.size === 1) {
        mode = 'pending';
        start = p;
      } else if (touches.size === 2 && latest.current.zoomable) {
        if (mode === 'select') clearSelect();
        mode = 'pinch';
        hideCursor();
        pinch = { win: latest.current.view, px: pair() };
        for (const id of touches.keys()) capture(id);
      }
    };
    const onPointerMove = (e: PointerEvent) => {
      if (!touches.has(e.pointerId)) return;
      const p = local(e);
      touches.set(e.pointerId, p);
      if (mode === 'pending' && latest.current.zoomable) {
        const dx = p.x - start.x;
        if (Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(p.y - start.y)) {
          mode = 'select';
          capture(e.pointerId);
          hideCursor();
        }
      }
      if (mode === 'select') {
        const a = Math.max(0, Math.min(start.x, p.x));
        const b = Math.min(p.w, Math.max(start.x, p.x));
        chart.setSelect({ left: a, top: 0, width: b - a, height: p.h }, false);
      } else if (mode === 'pinch' && pinch && touches.size >= 2) {
        preview(pinchWindow(pinch.win, pinch.px, pair(), p.w, latest.current.bounds, MIN_SPAN_MS));
      }
    };
    const onPointerEnd = (e: PointerEvent) => {
      if (!touches.has(e.pointerId)) return;
      const p = local(e);
      touches.delete(e.pointerId);
      const up = e.type === 'pointerup';
      if (up) lastTouchUp = performance.now();
      if (mode === 'select') {
        const a = Math.max(0, Math.min(start.x, p.x));
        const b = Math.min(p.w, Math.max(start.x, p.x));
        clearSelect();
        mode = touches.size ? 'done' : 'none';
        if (up && b - a >= 12) commit(windowFromSelection(latest.current.view, a, b - a, p.w, latest.current.bounds));
        return;
      }
      if (mode === 'pinch') {
        mode = touches.size ? 'done' : 'none';
        commit(pending ?? latest.current.view);
        return;
      }
      if (mode === 'pending' && up) {
        const now = performance.now();
        if (now - lastTap.t < 350 && Math.abs(p.x - lastTap.x) < 40) {
          lastTap = { t: 0, x: 0 };
          reset();
        } else {
          lastTap = { t: now, x: p.x };
          chart.setCursor({ left: p.x, top: p.y });
          scheduleTap(p.x, 360);
        }
      }
      if (!touches.size) mode = 'none';
    };
    const onWheel = (e: WheelEvent) => {
      const l = latest.current;
      if (!(e.ctrlKey || e.metaKey) || !l.zoomable) return;
      e.preventDefault();
      const p = local(e);
      const win = pending ?? l.view;
      const anchor = win.from + (p.x / Math.max(1, p.w)) * (win.to - win.from);
      preview(zoomWindow(win, anchor, Math.exp(Math.max(-0.5, Math.min(0.5, e.deltaY * 0.01))), l.bounds));
      window.clearTimeout(wheelTimer);
      wheelTimer = window.setTimeout(() => commit(pending ?? latest.current.view), 250);
    };

    over.addEventListener('mousedown', onMouseDown);
    over.addEventListener('click', onClick);
    over.addEventListener('pointerdown', onPointerDown);
    over.addEventListener('pointermove', onPointerMove);
    over.addEventListener('pointerup', onPointerEnd);
    over.addEventListener('pointercancel', onPointerEnd);
    over.addEventListener('wheel', onWheel, { passive: false });
    const releaseTap = keepTappedValues(chart);

    // The window's height matters too: a chart on a wide page is no taller than fits on the screen.
    const fit = () => {
      const w = Math.max(260, el.clientWidth);
      const h = heightFor(w, compact);
      if (w !== chart.width || h !== chart.height) chart.setSize({ width: w, height: h });
    };
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    window.addEventListener('resize', fit);
    return () => {
      window.removeEventListener('resize', fit);
      window.clearTimeout(ready);
      window.clearTimeout(wheelTimer);
      window.clearTimeout(tapTimer);
      window.cancelAnimationFrame(raf);
      window.cancelAnimationFrame(hotRaf);
      ro.disconnect();
      releaseTap();
      plotWrap?.removeEventListener('pointermove', onTitlePointer, true);
      for (const type of TAP_MOUSE) plotWrap?.removeEventListener(type, onTitleMouse, true);
      plotWrap?.removeEventListener('mouseleave', onTitleLeave);
      document.removeEventListener('pointerdown', onTitleDown, true);
      over.removeEventListener('mousedown', onMouseDown);
      over.removeEventListener('click', onClick);
      over.removeEventListener('pointerdown', onPointerDown);
      over.removeEventListener('pointermove', onPointerMove);
      over.removeEventListener('pointerup', onPointerEnd);
      over.removeEventListener('pointercancel', onPointerEnd);
      over.removeEventListener('wheel', onWheel);
      el.style.minHeight = `${el.offsetHeight}px`;
      chart.destroy();
      tooltip?.hide();
      plot.current = null;
      commitRef.current = null;
      cur.bandKey = '';
      setBandLabels([]);
      cur.refreshHot = () => {};
      cur.hoverId = null;
      cur.hot = [];
      setHot([]);
      window.requestAnimationFrame(() => (el.style.minHeight = ''));
    };
    // The plot is rebuilt only when its series change; data and the window go through the effects below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  useEffect(() => {
    const chart = plot.current;
    if (!chart) return;
    ignoreSelect.current = true;
    chart.setData(data, false);
    const v = latest.current.view;
    chart.setScale('x', { min: v.from / 1000, max: v.to / 1000 });
    const last = (data[0] as number[]).length - 1;
    if (last >= 0 && chart.cursor.left !== undefined && chart.cursor.left < 0) chart.setLegend({ idx: last });
    const t = window.setTimeout(() => (ignoreSelect.current = false));
    return () => window.clearTimeout(t);
  }, [data]);

  useEffect(() => {
    const next = { from, to };
    if (sameWindow(next, latest.current.view)) return;
    latest.current.view = next;
    plot.current?.setScale('x', { min: from / 1000, max: to / 1000 });
  }, [from, to]);

  const annKey = (annotations ?? []).map((a) => `${a.ts}-${a.endTs ?? ''}:${a.title ?? a.label}:${a.color ?? ''}`).join('|');
  const titleKey = titles.map((x) => x.lane).join();
  useEffect(() => {
    // The title bars' lanes come off the plot's height.
    plot.current?.redraw(false, true);
  }, [og, targetFg, annKey, titleKey]);

  // The excluded range's popover closes on a click or tap anywhere else (on the plot, the tap handler decides).
  useEffect(() => {
    latest.current.refreshHot();
    if (!openBand) return;
    const onDown = (e: PointerEvent) => {
      if (!(e.target instanceof Element) || e.target.closest('.chart-band-pop, .chart-band-label')) return;
      if (wrap.current?.contains(e.target) && e.target.closest('.u-over')) return;
      setOpenBand(null);
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [openBand]);

  useImperativeHandle(
    ref,
    () => ({
      exportPng: async ({ title, subtitle, fileName }) => {
        const chart = plot.current;
        if (!chart) throw new Error(t('The chart is still loading'));
        const legend = legendItems.current.filter((_l, i) => chart.series[i + 1]?.show !== false);
        if (latest.current.bandKey) legend.push({ label: t('Excluded (estimated)'), color: cssVar('--muted'), dash: true });
        await exportChartPng(chart, { title, subtitle, legend, fileName });
      },
    }),
    [],
  );

  const zoomed = zoomable && isZoomed({ from, to }, bounds ?? { from, to });
  const zoomBy = (factor: number) => {
    const { view: v, bounds: b } = latest.current;
    commitRef.current?.(zoomWindow(v, (v.from + v.to) / 2, factor, b));
  };
  const panBy = (frac: number) => {
    const { view: v, bounds: b } = latest.current;
    commitRef.current?.(panWindow(v, (v.to - v.from) * frac, b));
  };
  const panTo = (edge: 'start' | 'end') => {
    const { view: v, bounds: b } = latest.current;
    const span = v.to - v.from;
    commitRef.current?.(clampWindow(edge === 'start' ? { from: b.from, to: b.from + span } : { from: b.to - span, to: b.to }, b));
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget || e.altKey || e.ctrlKey || e.metaKey) return;
    let handled = true;
    if (e.key === 'ArrowLeft') panBy(-0.25);
    else if (e.key === 'ArrowRight') panBy(0.25);
    else if (e.key === '+' || e.key === '=') zoomBy(0.5);
    else if (e.key === '-' || e.key === '_') zoomBy(2);
    else if ((e.key === '0' || e.key === 'Escape') && zoomed) resetRef.current();
    else if (e.key === 'Home') panTo('start');
    else if (e.key === 'End') panTo('end');
    else handled = false;
    if (handled) {
      e.preventDefault();
      e.stopPropagation();
    }
  };

  const openLabel = bandLabels.find((b) => b.id === openBand);
  const openExclusion = openLabel ? excluded.find((e) => e.id === openLabel.id) : undefined;
  return (
    <div
      ref={wrap}
      className={`chart-wrap${zoomable ? ' interactive' : ''}${zoomable && hasData ? ' zoomable' : ''}`}
      tabIndex={zoomable ? 0 : undefined}
      role="group"
      aria-label={label}
      aria-describedby={zoomable ? hintId : undefined}
      onKeyDown={zoomable ? onKeyDown : undefined}
    >
      <div ref={box} />
      <ChartTip ref={tip} />
      {!hasData && <div className="chart-empty">{t('No readings in this range yet')}</div>}
      {zoomable && (
        <span id={hintId} className="chart-sr">
          {t('Arrow keys move along the chart, plus and minus zoom, 0 shows it all.')}
        </span>
      )}
      {zoomable && hasData && (
        <div className="chart-zoom" role="group" aria-label={t('Zoom')}>
          <button type="button" className="icon-btn" aria-label={t('Zoom in')} title={t('Zoom in (+)')} onClick={() => zoomBy(0.5)}>
            <Icon name="plus" size={15} />
          </button>
          <button
            type="button"
            className="icon-btn"
            aria-label={t('Zoom out')}
            title={t('Zoom out (−)')}
            disabled={!zoomed}
            onClick={() => zoomBy(2)}
          >
            <MinusIcon />
          </button>
          {zoomed && (
            <button
              type="button"
              className="icon-btn"
              aria-label={t('Show it all')}
              title={t('Show it all (0)')}
              onClick={() => resetRef.current()}
            >
              <Icon name="refresh" size={14} />
            </button>
          )}
        </div>
      )}
      {bandLabels.map((b) => {
        const e = excluded.find((x) => x.id === b.id);
        if (!e) return null;
        const open = openBand === b.id;
        const mark = (key: 'labelId' | 'focusId', on: boolean) => {
          const l = latest.current;
          if (on) l[key] = b.id;
          else if (l[key] === b.id) l[key] = null;
          l.refreshHot();
        };
        return (
          <button
            key={b.id}
            type="button"
            className={`chart-band-label${b.narrow ? ' narrow' : ''}${b.below ? ' top' : ''}${open ? ' open' : ''}${hot.includes(b.id) ? ' shown' : ''}`}
            style={{ left: b.x, top: b.y }}
            aria-label={t('Excluded range: {range}', { range: rangeText(e.from, e.to) })}
            title={t('Excluded range: {range}', { range: rangeText(e.from, e.to) })}
            aria-expanded={open}
            onPointerEnter={() => mark('labelId', true)}
            onPointerLeave={() => mark('labelId', false)}
            onFocus={() => mark('focusId', true)}
            onBlur={() => mark('focusId', false)}
            onClick={() => setOpenBand(open ? null : b.id)}
          >
            <Icon name="eyeOff" size={12} />
            {!b.narrow && <span>{t('Excluded')}</span>}
          </button>
        );
      })}
      {openLabel && openExclusion && (
        <div
          className={`chart-pick chart-band-pop${openLabel.below ? ' below' : ''}`}
          style={{
            left: `clamp(8.5rem, ${openLabel.x}px, calc(100% - 8.5rem))`,
            top: openLabel.below ? openLabel.y + 22 : openLabel.y - 22,
          }}
          role="dialog"
          aria-label={t('Excluded range')}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.stopPropagation();
              setOpenBand(null);
              wrap.current?.focus();
            }
          }}
        >
          <div className="chart-pick-head">
            <strong>{t('Excluded range')}</strong>
            <button type="button" className="icon-btn" aria-label={t('Close')} onClick={() => setOpenBand(null)}>
              <Icon name="x" size={14} />
            </button>
          </div>
          <p className="chart-band-when">{rangeText(openExclusion.from, openExclusion.to)}</p>
          <p className="chart-band-what">{t('Drawn as a curve from the readings either side. The readings themselves are kept.')}</p>
          {onRemoveExclusion && (
            <div className="chart-pick-actions">
              <button
                type="button"
                className="btn small"
                autoFocus
                onClick={() => {
                  setOpenBand(null);
                  onRemoveExclusion(openExclusion);
                }}
              >
                <Icon name="undo" size={14} /> {t('Remove exclusion')}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

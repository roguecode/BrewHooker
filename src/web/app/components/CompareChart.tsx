import { useEffect, useMemo, useRef, useState } from 'react';
import uPlot, { type AlignedData, type Options } from 'uplot';
import 'uplot/dist/uPlot.min.css';
import { useUnits } from '../units';
import { useTheme } from '../theme';
import { fixed, num } from '../format';
import { t } from '../i18n';
import { ChartTip, type ChartTipHandle, type ChartTipRow } from './ChartTip';
import { Icon } from './Icon';
import { axisIncrs, plotHeight, stepDecimals } from './chartMath';
import { keepTappedValues } from './tapCursor';
import { currentPageWidth } from '../pageWidth';
import './CompareChart.css';

export interface CompareLine {
  id: string;
  label: string;
  color: string;
  /** Shown under the name in the legend (e.g. OG → FG, ABV). */
  detail?: string;
  hours: number[];
  /** SG. */
  gravity: (number | null)[];
  /** °C. */
  temperature: (number | null)[];
  /** The brew's events, by days since it started. */
  events?: CompareEvent[];
}

export interface CompareEvent {
  day: number;
  /** For one that lasts a while (a dry hop). */
  endDay?: number;
  label: string;
}

/** Height of each brew's row of events above the plot, CSS px. */
const LANE = 16;

/** Distinct colours for up to eight brews, readable on light and dark backgrounds. */
export const COMPARE_COLORS = ['#8b5cf6', '#f97316', '#10b981', '#3b82f6', '#ec4899', '#eab308', '#06b6d4', '#ef4444'];

const cssVar = (name: string, fallback: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
const heightFor = (width: number) =>
  plotHeight({ width, viewport: { width: window.innerWidth, height: window.innerHeight }, grow: currentPageWidth() !== 'standard' });

type UnitsNow = ReturnType<typeof useUnits>;
interface Reading {
  g: number | null;
  t: number | null;
}

/** A brew's reading nearest `day` days in (brews are sampled at different times, so rarely exactly on it), in the units shown. */
function readingAt(l: CompareLine, day: number, u: UnitsNow): Reading {
  if (l.hours.length === 0) return { g: null, t: null };
  const h = day * 24;
  let lo = 0;
  let hi = l.hours.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (l.hours[mid]! < h) lo = mid + 1;
    else hi = mid;
  }
  const i = lo > 0 && Math.abs(l.hours[lo - 1]! - h) < Math.abs(l.hours[lo]! - h) ? lo - 1 : lo;
  if (Math.abs(l.hours[i]! - h) > 2) return { g: null, t: null };
  const g = l.gravity[i] ?? null;
  const t = l.temperature[i] ?? null;
  return { g: g === null ? null : u.gravityValue(g), t: t === null ? null : u.tempValue(t) };
}

const gravityText = (g: number | null, u: UnitsNow) =>
  g === null ? '–' : u.gravity === 'plato' ? `${u.gravityNumber(g)} °P` : u.gravityNumber(g);
const tempText = (temp: number | null, u: UnitsNow) => (temp === null ? '–' : `${u.tempNumber(temp)}${u.tempLabel}`);

function readingText({ g, t: temp }: Reading, showTemp: boolean, u: UnitsNow): string {
  return showTemp ? `${gravityText(g, u)} · ${tempText(temp, u)}` : gravityText(g, u);
}

/** Several brews' gravity (and optionally temperature) overlaid by days since each started. */
export function CompareChart({ lines, showTemp }: { lines: CompareLine[]; showTemp: boolean }) {
  const wrap = useRef<HTMLDivElement | null>(null);
  const box = useRef<HTMLDivElement | null>(null);
  const tip = useRef<ChartTipHandle | null>(null);
  const u = useUnits();
  const { look } = useTheme();
  const [cursor, setCursor] = useState<number | null>(null);
  const [focused, setFocused] = useState<string | null>(null);
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());

  /** The brews drawn, the one brought forward last so it's on top. */
  const shown = useMemo(() => {
    const visible = lines.filter((l) => !hidden.has(l.id));
    const front = visible.find((l) => l.id === focused);
    return front ? [...visible.filter((l) => l !== front), front] : visible;
  }, [lines, hidden, focused]);

  const data = useMemo<AlignedData>(() => {
    if (shown.length === 0) return [[]];
    const tables = shown.map((l) => {
      const cols: (number | null)[][] = [l.gravity.map((g) => (g === null ? null : u.gravityValue(g)))];
      if (showTemp) cols.push(l.temperature.map((t) => (t === null ? null : u.tempValue(t))));
      return [l.hours.map((h) => h / 24), ...cols] as AlignedData;
    });
    return uPlot.join(tables);
  }, [shown, showTemp, u]);

  useEffect(() => {
    const el = box.current;
    const tooltip = tip.current;
    if (!el || shown.length === 0) return;
    const faded = (l: CompareLine) => focused !== null && l.id !== focused;
    const lanes = lines.filter((l) => !hidden.has(l.id) && (l.events?.length ?? 0) > 0);
    const muted = cssVar('--muted', '#888');
    const grid = cssVar('--grid', 'rgba(128,128,128,0.15)');
    const axisBase = { stroke: muted, grid: { stroke: grid, width: 1 }, ticks: { show: false }, font: '11px system-ui, sans-serif' };
    /** Each brew's reading under the pointer, beside it. */
    const showTip = (p: uPlot) => {
      const w = wrap.current;
      const idx = p.cursor.idx;
      const x = p.cursor.left ?? -1;
      const day = idx == null ? undefined : p.data[0][idx];
      if (!w || day == null || x < 0) return tooltip?.hide();
      const rows: ChartTipRow[] = lines.flatMap((l) => {
        if (hidden.has(l.id)) return [];
        const r = readingAt(l, day, u);
        return r.g !== null || (showTemp && r.t !== null) ? [{ label: l.label, value: readingText(r, showTemp, u), color: l.color }] : [];
      });
      if (rows.length === 0) return tooltip?.hide();
      const o = p.over.getBoundingClientRect();
      const r = w.getBoundingClientRect();
      const top = o.top - r.top;
      tooltip?.show({
        x: o.left - r.left + x,
        y: top + (p.cursor.top ?? 0),
        area: { left: 0, top, right: r.width, bottom: top + o.height },
        title: t('{n} days in', { n: fixed(day, 1) }),
        rows,
      });
    };
    const series: Options['series'] = [{}];
    for (const l of shown) {
      const fade = faded(l);
      const front = focused === l.id;
      series.push({
        label: l.label,
        scale: 'g',
        stroke: fade ? `${l.color}40` : l.color,
        width: front ? 3 : 2.2,
        spanGaps: false,
        points: { show: false },
      });
      if (showTemp) {
        series.push({
          label: t('{name} temperature', { name: l.label }),
          scale: 't',
          stroke: fade ? `${l.color}26` : `${l.color}99`,
          width: 1.2,
          dash: [5, 4],
          points: { show: false },
        });
      }
    }
    const width = Math.max(260, el.clientWidth);
    const opts: Options = {
      width,
      height: heightFor(width) + lanes.length * LANE,
      padding: [12 + lanes.length * LANE, 8, 0, 4],
      legend: { show: false },
      cursor: { drag: { x: false, y: false }, points: { size: 6 } },
      scales: {
        x: { time: false },
        g: {
          auto: true,
          range: (_p, min, max) => (min === max ? [min - 0.005, max + 0.005] : [min - (max - min) * 0.06, max + (max - min) * 0.06]),
        },
        t: {
          auto: true,
          range: (_p, min, max) => (min === max ? [min - 1, max + 1] : [min - (max - min) * 0.15, max + (max - min) * 0.15]),
        },
      },
      axes: [
        // i18n: "d" is days, on the chart's axis
        { ...axisBase, space: 50, values: (_p, vals) => vals.map((v) => t('{n} d', { n: num(v, 1, 0) })) },
        {
          ...axisBase,
          scale: 'g',
          size: 52,
          incrs: axisIncrs(u.gravityDecimals),
          values: (_p, vals) => vals.map((v) => u.gravityNumber(v)),
        },
        ...(showTemp
          ? [
              {
                ...axisBase,
                scale: 't',
                side: 1,
                size: 44,
                grid: { show: false },
                values: (_p: uPlot, vals: number[], _a: number, _s: number, incr: number) =>
                  vals.map((v) => `${fixed(v, stepDecimals(incr))}°`),
              },
            ]
          : []),
      ],
      series,
      hooks: {
        // Each brew's events in a row of its own above the plot, with a dashed line down through it.
        draw: [
          (p) => {
            const ctx = p.ctx;
            const px = uPlot.pxRatio;
            const { left, top, width: w, height: h } = p.bbox;
            ctx.save();
            ctx.font = `600 ${10 * px}px system-ui, sans-serif`;
            ctx.textBaseline = 'middle';
            lanes.forEach((l, row) => {
              const alpha = faded(l) ? 0.25 : 1;
              const y = top - (lanes.length - row) * LANE * px;
              const xs = [...(l.events ?? [])]
                .sort((a, b) => a.day - b.day)
                .map((e) => ({ e, x: p.valToPos(e.day, 'x', true) }))
                .filter(({ x }) => x >= left && x <= left + w);
              let prevEnd = left;
              xs.forEach(({ e, x }, i) => {
                // A label stops where the brew's next event starts; one with no room there goes on the left of its line.
                const room = (xs[i + 1]?.x ?? left + w) - x - 2 * px;
                const textW = ctx.measureText(e.label).width + 10 * px;
                const end = e.endDay === undefined ? x : p.valToPos(e.endDay, 'x', true);
                const want = Math.max(end - x, textW);
                const flip = want > room && e.endDay === undefined && x - textW >= prevEnd + 2 * px;
                const chipX = flip ? x - textW : x;
                const chipW = flip ? textW : Math.max(2 * px, Math.min(want, room));
                prevEnd = chipX + chipW;
                ctx.globalAlpha = alpha * 0.5;
                ctx.strokeStyle = l.color;
                ctx.lineWidth = px;
                ctx.setLineDash([3 * px, 3 * px]);
                ctx.beginPath();
                ctx.moveTo(x, y + LANE * px - 2 * px);
                ctx.lineTo(x, top + h);
                ctx.stroke();
                ctx.setLineDash([]);
                ctx.globalAlpha = alpha;
                ctx.fillStyle = `${l.color}33`;
                ctx.fillRect(chipX, y + px, chipW, (LANE - 3) * px);
                ctx.fillStyle = l.color;
                ctx.fillRect(flip ? x - 2 * px : x, y + px, 2 * px, (LANE - 3) * px);
                ctx.save();
                ctx.beginPath();
                ctx.rect(chipX, y, chipW, LANE * px);
                ctx.clip();
                ctx.fillText(e.label, chipX + (flip ? 3 : 5) * px, y + ((LANE - 1) / 2) * px);
                ctx.restore();
              });
            });
            ctx.restore();
          },
        ],
        setCursor: [
          (p) => {
            setCursor(p.cursor.idx ?? null);
            showTip(p);
          },
        ],
      },
    };
    const chart = new uPlot(opts, data, el);
    const releaseTap = keepTappedValues(chart);
    const fit = () => {
      const w = Math.max(260, el.clientWidth);
      const h = heightFor(w) + lanes.length * LANE;
      if (w !== chart.width || h !== chart.height) chart.setSize({ width: w, height: h });
    };
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    window.addEventListener('resize', fit);
    return () => {
      window.removeEventListener('resize', fit);
      ro.disconnect();
      releaseTap();
      chart.destroy();
      tooltip?.hide();
    };
  }, [data, lines, shown, hidden, focused, showTemp, u, look]);

  const toggleHidden = (id: string) => {
    setHidden((h) => {
      const next = new Set(h);
      if (!next.delete(id)) next.add(id);
      return next;
    });
    if (focused === id) setFocused(null);
  };

  const day = cursor === null ? null : ((data[0] as number[])[cursor] ?? null);

  return (
    <div className="compare-chart">
      <div ref={wrap} className="compare-plot">
        <div ref={box} />
        <ChartTip ref={tip} />
      </div>
      <div className="compare-legend">
        {/* i18n: {n} always has one decimal */}
        {day !== null && <div className="compare-day num">{t('{n} days in', { n: fixed(day, 1) })}</div>}
        {lines.map((l) => {
          const off = hidden.has(l.id);
          const state = off ? ' off' : focused === l.id ? ' front' : focused !== null ? ' faded' : '';
          const r = day === null || off ? null : readingAt(l, day, u);
          const eye = off ? t('Show {name}', { name: l.label }) : t('Hide {name}', { name: l.label });
          return (
            <div key={l.id} className={`compare-key${state}`}>
              <button
                type="button"
                className="compare-pick"
                aria-pressed={focused === l.id}
                disabled={off}
                title={t('Bring to the front')}
                onClick={() => setFocused((f) => (f === l.id ? null : l.id))}
              >
                <span className="swatch" style={{ background: l.color }} />
                <span className="grow">
                  <strong>{l.label}</strong>
                  {l.detail && <small>{l.detail}</small>}
                </span>
                {r && (
                  <span className="compare-reading num small">
                    {gravityText(r.g, u)}
                    {showTemp && <small>{tempText(r.t, u)}</small>}
                  </span>
                )}
              </button>
              <button type="button" className="icon-btn" aria-label={eye} title={eye} onClick={() => toggleHidden(l.id)}>
                <Icon name={off ? 'eyeOff' : 'eye'} size={15} />
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}

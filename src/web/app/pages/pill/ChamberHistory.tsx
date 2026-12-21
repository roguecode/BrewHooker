import { useEffect, useImperativeHandle, useMemo, useRef, useState, type CSSProperties, type Ref } from 'react';
import uPlot, { type AlignedData, type Options } from 'uplot';
import 'uplot/dist/uPlot.min.css';
import '../../components/CompareChart.css';
import type { History, Pill } from '@rapthooker/shared';
import { api, errorText } from '../../api';
import { useLive } from '../../live';
import { useUnits } from '../../units';
import { useTheme } from '../../theme';
import { href } from '../../router';
import { dateTime, fixed, timeAgo, useNow } from '../../format';
import { t } from '../../i18n';
import { Icon } from '../../components/Icon';
import { ChartTip, type ChartTipHandle, type ChartTipRow } from '../../components/ChartTip';
import type { ChartHandle } from '../../components/Chart';
import { EVENT_LABELS } from '../../components/annotations';
import { axisIncrs, plotHeight, skipImplausible, windowFromSelection } from '../../components/chartMath';
import { exportChartPng, type PngLegendItem } from '../../components/pngExport';
import { keepTappedValues } from '../../components/tapCursor';
import { currentPageWidth } from '../../pageWidth';
import { brewDay } from '../brews/brewText';

const LANE = 16;
const short = (s: string) => (s.length > 24 ? `${s.slice(0, 23).trimEnd()}…` : s);
const cssVar = (name: string, fallback: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
const heightFor = (width: number) =>
  plotHeight({ width, viewport: { width: window.innerWidth, height: window.innerHeight }, grow: currentPageWidth() !== 'standard' });

export type ChamberMetric = 'gravity' | 'temperature' | 'velocity';

/** Summary strip on a controller/chamber page showing the Pills/hydrometers linked to it. */
export function ChamberPillsPanel({ pill }: { pill: Pill }) {
  const { pills } = useLive();
  const u = useUnits();
  const now = useNow(15_000);
  const linked = useMemo(() => {
    const byId = new Map(pills.map((p) => [p.id, p]));
    return (pill.chamberPillIds ?? []).map((id) => byId.get(id)).filter((p): p is Pill => Boolean(p));
  }, [pills, pill.chamberPillIds]);

  if (linked.length === 0) return null;
  const ctlTemp = pill.live.latest?.temperature ?? null;

  return (
    <section className="panel" aria-label={t('Devices in here')}>
      <div className="panel-head" style={{ marginBottom: '0.6rem' }}>
        <div>
          <h2>
            <Icon name="droplet" /> {pill.kind === 'ferm-chamber' ? t('In this chamber') : t('Linked devices')}
          </h2>
        </div>
      </div>
      <ul className="pill-rows" style={{ margin: 0 }}>
        {linked.map((p) => {
          const r = p.live.latest;
          const v = r?.velocity ?? null;
          const abv = p.brew?.stats.abv ?? null;
          const diff = ctlTemp !== null && r && r.temperature !== null ? r.temperature - ctlTemp : null;
          return (
            <li key={p.id} className={`pill-row${p.live.online ? '' : ' offline'}`} style={{ '--pill': p.color } as CSSProperties}>
              <span className="pill-row-swatch" aria-hidden="true" />
              <div className="pill-row-name">
                <a className="card-link" href={href.pill(p.id)}>
                  {p.name}
                </a>
                <span className="sub">
                  <span className={`status-dot${p.live.online ? ' on' : ''}`} aria-hidden="true" />
                  {p.brew ? `${p.brew.name} · ${brewDay(p.brew.startedAt, now)}` : t('No brew')} · {timeAgo(p.live.lastReadingAt, now)}
                </span>
              </div>
              <div className="pill-row-val main">
                <span className="k">{t('Gravity')}</span>
                <span className="v">{u.gravityText(r?.gravity)}</span>
              </div>
              <div className="pill-row-val">
                <span className="k">{t('Wort temp')}</span>
                <span className="v">
                  {u.tempText(r?.temperature)}
                  {diff !== null && Math.abs(diff) >= 0.1 && (
                    <small className="muted">
                      {' '}
                      ({diff > 0 ? '+' : ''}
                      {u.tempNumber(u.tempValue(ctlTemp! + diff) - u.tempValue(ctlTemp!))}
                      {u.tempLabel})
                    </small>
                  )}
                </span>
              </div>
              <div className="pill-row-val wide">
                <span className="k">{t('Velocity')}</span>
                <span className="v">
                  {v === null ? '–' : `${v > 0 ? '+' : ''}${fixed(v, 1)}`}
                  {v !== null && <small> {t('pts/day')}</small>}
                </span>
              </div>
              <div className="pill-row-val wide">
                <span className="k">ABV</span>
                <span className="v">{abv === null ? '–' : `${fixed(abv, 1)}%`}</span>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

interface ReadingSample {
  g: number | null;
  t: number | null;
  v: number | null;
}

/** Nearest reading in `h` within `maxGapSec` of `tsSec`. */
function sampleAt(h: History | undefined, tsSec: number, maxGapSec: number, u: ReturnType<typeof useUnits>): ReadingSample {
  if (!h || h.ts.length === 0) return { g: null, t: null, v: null };
  const targetMs = tsSec * 1000;
  let lo = 0;
  let hi = h.ts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (h.ts[mid]! < targetMs) lo = mid + 1;
    else hi = mid;
  }
  const i = lo > 0 && Math.abs(h.ts[lo - 1]! - targetMs) < Math.abs(h.ts[lo]! - targetMs) ? lo - 1 : lo;
  if (Math.abs(h.ts[i]! - targetMs) > maxGapSec * 1000) return { g: null, t: null, v: null };
  const implausible = h.implausible?.[i] ?? false;
  const rawG = implausible ? null : (h.gravity[i] ?? null);
  const rawT = h.temperature[i] ?? null;
  const rawV = implausible ? null : (h.velocity[i] ?? null);
  return {
    g: rawG === null ? null : u.gravityValue(rawG),
    t: rawT === null ? null : u.tempValue(rawT),
    v: rawV,
  };
}

export function ChamberHistoryChart({
  ref,
  controller,
  linkedPills,
  from,
  to,
  metrics,
  onZoom,
  onResetZoom,
}: {
  ref?: Ref<ChartHandle>;
  controller: Pill;
  linkedPills: Pill[];
  from: number;
  to: number;
  metrics: readonly ChamberMetric[];
  onZoom?: (from: number, to: number) => void;
  onResetZoom?: () => void;
}) {
  const wrap = useRef<HTMLDivElement | null>(null);
  const box = useRef<HTMLDivElement | null>(null);
  const plotRef = useRef<uPlot | null>(null);
  const legendRef = useRef<PngLegendItem[]>([]);
  const tip = useRef<ChartTipHandle | null>(null);
  const { toast } = useLive();
  const u = useUnits();
  const { look } = useTheme();

  const [histories, setHistories] = useState<Record<string, History>>({});
  const [loading, setLoading] = useState(false);
  const [cursorTs, setCursorTs] = useState<number | null>(null);
  const [focused, setFocused] = useState<string | null>(null);
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());

  const showGravity = metrics.includes('gravity');
  const showTemp = metrics.includes('temperature');
  const showVelocity = metrics.includes('velocity');

  const allDevices = useMemo(() => [controller, ...linkedPills], [controller, linkedPills]);
  const idsKey = allDevices.map((d) => `${d.id}:${d.live.lastReadingAt ?? 0}`).join(',');

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    Promise.all(allDevices.map(async (d) => [d.id, await api.history(d.id, from, to, 1200, true)] as const))
      .then((entries) => {
        if (cancelled) return;
        setHistories(Object.fromEntries(entries));
      })
      .catch((err) => {
        if (!cancelled) toast({ tone: 'error', title: t("Couldn't load the history: {error}", { error: errorText(err) }) });
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [idsKey, from, to]); // eslint-disable-line react-hooks/exhaustive-deps

  const visibleDevices = useMemo(() => {
    const vis = allDevices.filter((d) => !hidden.has(d.id));
    const front = vis.find((d) => d.id === focused);
    return front ? [...vis.filter((d) => d !== front), front] : vis;
  }, [allDevices, hidden, focused]);

  const built = useMemo(() => {
    const tables: AlignedData[] = [];
    const seriesMeta: { s: uPlot.Series; png: PngLegendItem }[] = [];

    for (const dev of visibleDevices) {
      const h = histories[dev.id];
      if (!h || h.ts.length === 0) continue;
      const isCtl = dev.id === controller.id;
      const fade = focused !== null && dev.id !== focused;
      const front = focused === dev.id;
      const cols: (number | null)[][] = [];

      if (isCtl) {
        if (showTemp) {
          cols.push(h.temperature.map((v) => (v === null ? null : u.tempValue(v))));
          const label = t('{name} (probe)', { name: dev.name });
          seriesMeta.push({
            s: {
              label,
              scale: 't',
              stroke: fade ? `${dev.color}40` : dev.color,
              width: front ? 3 : 2.3,
              spanGaps: false,
              points: { show: false },
            },
            png: { label, color: dev.color },
          });
        }
      } else {
        if (showGravity) {
          const cleanG = skipImplausible(
            h.gravity.map((g) => (g === null ? null : u.gravityValue(g))),
            h.implausible,
          ).map((v) => v ?? null);
          cols.push(cleanG);
          const label = `${dev.name} · ${t('Gravity')}`;
          seriesMeta.push({
            s: {
              label,
              scale: 'g',
              stroke: fade ? `${dev.color}40` : dev.color,
              width: front ? 3 : 2.2,
              spanGaps: false,
              points: { show: false },
            },
            png: { label, color: dev.color },
          });
        }
        if (showTemp) {
          cols.push(h.temperature.map((v) => (v === null ? null : u.tempValue(v))));
          const label = `${dev.name} · ${t('Wort temp')}`;
          seriesMeta.push({
            s: {
              label,
              scale: 't',
              stroke: fade ? `${dev.color}30` : `${dev.color}cc`,
              width: front ? 2.2 : 1.5,
              dash: [6, 4],
              spanGaps: false,
              points: { show: false },
            },
            png: { label, color: dev.color, dash: true },
          });
        }
        if (showVelocity) {
          cols.push(skipImplausible(h.velocity, h.implausible).map((v) => v ?? null));
          const label = `${dev.name} · ${t('Velocity')}`;
          seriesMeta.push({
            s: {
              label,
              scale: 'v',
              stroke: fade ? `${dev.color}26` : `${dev.color}99`,
              width: 1.3,
              dash: [2, 4],
              spanGaps: false,
              points: { show: false },
            },
            png: { label, color: dev.color, dots: true },
          });
        }
      }

      if (cols.length > 0) {
        tables.push([h.ts.map((tMs) => tMs / 1000), ...cols] as AlignedData);
      }
    }

    const data: AlignedData = tables.length === 0 ? [[]] : tables.length === 1 ? tables[0]! : uPlot.join(tables);
    return { data, seriesMeta };
  }, [visibleDevices, histories, controller.id, focused, showGravity, showTemp, showVelocity, u]);

  legendRef.current = built.seriesMeta.map((m) => m.png);

  useImperativeHandle(ref, () => ({
    exportPng: async ({ title, subtitle, fileName }) => {
      if (!plotRef.current) return;
      await exportChartPng(plotRef.current, { title, subtitle, legend: legendRef.current, fileName });
    },
  }));

  useEffect(() => {
    const el = box.current;
    const tooltip = tip.current;
    if (!el || built.data[0]?.length === 0) {
      plotRef.current = null;
      return;
    }

    const lanes = linkedPills
      .filter((p) => !hidden.has(p.id) && (p.brew?.events.some((e) => !e.hidden && e.at >= from && e.at <= to) ?? false))
      .map((p) => ({
        pill: p,
        events: (p.brew?.events ?? []).filter((e) => !e.hidden && e.at >= from && e.at <= to),
      }));

    const muted = cssVar('--muted', '#888');
    const grid = cssVar('--grid', 'rgba(128,128,128,0.15)');
    const axisBase = { stroke: muted, grid: { stroke: grid, width: 1 }, ticks: { show: false }, font: '11px system-ui, sans-serif' };

    const fmtG = (g: number | null) => (g === null ? '–' : u.gravity === 'plato' ? `${u.gravityNumber(g)} °P` : `${u.gravityNumber(g)} SG`);
    const fmtT = (temp: number | null) => (temp === null ? '–' : `${u.tempNumber(temp)} ${u.tempLabel}`);

    const showTip = (p: uPlot) => {
      const w = wrap.current;
      const idx = p.cursor.idx;
      const x = p.cursor.left ?? -1;
      const tsSec = idx == null ? undefined : p.data[0][idx];
      if (!w || tsSec == null || x < 0) return tooltip?.hide();
      const rows: ChartTipRow[] = [];
      if (!hidden.has(controller.id) && showTemp) {
        const s = sampleAt(histories[controller.id], tsSec, 1800, u);
        if (s.t !== null) rows.push({ label: controller.name, value: fmtT(s.t), color: controller.color });
      }
      for (const lp of linkedPills) {
        if (hidden.has(lp.id)) continue;
        const s = sampleAt(histories[lp.id], tsSec, 3600, u);
        const parts: string[] = [];
        if (showGravity && s.g !== null) parts.push(fmtG(s.g));
        if (showTemp && s.t !== null) parts.push(fmtT(s.t));
        if (showVelocity && s.v !== null) parts.push(`${s.v > 0 ? '+' : ''}${fixed(s.v, 1)} ${t('pts/day')}`);
        if (parts.length > 0) rows.push({ label: lp.name, value: parts.join(' · '), color: lp.color });
      }
      if (rows.length === 0) return tooltip?.hide();
      const o = p.over.getBoundingClientRect();
      const r = w.getBoundingClientRect();
      const top = o.top - r.top;
      tooltip?.show({
        x: o.left - r.left + x,
        y: top + (p.cursor.top ?? 0),
        area: { left: 0, top, right: r.width, bottom: top + o.height },
        title: dateTime(tsSec * 1000),
        rows,
      });
    };

    const width = Math.max(260, el.clientWidth);
    const opts: Options = {
      width,
      height: heightFor(width) + lanes.length * LANE,
      padding: [12 + lanes.length * LANE, 8, 0, 4],
      legend: { show: false },
      cursor: { drag: { x: Boolean(onZoom), y: false, setScale: false }, points: { size: 6 } },
      scales: {
        x: { time: true, range: () => [from / 1000, to / 1000] },
        g: {
          auto: true,
          range: (_p, min, max) => (min === max ? [min - 0.005, max + 0.005] : [min - (max - min) * 0.08, max + (max - min) * 0.08]),
        },
        t: {
          auto: true,
          range: (_p, min, max) => (min === max ? [min - 1, max + 1] : [min - (max - min) * 0.12, max + (max - min) * 0.12]),
        },
        v: {
          auto: true,
          range: (_p, min, max) => (min === max ? [min - 2, max + 2] : [min - (max - min) * 0.15, max + (max - min) * 0.15]),
        },
      },
      axes: [
        { ...axisBase, space: 64 },
        ...(showGravity
          ? [
              {
                ...axisBase,
                scale: 'g',
                size: 54,
                incrs: axisIncrs(u.gravityDecimals),
                values: (_p: uPlot, vals: number[]) => vals.map((v) => u.gravityNumber(v)),
              },
            ]
          : []),
        ...(showTemp
          ? [
              {
                ...axisBase,
                scale: 't',
                side: showGravity ? 1 : 3,
                size: 46,
                grid: { show: !showGravity, stroke: grid, width: 1 },
                values: (_p: uPlot, vals: number[]) => vals.map((v) => `${fixed(v, 1)}°`),
              },
            ]
          : []),
      ],
      series: [{}, ...built.seriesMeta.map((m) => m.s)],
      hooks: {
        draw: [
          (p) => {
            if (lanes.length === 0) return;
            const ctx = p.ctx;
            const px = uPlot.pxRatio;
            const { left, top, width: w, height: h } = p.bbox;
            ctx.save();
            ctx.font = `600 ${10 * px}px system-ui, sans-serif`;
            ctx.textBaseline = 'middle';
            lanes.forEach(({ pill: lp, events }, row) => {
              const alpha = focused !== null && lp.id !== focused ? 0.25 : 1;
              const y = top - (lanes.length - row) * LANE * px;
              const xs = [...events]
                .sort((a, b) => a.at - b.at)
                .map((e) => ({
                  e,
                  x: p.valToPos(e.at / 1000, 'x', true),
                  label: e.kind === 'note' && e.text.trim() ? short(e.text.trim()) : t(EVENT_LABELS[e.kind] ?? 'Note'),
                }))
                .filter(({ x }) => x >= left && x <= left + w);
              let prevEnd = left;
              xs.forEach(({ e, x, label }, i) => {
                const room = (xs[i + 1]?.x ?? left + w) - x - 2 * px;
                const textW = ctx.measureText(label).width + 10 * px;
                const end = e.endAt == null ? x : p.valToPos(e.endAt / 1000, 'x', true);
                const want = Math.max(end - x, textW);
                const flip = want > room && e.endAt == null && x - textW >= prevEnd + 2 * px;
                const chipX = flip ? x - textW : x;
                const chipW = flip ? textW : Math.max(2 * px, Math.min(want, room));
                prevEnd = chipX + chipW;
                ctx.globalAlpha = alpha * 0.5;
                ctx.strokeStyle = lp.color;
                ctx.lineWidth = px;
                ctx.setLineDash([3 * px, 3 * px]);
                ctx.beginPath();
                ctx.moveTo(x, y + LANE * px - 2 * px);
                ctx.lineTo(x, top + h);
                ctx.stroke();
                ctx.setLineDash([]);
                ctx.globalAlpha = alpha;
                ctx.fillStyle = `${lp.color}33`;
                ctx.fillRect(chipX, y + px, chipW, (LANE - 3) * px);
                ctx.fillStyle = lp.color;
                ctx.fillRect(flip ? x - 2 * px : x, y + px, 2 * px, (LANE - 3) * px);
                ctx.save();
                ctx.beginPath();
                ctx.rect(chipX, y, chipW, LANE * px);
                ctx.clip();
                ctx.fillText(label, chipX + (flip ? 3 : 5) * px, y + ((LANE - 1) / 2) * px);
                ctx.restore();
              });
            });
            ctx.restore();
          },
        ],
        setSelect: [
          (p) => {
            if (!onZoom || p.select.width < 8) return;
            const cur = { from, to };
            const sel = windowFromSelection(cur, p.select.left, p.select.width, p.over.clientWidth, cur);
            p.setSelect({ left: 0, width: 0, top: 0, height: 0 }, false);
            if (sel) onZoom(sel.from, sel.to);
          },
        ],
        setCursor: [
          (p) => {
            const idx = p.cursor.idx;
            setCursorTs(idx == null ? null : ((p.data[0] as number[])[idx] ?? null));
            showTip(p);
          },
        ],
      },
    };

    const chart = new uPlot(opts, built.data, el);
    plotRef.current = chart;
    const releaseTap = keepTappedValues(chart);
    const onDblClick = () => onResetZoom?.();
    chart.over.addEventListener('dblclick', onDblClick);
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
      chart.over.removeEventListener('dblclick', onDblClick);
      ro.disconnect();
      releaseTap();
      chart.destroy();
      plotRef.current = null;
      tooltip?.hide();
    };
  }, [
    built,
    controller,
    linkedPills,
    histories,
    hidden,
    focused,
    showGravity,
    showTemp,
    showVelocity,
    from,
    to,
    onZoom,
    onResetZoom,
    u,
    look,
  ]);

  const toggleHidden = (id: string) => {
    setHidden((h) => {
      const next = new Set(h);
      if (!next.delete(id)) next.add(id);
      return next;
    });
    if (focused === id) setFocused(null);
  };

  return (
    <div className="compare-chart" style={{ opacity: loading && Object.keys(histories).length === 0 ? 0.5 : 1 }}>
      {built.data[0]?.length ? (
        <div ref={wrap} className="compare-plot">
          <div ref={box} />
          <ChartTip ref={tip} />
        </div>
      ) : (
        <p className="muted small" style={{ padding: '2rem 0', textAlign: 'center' }}>
          {loading ? t('Loading…') : t('No readings in this range yet.')}
        </p>
      )}

      <div className="compare-legend">
        {cursorTs !== null && <div className="compare-day num">{dateTime(cursorTs * 1000)}</div>}
        {allDevices.map((dev) => {
          const isCtl = dev.id === controller.id;
          const off = hidden.has(dev.id);
          const state = off ? ' off' : focused === dev.id ? ' front' : focused !== null ? ' faded' : '';
          const cur = cursorTs !== null && !off ? sampleAt(histories[dev.id], cursorTs, isCtl ? 1800 : 3600, u) : null;
          const live = dev.live.latest;
          const tempVal = cur
            ? cur.t === null
              ? null
              : `${u.tempNumber(cur.t)}${u.tempLabel}`
            : live
              ? u.tempText(live.temperature)
              : null;
          const gravVal = isCtl
            ? null
            : cur
              ? cur.g === null
                ? null
                : u.gravity === 'plato'
                  ? `${u.gravityNumber(cur.g)} °P`
                  : u.gravityNumber(cur.g)
              : live
                ? u.gravityText(live.gravity)
                : null;
          const subtitle = isCtl
            ? dev.probeOnly
              ? t('Built-in probe')
              : t('Control temperature')
            : dev.brew
              ? `${dev.brew.name} · ${t('dashed: wort temp')}`
              : t('Solid: gravity · dashed: wort temp');
          const eye = off ? t('Show {name}', { name: dev.name }) : t('Hide {name}', { name: dev.name });

          return (
            <div key={dev.id} className={`compare-key${state}`}>
              <button
                type="button"
                className="compare-pick"
                aria-pressed={focused === dev.id}
                disabled={off}
                title={t('Bring to the front')}
                onClick={() => setFocused((f) => (f === dev.id ? null : dev.id))}
              >
                <span className="swatch" style={{ background: dev.color }} />
                <span className="grow">
                  <strong>{dev.name}</strong>
                  <small>{subtitle}</small>
                </span>
                {!off && (
                  <span className="compare-reading num">
                    {gravVal && <strong>{gravVal}</strong>}
                    {tempVal && <small>{tempVal}</small>}
                  </span>
                )}
              </button>
              <button type="button" className="btn icon small" aria-label={eye} title={eye} onClick={() => toggleHidden(dev.id)}>
                <Icon name={off ? 'eyeOff' : 'eye'} size={15} />
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}

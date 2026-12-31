import { useCallback, useMemo, useRef, useState } from 'react';
import {
  fillHistory,
  isRaptController,
  isTemperatureOnly,
  measuresPressure,
  windowsIn,
  type ContainerKind,
  type Pill,
} from '@rapthooker/shared';
import { api, errorText } from '../../api';
import { historyGapMs, measuredByKey, useHistoryRange, useZoomableHistory } from '../../hooks';
import { useLive } from '../../live';
import { useUnits } from '../../units';
import { dateTime } from '../../format';
import { Icon } from '../../components/Icon';
import { CollapsiblePanel, usePanelOpen } from '../../components/CollapsiblePanel';
import { t } from '../../i18n';
import { Chart, SERIES, type ChartHandle, type SeriesKey } from '../../components/Chart';
import { OverviewStrip } from '../../components/OverviewStrip';
import { RangePicker } from '../../components/RangePicker';
import { alertAnnotations, brewAnnotations, kegAnnotations } from '../../components/annotations';
import { AlertsToggle, useAlertEvents, useShowAlerts } from '../../components/ChartAlerts';
import { clampWindow, contextWindow, isZoomed, pngFileName, SMOOTHING_STEPS_MS, type TimeWindow } from '../../components/chartMath';
import { ExcludeRangeButton, ExclusionsToggle, useRemoveExclusion, useShowExclusions } from '../../components/ExclusionControls';
import { SmoothingStepper, useChartSmoothing } from '../../components/ChartSmoothing';
import { kegName } from '../devices/keg';
import { ChamberHistoryChart, type ChamberMetric } from './ChamberHistory';
import { useKegs } from './KegPanel';
import './pill.css';

const SERIES_KEY = 'rapthooker.series';
/** A thermometer only has these, and keeps its own choice of them. */
const THERMOMETER_SERIES: readonly SeriesKey[] = ['temperature', 'rssi'];
const THERMOMETER_SERIES_KEY = 'rapthooker.series.thermometer';
/** A Laser Level likewise. */
const LASER_SERIES: readonly SeriesKey[] = ['volume', 'temperature', 'battery', 'rssi'];
const LASER_SERIES_KEY = 'rapthooker.series.laser';
/** A scale likewise (a keg's volume only for a keg, which keeps a choice of its own, and its weight beside its pours). */
const SCALE_SERIES: readonly SeriesKey[] = ['contents', 'volume', 'weighed', 'rssi'];
const SCALE_SERIES_KEY = 'rapthooker.series.scale';
/** A Pressure Controller likewise. Its temperature is its own (warmed by its electronics), so it starts hidden. */
const PRESSURE_SERIES: readonly SeriesKey[] = ['pressure', 'temperature', 'rssi'];
const PRESSURE_SERIES_KEY = 'rapthooker.series.pressure';
/** What a hydrometer can chart (what's in a keg or cylinder and a Pressure Controller's pressure aren't). */
const HYDROMETER_SERIES: readonly SeriesKey[] = SERIES.map((s) => s.key).filter(
  (k) => k !== 'volume' && k !== 'contents' && k !== 'weighed' && k !== 'pressure',
);

/** The lines a kind of device can have, where its choice of them is kept, and what's shown at first. */
const seriesFor = (
  kind: Pill['kind'],
  container?: ContainerKind,
  byPours = true,
): { offered: readonly SeriesKey[]; key: string; fallback: SeriesKey[] } => {
  if (kind === 'scale') {
    const keg = container === 'keg';
    return {
      offered: SCALE_SERIES.filter((k) => (k !== 'volume' || keg) && (k !== 'weighed' || (keg && byPours))),
      key: keg ? `${SCALE_SERIES_KEY}.keg` : SCALE_SERIES_KEY,
      fallback: [keg ? 'volume' : 'contents'],
    };
  }
  return isTemperatureOnly(kind)
    ? { offered: THERMOMETER_SERIES, key: THERMOMETER_SERIES_KEY, fallback: ['temperature'] }
    : kind === 'laser-level'
      ? { offered: LASER_SERIES, key: LASER_SERIES_KEY, fallback: ['volume'] }
      : measuresPressure(kind)
        ? { offered: PRESSURE_SERIES, key: PRESSURE_SERIES_KEY, fallback: ['pressure'] }
        : kind === 'tilt'
          ? {
              offered: HYDROMETER_SERIES.filter((k) => k !== 'battery' && k !== 'tilt'),
              key: SERIES_KEY,
              fallback: ['gravity', 'temperature'],
            }
          : { offered: HYDROMETER_SERIES, key: SERIES_KEY, fallback: ['gravity', 'temperature'] };
};

const loadSeries = (kind: Pill['kind'], container?: ContainerKind): SeriesKey[] => {
  const { offered, key, fallback } = seriesFor(kind, container);
  try {
    const s = JSON.parse(localStorage.getItem(key) ?? 'null') as SeriesKey[] | null;
    const allowed = s?.filter((k) => offered.includes(k));
    return Array.isArray(allowed) && allowed.length ? allowed : fallback;
  } catch {
    return fallback;
  }
};

export function HistoryPanel({ pill }: { pill: Pill }) {
  const { isOwner, pills, toast } = useLive();
  const u = useUnits();
  const [open, toggleOpen] = usePanelOpen('pill.history', true);
  const linkedPills = useMemo(() => {
    if (!isRaptController(pill.kind)) return [];
    const byId = new Map(pills.map((p) => [p.id, p]));
    return (pill.chamberPillIds ?? []).map((id) => byId.get(id)).filter((p): p is Pill => Boolean(p));
  }, [pill.kind, pill.chamberPillIds, pills]);
  const linkedBrewStart = useMemo(() => {
    const starts = linkedPills.map((p) => p.brew?.startedAt).filter((s): s is number => typeof s === 'number');
    return starts.length ? Math.min(...starts) : null;
  }, [linkedPills]);
  const [combinedMode, setCombinedMode] = useState(true);
  const [chamberMetrics, setChamberMetrics] = useState<ChamberMetric[]>(['gravity', 'temperature']);
  const showCombined = linkedPills.length > 0 && combinedMode;

  const brew = pill.brew;
  // The beer on tap, or the cylinder that was put on.
  const keg = pill.keg ?? pill.cylinder ?? null;
  const kegs = useKegs(open && (pill.kind === 'laser-level' || pill.kind === 'scale') ? pill.id : null);
  const thermometer = isTemperatureOnly(pill.kind);
  const pressure = measuresPressure(pill.kind);
  const container = pill.scale?.container;
  const firstAt = Math.min(
    pill.live.firstReadingAt ?? pill.createdAt,
    pill.createdAt,
    ...linkedPills.map((p) => p.live.firstReadingAt ?? p.createdAt),
  );
  const { preset, setPreset, custom, setCustom, range } = useHistoryRange({
    initial: brew || linkedBrewStart !== null ? 'brew' : keg ? 'keg' : '24h',
    firstAt,
    brewStart: brew?.startedAt ?? linkedBrewStart,
    kegStart: keg?.keggedAt ?? null,
  });
  const [view, setView] = useState<TimeWindow | null>(null);
  const [series, setSeries] = useState<SeriesKey[]>(() => loadSeries(pill.kind, container));
  // A scale's container can change while the page is open (a keg's volume only for a keg).
  const kind = pill.kind;
  const [exporting, setExporting] = useState(false);
  const chart = useRef<ChartHandle>(null);

  // A brew started (or a beer kegged up) while the page is open is shown from its start.
  const [shownBrew, setShownBrew] = useState(brew?.id ?? null);
  if ((brew?.id ?? null) !== shownBrew) {
    setShownBrew(brew?.id ?? null);
    if (brew) {
      setView(null);
      setPreset('brew');
    }
  }
  const [shownKeg, setShownKeg] = useState(keg?.id ?? null);
  if ((keg?.id ?? null) !== shownKeg) {
    setShownKeg(keg?.id ?? null);
    if (keg) {
      setView(null);
      setPreset('keg');
    }
  }

  const gapMs = historyGapMs(pill.live.intervalSec);
  const m = pill.model;
  const [showExclusions, setShowExclusions] = useShowExclusions();
  // With exclusions shown, the hub leaves the excluded readings out of averages, smoothing and velocity too.
  const leaveOut = showExclusions && (pill.exclusions?.length ?? 0) > 0;
  const reloadKey = [
    pill.offsets.gravity,
    pill.offsets.temperature,
    m.gravitySource,
    (m.tiltPoly ?? []).join(','),
    m.velocitySource,
    m.velocityHours,
    m.smoothing,
    leaveOut ? (pill.exclusions ?? []).map((e) => `${e.from}-${e.to}`).join(',') : '',
    measuredByKey(pill),
    // Kegs that are over, which may have been put right.
    (kegs ?? []).map((k) => (k.endedAt === null ? '' : `${k.keggedAt}-${k.endedAt}:${JSON.stringify(k.container ?? k.vessel)}`)).join(','),
  ].join('|');
  const { overview, history, bounds, loading, error } = useZoomableHistory(open ? pill.id : null, range, view, {
    points: 1500,
    gapMs,
    reloadKey,
    exclude: leaveOut,
  });
  // The weight's own line is only offered beside a keg that goes by its pours.
  const byPours = history?.weighed !== undefined || keg?.leftContents !== undefined;
  const lines = seriesFor(kind, container, byPours);
  const offered = SERIES.filter((s) => lines.offered.includes(s.key));
  const shownSeries = useMemo(() => {
    const l = seriesFor(kind, container, byPours);
    const s = series.filter((k) => l.offered.includes(k));
    // (All of them turned off is a choice; none that this device has isn't.)
    return s.length || !series.length ? s : l.fallback;
  }, [series, kind, container, byPours]);
  const win = view ? clampWindow(view, bounds) : bounds;
  const zoomed = view !== null && isZoomed(win, bounds);

  const [showAlerts, setShowAlerts] = useShowAlerts();
  const alertEvents = useAlertEvents(open ? pill.id : null);
  const alertsHere = alertEvents.some((e) => !e.hidden && e.at >= bounds.from && e.at <= bounds.to);
  const annotations = useMemo(
    () => [...brewAnnotations(brew, alertEvents), ...kegAnnotations(kegs), ...(showAlerts ? alertAnnotations(alertEvents) : [])],
    [brew, kegs, showAlerts, alertEvents],
  );
  const [smoothing, setSmoothing] = useChartSmoothing();

  const removeExclusion = useRemoveExclusion(pill);
  const exclusionsHere = windowsIn(pill.exclusions, bounds);
  const excluding = showExclusions && exclusionsHere.length > 0;
  const exclusionKey = excluding ? exclusionsHere.map((e) => `${e.from}-${e.to}`).join(',') : '';
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const overviewShown = useMemo(() => (excluding ? fillHistory(overview, exclusionsHere) : overview), [overview, exclusionKey]);

  const onZoom = useCallback(
    (from: number, to: number) => {
      const next = { from, to };
      setView(isZoomed(next, bounds) ? next : null);
    },
    [bounds],
  );
  const resetZoom = useCallback(() => setView(null), []);

  const toggle = (k: SeriesKey) => {
    const next = shownSeries.includes(k) ? shownSeries.filter((s) => s !== k) : [...shownSeries, k];
    const ordered = SERIES.map((s) => s.key).filter((s) => next.includes(s));
    setSeries(ordered);
    localStorage.setItem(lines.key, JSON.stringify(ordered));
  };

  const exportPng = async () => {
    setExporting(true);
    try {
      await chart.current?.exportPng({
        title: brew ? `${pill.name} · ${brew.name}` : keg ? `${pill.name} · ${kegName(keg)}` : pill.name,
        subtitle: `${dateTime(win.from)} – ${dateTime(win.to)}`,
        fileName: pngFileName(pill.name, Date.now()),
      });
    } catch (err) {
      toast({ tone: 'error', title: t("Couldn't save the image"), body: errorText(err) });
    } finally {
      setExporting(false);
    }
  };

  return (
    <CollapsiblePanel
      open={open}
      onToggle={toggleOpen}
      label={t('History')}
      className="pill-history"
      title={
        <>
          <Icon name="activity" /> {t('History')}
        </>
      }
      lead={open && t('Drag across the chart or pinch to zoom; double-tap to see it all. Gaps are times nothing was recorded.')}
      actions={
        <>
          {open && (
            <button
              type="button"
              className="btn small"
              onClick={() => void exportPng()}
              disabled={exporting || (!showCombined && !history?.ts.length)}
            >
              <Icon name="download" size={16} /> PNG
            </button>
          )}
          <a className="btn small" href={api.pillCsvUrl(pill.id)} download>
            <Icon name="download" size={16} /> CSV
          </a>
        </>
      }
    >
      <div className="chart-toolbar">
        <RangePicker
          preset={preset}
          custom={custom}
          hasBrew={!!brew || (showCombined && linkedBrewStart !== null)}
          hasKeg={pill.cylinder && !pill.keg ? 'co2' : !!keg}
          onPreset={(p) => {
            setView(null);
            setPreset(p);
          }}
          onCustom={(w) => {
            setView(null);
            setCustom(w);
          }}
        />
        {linkedPills.length > 0 && (
          <div className="chips" role="group" aria-label={t('Chart view')}>
            <button
              type="button"
              className={`chip${combinedMode ? ' on' : ''}`}
              aria-pressed={combinedMode}
              onClick={() => setCombinedMode(true)}
            >
              {t('With linked pills')}
            </button>
            <button
              type="button"
              className={`chip${!combinedMode ? ' on' : ''}`}
              aria-pressed={!combinedMode}
              onClick={() => setCombinedMode(false)}
            >
              {t('Controller only')}
            </button>
          </div>
        )}
      </div>
      {showCombined ? (
        <>
          <ChamberHistoryChart
            ref={chart}
            controller={pill}
            linkedPills={linkedPills}
            from={win.from}
            to={win.to}
            metrics={chamberMetrics}
            onZoom={onZoom}
            onResetZoom={resetZoom}
          />
          <div className="chart-controls">
            {zoomed && (
              <button type="button" className="chip on" onClick={resetZoom}>
                <Icon name="x" size={12} /> {t('Show it all')}
              </button>
            )}
            <div className="chips" role="group" aria-label={t('Lines on the chart')}>
              {(
                [
                  ['gravity', t('Gravity'), '--series-gravity'],
                  ['temperature', t('Temperature'), '--series-temp'],
                  ['velocity', t('Velocity'), '--series-velocity'],
                ] as const
              ).map(([mKey, mLabel, mColor]) => {
                const on = chamberMetrics.includes(mKey);
                return (
                  <button
                    key={mKey}
                    type="button"
                    className={`chip${on ? ' on' : ''}`}
                    aria-pressed={on}
                    onClick={() =>
                      setChamberMetrics((prev) => {
                        const next = prev.includes(mKey) ? prev.filter((x) => x !== mKey) : [...prev, mKey];
                        return next.length ? next : prev;
                      })
                    }
                  >
                    <span className="swatch" style={{ background: `var(${mColor})` }} /> {mLabel}
                  </button>
                );
              })}
            </div>
          </div>
        </>
      ) : (
        <>
          {error && !history && (
            <div className="notice danger" role="alert">
              <Icon name="alert" />
              <p>{t("Couldn't load the history: {error}", { error })}</p>
            </div>
          )}
          <div className="pill-chart" style={{ opacity: loading && !history ? 0.5 : 1 }}>
            <Chart
              ref={chart}
              history={history}
              series={shownSeries}
              from={win.from}
              to={win.to}
              bounds={bounds}
              gravityColor={pill.color}
              onZoom={onZoom}
              onResetZoom={resetZoom}
              targetFg={brew?.targetFg}
              og={brew ? brew.stats.og : null}
              annotations={annotations}
              smoothMs={SMOOTHING_STEPS_MS[smoothing]}
              exclusions={excluding ? exclusionsHere : undefined}
              onRemoveExclusion={isOwner ? removeExclusion : undefined}
              label={t('History of {name}', { name: pill.name })}
              vessel={pill.vessel}
              volumeScale={pill.kind === 'laser-level' || pill.kind === 'scale' ? u.volumeScale(pill.servingUnit) : undefined}
              platform={pill.scale}
              temperatureLabel={pressure ? t('Controller temperature') : undefined}
            />
            {(overview?.ts.length ?? 0) > 1 && (
              <OverviewStrip
                history={overviewShown}
                bounds={bounds}
                view={view}
                color={pill.color}
                tempOnly={thermometer || pill.kind === 'laser-level'}
                values={pill.kind === 'scale' ? overviewShown?.contents : undefined}
                pressure={pressure}
                onChange={(w) => onZoom(w.from, w.to)}
              />
            )}
          </div>
          <div className="chart-controls">
            {zoomed && (
              <button type="button" className="chip on" onClick={resetZoom}>
                <Icon name="x" size={12} /> {t('Show it all')}
              </button>
            )}
            {zoomed && isOwner && (
              <ExcludeRangeButton
                pill={pill}
                range={win}
                onExcluded={(r) => {
                  setShowExclusions(true);
                  setView(contextWindow(r, bounds));
                }}
              />
            )}
            <div className="chips" role="group" aria-label={t('Lines on the chart')}>
              {offered.map((s) => (
                <button
                  key={s.key}
                  type="button"
                  className={`chip${shownSeries.includes(s.key) ? ' on' : ''}`}
                  aria-pressed={shownSeries.includes(s.key)}
                  onClick={() => toggle(s.key)}
                >
                  <span
                    className="swatch"
                    style={{
                      background: s.key === 'gravity' || s.key === 'volume' || s.key === 'pressure' ? pill.color : `var(${s.color})`,
                    }}
                  />{' '}
                  {s.key === 'temperature' && pressure ? t('Controller temperature') : t(s.label)}
                </button>
              ))}
            </div>
            <span className="chip-option">
              <span className="chips-divider" aria-hidden="true" />
              {exclusionsHere.length > 0 && <ExclusionsToggle on={showExclusions} onChange={setShowExclusions} />}
              {alertsHere && <AlertsToggle on={showAlerts} onChange={setShowAlerts} />}
              <SmoothingStepper step={smoothing} onChange={setSmoothing} />
            </span>
          </div>
        </>
      )}
    </CollapsiblePanel>
  );
}

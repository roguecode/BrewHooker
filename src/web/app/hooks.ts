import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { fillHistory, type History, type Pill, type Reading } from '@rapthooker/shared';
import { ApiError, api, errorText } from './api';
import { useLiveMessages } from './live';
import { useNow } from './format';
import { detailRange, mergeHistory, presetRange, type HistoryRange, type RangePreset, type TimeWindow } from './components/chartMath';
import { useShowExclusions } from './components/ExclusionControls';

export type { HistoryRange, RangePreset, TimeWindow } from './components/chartMath';

/**
 * How long without a reading breaks a chart's line, as the hub works it out for the history: a few of the pill's
 * intervals, from 10 minutes to 3 hours.
 */
export const historyGapMs = (intervalSec: number | null | undefined): number =>
  Math.min(3 * 3_600_000, Math.max(10 * 60_000, (intervalSec ?? 300) * 4000));

/** Adds a live reading to a history (after a row of nulls when there's been a gap). */
export function appendReading(h: History, r: Reading, gapMs: number): History {
  const lastTs = h.ts[h.ts.length - 1];
  if (lastTs !== undefined && r.ts <= lastTs) return h;
  const gap = lastTs !== undefined && r.ts - lastTs > gapMs;
  const add = <T>(arr: T[], v: T, empty: T) => (gap ? [...arr, empty, v] : [...arr, v]);
  const implausible: boolean | null = r.plausible === false;
  return {
    ...h,
    to: Math.max(h.to, r.ts),
    ts: gap ? [...h.ts, Math.round((lastTs! + r.ts) / 2), r.ts] : [...h.ts, r.ts],
    gravity: add(h.gravity, r.gravity as number | null, null),
    temperature: add(h.temperature, r.temperature as number | null, null),
    velocity: add(h.velocity, r.velocity, null),
    battery: add(h.battery, r.battery as number | null, null),
    rssi: add(h.rssi, r.rssi, null),
    tilt: add(h.tilt, r.tilt, null),
    implausible: add(h.implausible ?? h.ts.map(() => null), implausible, null),
    ...(h.pillGravity ? { pillGravity: add(h.pillGravity, (r.pillGravity ?? r.gravity) as number | null, null) } : {}),
    ...(h.pillVelocity ? { pillVelocity: add(h.pillVelocity, r.pillVelocity ?? null, null) } : {}),
    ...(h.distance ? { distance: add(h.distance, r.distance ?? null, null) } : {}),
    ...(h.pressure ? { pressure: add(h.pressure, r.pressure ?? null, null) } : {}),
    ...(h.weight ? { weight: add(h.weight, r.weight ?? null, null) } : {}),
    ...(h.volume ? { volume: add(h.volume, r.volume ?? null, null) } : {}),
    ...(h.contents ? { contents: add(h.contents, r.contents ?? null, null) } : {}),
    // (By weight already, for one that doesn't go by its pours.)
    ...(h.weighed ? { weighed: add(h.weighed, (r.weighed === undefined ? r.contents : r.weighed) ?? null, null) } : {}),
    ...(h.weighedVolume
      ? { weighedVolume: add(h.weighedVolume, (r.weighedVolume === undefined ? r.volume : r.weighedVolume) ?? null, null) }
      : {}),
    ...(h.byPours ? { byPours: add<boolean | null>(h.byPours, r.weighed !== undefined, null) } : {}),
  };
}

/** How long to wait before trying a failed load again: longer each time it fails in a row. */
const RETRY_MS = [5_000, 15_000, 30_000, 60_000];
/**
 * A reconnect this soon after a load needn't fetch the history again: the app connects twice as it starts (once more
 * when it knows who's signed in), and the load has everything up to then.
 */
const RECONNECT_GRACE_MS = 10_000;
/** How long after a pour a keg's chart is fetched again. */
const POUR_MS = 400;

/** A failure that may well clear up by itself: no answer, or a hub that's restarting or struggling. */
const transient = (err: unknown) => !(err instanceof ApiError) || err.status === 0 || err.status >= 500;

/**
 * A pill's history for a range, kept up to date with live readings when the range runs to now. A different
 * `reloadKey` fetches it again (e.g. when the pill's calibration changes). A null range clears it. With `exclude`, the
 * pill's excluded ranges count towards nothing (averages, smoothing, velocity) and come back empty.
 *
 * Readings sent while the live connection was down never arrive, so a live range is fetched again when the hub says
 * hello on a new connection and has newer readings. A failed load is tried again after a while, and straight away when
 * the hub is back.
 */
export function useHistory(
  pillId: string | null,
  range: HistoryRange | null,
  points = 800,
  gapMs = 30 * 60_000,
  reloadKey = '',
  exclude = false,
) {
  const [history, setHistory] = useState<History | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const seq = useRef(0);
  const hasRange = range !== null;
  const loadedAt = useRef(0);
  const failures = useRef(0);
  const retry = useRef<number | undefined>(undefined);
  const latest = useRef<() => Promise<void>>(async () => undefined);

  const load = useCallback(async () => {
    const mine = ++seq.current;
    window.clearTimeout(retry.current);
    if (!pillId || !range) {
      setHistory(null);
      setLoading(false);
      return;
    }
    loadedAt.current = Date.now();
    setLoading(true);
    try {
      // A live range runs to now, however long ago it was worked out.
      const to = range.live ? Math.max(range.to, Date.now()) : range.to;
      const h = await api.history(pillId, range.from, to, points, exclude);
      if (mine === seq.current) {
        setHistory(h);
        setError(null);
        failures.current = 0;
      }
    } catch (err) {
      if (mine === seq.current) {
        setError(errorText(err));
        if (transient(err)) {
          const wait = RETRY_MS[Math.min(failures.current++, RETRY_MS.length - 1)]!;
          retry.current = window.setTimeout(() => void latest.current(), wait);
        }
      }
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }, [pillId, range?.from, range?.to, range?.live, hasRange, points, reloadKey, exclude]); // eslint-disable-line react-hooks/exhaustive-deps
  latest.current = load;

  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => () => window.clearTimeout(retry.current), []);

  useLiveMessages((msg) => {
    if (msg.type === 'reading' && msg.pillId === pillId && range?.live) {
      setHistory((h) => (h ? appendReading(h, msg.reading, gapMs) : h));
    } else if (
      range &&
      ((msg.type === 'history' && msg.pillId === pillId) ||
        (msg.type === 'scale-event' && msg.event.kind === 'pour' && msg.event.pillId === pillId && history?.weighed))
    ) {
      // Every point goes by the pours since: one that comes late changes the ones before. Several can come at once.
      window.clearTimeout(retry.current);
      retry.current = window.setTimeout(() => void latest.current(), POUR_MS);
    } else if (msg.type === 'hello' && pillId && range) {
      if (error !== null) {
        void load();
        return;
      }
      if (!range.live || Date.now() - loadedAt.current < RECONNECT_GRACE_MS) return;
      // Nothing was missed if the pill's latest reading is already here.
      const last = msg.pills.find((p) => p.id === pillId)?.live.lastReadingAt ?? null;
      const have = history?.ts[history.ts.length - 1];
      if (last === null || (have !== undefined && last <= have)) return;
      void load();
    }
  });

  return { history, error, loading, reload: load };
}

/** `value` once `key` has stopped changing for `ms`. */
function useSettled<T>(value: T, key: string, ms: number): T {
  const [settled, setSettled] = useState({ value, key });
  const latest = useRef(value);
  latest.current = value;
  useEffect(() => {
    if (key === settled.key) return;
    const t = window.setTimeout(() => setSettled({ value: latest.current, key }), ms);
    return () => window.clearTimeout(t);
  }, [key, ms, settled.key]);
  return key === settled.key ? value : settled.value;
}

const ROLLING: RangePreset[] = ['6h', '24h', '3d', '7d', '14d', '30d'];
/** How often rolling ranges move forward. */
const ROLL_MS = 15 * 60_000;

const DAY = 86_400_000;

/**
 * What a device's small chart covers (the dashboard's cards and TV mode): its running brew or keg from the start, or
 * else the last 24 hours, or everything when there's less than that. It moves forward every quarter of an hour; live
 * readings are added in between.
 */
export function useCardRange(pill: Pick<Pill, 'brew' | 'keg' | 'live' | 'createdAt'>): HistoryRange {
  const tick = useNow(ROLL_MS);
  const start = pill.brew?.startedAt ?? pill.keg?.keggedAt ?? null;
  const first = pill.live.firstReadingAt ?? pill.createdAt;
  return useMemo(() => {
    const from = start ?? Math.max(tick - DAY, first);
    // Started since the window last moved: it runs from then.
    return { from, to: Math.max(tick, from), live: true };
  }, [tick, start, first]);
}

/**
 * What a device's readings are measured by: when it changes, the hub works out what was in the keg or container again,
 * so its history is fetched again.
 */
export function measuredByKey(pill: Pick<Pill, 'vessel' | 'scale' | 'keg' | 'cylinder'>): string {
  const { vessel: v, scale: s } = pill;
  const on = pill.keg ?? pill.cylinder;
  return [
    v ? `${v.capacity},${v.emptyMm},${v.fullMm}` : '',
    s ? `${s.container},${s.emptyG},${s.capacityG},${s.density}` : '',
    on ? `${on.id},${on.keggedAt}` : '',
    // By its pours: every point goes by what went in and what's left now.
    on?.leftContents === undefined ? '' : `${Math.round((on.startContents ?? 0) / 10)},${Math.round((on.leftContents ?? 0) / 10)}`,
  ].join('|');
}

/**
 * The history for a device's small chart (the dashboard's cards and TV mode), with its excluded ranges filled in from
 * the curves the pill's own charts draw, unless they're switched off in this browser.
 */
export function useCardHistory(
  pill: Pick<Pill, 'id' | 'exclusions' | 'live' | 'vessel' | 'scale' | 'keg' | 'cylinder'>,
  range: HistoryRange,
) {
  const [showExclusions] = useShowExclusions();
  const exclusions = showExclusions ? (pill.exclusions ?? []) : [];
  const exclusionKey = exclusions.map((e) => `${e.from}-${e.to}`).join(',');
  const leaveOut = exclusions.length > 0;
  const { history, ...rest } = useHistory(
    pill.id,
    range,
    160,
    historyGapMs(pill.live.intervalSec),
    `${exclusionKey}|${measuredByKey(pill)}`,
    leaveOut,
  );
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const shown = useMemo(() => (leaveOut ? fillHistory(history, exclusions) : history), [history, exclusionKey]);
  return { ...rest, history: shown };
}

/**
 * State for a range picker: a preset (6 hours … everything, or the running brew) or a custom from–to. Rolling presets
 * move forward every quarter of an hour; live readings are added in between.
 */
export function useHistoryRange(opts: {
  initial: RangePreset;
  firstAt: number;
  brewStart?: number | null;
  brewEnd?: number | null;
  kegStart?: number | null;
}) {
  const [preset, setPresetState] = useState<RangePreset>(opts.initial);
  const [custom, setCustomState] = useState<TimeWindow | null>(null);
  const tick = useNow(ROLL_MS);
  const effective: RangePreset = (preset === 'brew' && !opts.brewStart) || (preset === 'keg' && !opts.kegStart) ? 'all' : preset;
  const rolling = ROLLING.includes(effective) ? tick : 0;
  const range = useMemo(
    () =>
      presetRange(effective, {
        now: Date.now(),
        firstAt: opts.firstAt,
        brewStart: opts.brewStart,
        brewEnd: opts.brewEnd,
        kegStart: opts.kegStart,
        custom,
      }),
    // `rolling` moves the window along.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [effective, custom, opts.firstAt, opts.brewStart, opts.brewEnd, opts.kegStart, rolling],
  );
  const setPreset = useCallback((p: Exclude<RangePreset, 'custom'>) => setPresetState(p), []);
  const setCustom = useCallback((win: TimeWindow) => {
    setCustomState(win);
    setPresetState('custom');
  }, []);
  return { preset: effective, setPreset, custom, setCustom, range };
}

/**
 * History for a chart that zooms on the client: the whole range (for the overview strip), and the zoomed-in part
 * fetched in more detail once the view stops moving, merged into one.
 */
export function useZoomableHistory(
  pillId: string | null,
  range: HistoryRange,
  view: TimeWindow | null,
  opts: { points?: number; gapMs?: number; reloadKey?: string; exclude?: boolean } = {},
) {
  const points = opts.points ?? 1500;
  const exclude = opts.exclude ?? false;
  const base = useHistory(pillId, range, points, opts.gapMs, opts.reloadKey, exclude);
  const bounds = useMemo<TimeWindow>(
    () => ({ from: range.from, to: Math.max(range.to, base.history?.to ?? 0) }),
    [range.from, range.to, base.history?.to],
  );
  const wanted = base.history ? detailRange(view, bounds, base.history.bucketMs, range.live) : null;
  const settled = useSettled(wanted, wanted ? `${wanted.from}-${wanted.to}-${wanted.live}` : '', wanted ? 350 : 0);
  const detail = useHistory(pillId, settled, points, opts.gapMs, opts.reloadKey, exclude);
  const zoomedIn = settled !== null;
  const history = useMemo(() => mergeHistory(base.history, zoomedIn ? detail.history : null), [base.history, zoomedIn, detail.history]);
  return {
    /** The whole range. */
    overview: base.history,
    /** The whole range, with the zoomed-in part in more detail. */
    history,
    bounds,
    loading: base.loading || detail.loading,
    error: base.error ?? detail.error,
  };
}

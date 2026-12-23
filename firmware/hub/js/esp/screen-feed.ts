/**
 * What the board's own screen shows (main/ui*.c), from the hub's API as the web app's TV mode gets it: each device's
 * card (its reading, brew or keg, chart and stats, in the hub's own units) and the hub's status, sent as text ready to
 * show every few seconds, and straight away when the screen's settings change what it needs. Or the demo devices
 * (screen-demo.ts) in their place. Only on a board with a screen; nothing here runs on a Pi.
 */
import {
  DEFAULT_VESSEL,
  SG_STEADY_DECIMALS,
  decimalsFrom,
  fillHistory,
  fixedText,
  gravityDecimals,
  gravityIn,
  isTemperatureOnly,
  measuresPressure,
  plausibleGravity,
  PRESSURE_DECIMALS,
  pressureIn,
  pressureUnitFrom,
  shownHubName,
  temperatureIn,
  vesselFill,
  volumeScale,
  type BleStatus,
  type History,
  type HubSettings,
  type Pill,
} from '@rapthooker/shared';
import { hubApp } from '../node/fastify.js';
import { demoDevices, demoHistory } from './screen-demo.js';
import { chartSeries } from './screen-series.js';

declare const __RAPTHOOKER_VERSION__: string | undefined;

type Range = 'auto' | '24h' | '7d';

const EVERY_MS = 10_000;
const PREFS_EVERY_MS = 1000;
const HISTORY_EVERY_MS = 5 * 60_000;
const DAY = 86_400_000;
const POINTS = 96;
// The Sparkline's padding (6 and 10 of its 60 high) and smallest spans.
const PAD_MAIN = 0.1;
const PAD_SECOND = 1 / 6;

const histories = new Map<string, { key: string; at: number; h: History }>();

async function get<T>(url: string): Promise<T | null> {
  const app = hubApp();
  if (!app) return null;
  const r = await app.inject({ url });
  return r.statusCode === 200 ? r.json<T>() : null;
}

/** As the web app's timeAgo. */
function ago(ts: number | null | undefined, now: number): string {
  if (!ts) return 'never';
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 10) return 'just now';
  if (s < 60) return `${s} s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const rough = (x: number) => (x < 10 ? Math.round(x * 10) / 10 : Math.round(x));
  const h = Math.round(m / 6) / 10;
  if (h < 24) return `${rough(h)} h ago`;
  const d = rough(Math.round(h / 2.4) / 10);
  return `${d} ${d === 1 ? 'day' : 'days'} ago`;
}

/** As the web app's signalQuality. */
function signal(rssi: number | null | undefined): string {
  if (rssi === null || rssi === undefined) return '–';
  return rssi >= -65 ? 'Excellent' : rssi >= -75 ? 'Good' : rssi >= -85 ? 'OK' : rssi >= -93 ? 'Weak' : 'Very weak';
}

/** The time the charts cover: "auto" as the web's cards (since the brew or keg started, or the last day). */
function rangeOf(pill: Pill, range: Range, now: number): { from: number; to: number; label: string } {
  const start = pill.brew?.startedAt ?? pill.keg?.keggedAt ?? null;
  const first = pill.live.firstReadingAt ?? pill.createdAt;
  // A start that stays put: the brew's or keg's, or a device's first reading less than a day ago.
  const fixed = range !== 'auto' ? null : (start ?? (first > now - DAY ? first : null));
  const span = range === '7d' ? 7 * DAY : DAY;
  // The end moves a slice (whole minutes) at a time, and a last day or week with it, so the chart (and the history
  // asked for) only changes when there's something new in it.
  const step = Math.max(1, Math.ceil((fixed === null ? span : now - fixed) / POINTS / 60_000)) * 60_000;
  const to = Math.ceil(now / step) * step;
  const label =
    range === 'auto' && start !== null ? (pill.brew ? 'Since brew day' : 'Since kegged') : range === '7d' ? 'Last 7 days' : 'Last 24 hours';
  return { from: fixed ?? to - span, to, label };
}

async function history(pill: Pill, from: number, to: number, now: number): Promise<History | null> {
  const key = `${from}|${to}`;
  const had = histories.get(pill.id);
  if (had && had.key === key && now - had.at < HISTORY_EVERY_MS) return had.h;
  // Excluded ranges filled in with the curves the pill's charts draw, as the web's cards do by default.
  const exclusions = pill.exclusions ?? [];
  const url = `/api/pills/${encodeURIComponent(pill.id)}/history?from=${from}&to=${to}&points=160${exclusions.length ? '&exclude=1' : ''}`;
  const raw = await get<History>(url);
  const h = raw && exclusions.length ? fillHistory(raw, exclusions) : raw;
  if (h) histories.set(pill.id, { key, at: now, h });
  return h ?? had?.h ?? null;
}

interface Stat {
  l: string;
  v: string;
  s?: string;
  low?: boolean;
  /** A status dot, and whether it's on. */
  on?: boolean;
}

function card(pill: Pill, hub: HubSettings, h: History | null, range: Range, now: number) {
  const d = decimalsFrom(hub.decimals);
  const gUnit = hub.units.gravity;
  const tUnit = hub.units.temperature;
  const r = pill.live.latest;
  const temp = (c: number | null | undefined) =>
    c === null || c === undefined ? '–' : `${fixedText(temperatureIn(c, tUnit), d.temperature)} °${tUnit}`;
  const seen = ago(pill.live.lastHeardAt ?? pill.live.lastReadingAt, now);
  const lastSeen: Stat = { l: 'Last seen', v: seen, on: pill.live.online };
  const battery: Stat = {
    l: 'Battery',
    v: r?.battery == null ? '–' : `${Math.round(r.battery)}%`,
    low: r?.battery != null && r.battery < 20,
  };
  const { from, to, label } = rangeOf(pill, range, now);
  const series = (values: readonly (number | null | undefined)[] | undefined, pad: number, minSpan: number, skip?: (boolean | null)[]) =>
    h && values ? chartSeries(h.ts, values, { from, to, points: POINTS, pad, minSpan, skip }) : [];
  const base = { id: pill.id, name: pill.name, color: pill.color, online: pill.live.online, seen, range: label, warn: '' };

  if (measuresPressure(pill.kind)) {
    const pUnit = pressureUnitFrom(hub.units.pressure);
    const pd = PRESSURE_DECIMALS[pUnit];
    const pressure = (kPa: number | null | undefined) => (kPa === null || kPa === undefined ? '–' : fixedText(pressureIn(kPa, pUnit), pd));
    const values = (h?.pressure ?? []).filter((p): p is number => p !== null);
    return {
      ...base,
      kind: 'thermometer',
      head: 'Pressure Controller',
      day: '',
      big: pressure(r?.pressure),
      tail: '',
      unit: r?.pressure != null ? pUnit : '',
      second: '',
      stats: [
        { l: 'Low – high', v: values.length ? `${pressure(Math.min(...values))}–${pressure(Math.max(...values))}` : '–', s: pUnit },
        { l: 'Signal', v: signal(pill.live.rssi) },
        lastSeen,
      ],
      // Its temperature is its own, warmed by its electronics: not the beer's.
      chart: { main: series(h?.pressure, PAD_MAIN, 14), second: [] },
    };
  }

  if (isTemperatureOnly(pill.kind)) {
    const temps = (h?.temperature ?? []).filter((t): t is number => t !== null);
    const span = temps.length
      ? `${fixedText(temperatureIn(Math.min(...temps), tUnit), d.temperature)}–${fixedText(temperatureIn(Math.max(...temps), tUnit), d.temperature)}`
      : '–';
    return {
      ...base,
      kind: 'thermometer',
      head: pill.kind === 'temp-controller' ? 'Temp Controller' : pill.kind === 'ferm-chamber' ? 'Ferm Chamber' : 'Thermometer',
      day: '',
      big: r && r.temperature !== null ? fixedText(temperatureIn(r.temperature, tUnit), d.temperature) : '–',
      tail: '',
      unit: r ? `°${tUnit}` : '',
      second: '',
      stats: [{ l: 'Low – high', v: span, s: r ? `°${tUnit}` : '' }, { l: 'Signal', v: signal(pill.live.rssi) }, lastSeen],
      chart: { main: series(h?.temperature, PAD_MAIN, 2), second: [] },
    };
  }

  if (pill.kind === 'laser-level') {
    const scale = volumeScale('l', pill.servingUnit);
    const litres = (v: number | null | undefined) => (v === null || v === undefined ? '–' : fixedText(v * scale.perLitre, scale.decimals));
    const vessel = pill.vessel ?? DEFAULT_VESSEL;
    const keg = pill.keg ?? null;
    const poured = keg && r?.volume != null && keg.startVolume !== null ? Math.max(0, keg.startVolume - r.volume) : null;
    return {
      ...base,
      kind: 'keg',
      head: keg ? keg.name || 'Unnamed beer' : 'Keg',
      day: keg?.abv != null ? `${fixedText(keg.abv, 1)}% ABV` : '',
      big: litres(r?.volume),
      tail: '',
      unit: r?.volume != null ? scale.symbol : '',
      second: r?.fill == null ? '' : `${Math.round(r.fill)}% full`,
      stats: [
        keg
          ? { l: 'Poured', v: litres(poured), s: poured !== null ? scale.symbol : '' }
          : { l: 'Holds', v: litres(vessel.capacity), s: scale.symbol },
        { l: 'Temp', v: temp(r?.temperature) },
        battery,
        lastSeen,
      ],
      chart: {
        main: series(
          (h?.distance ?? []).map((x) => vesselFill(x, vessel)?.volume ?? null),
          PAD_MAIN,
          1,
        ),
        second: series(h?.temperature, PAD_SECOND, 3),
      },
    };
  }

  // A pill, an iSpindel or a Tilt: its gravity, as the web's gravityParts.
  let big = '–';
  let tail = '';
  if (r?.gravity != null) {
    const decimals = gravityDecimals(d, gUnit);
    const text = fixedText(gravityIn(r.gravity, gUnit), decimals);
    const dim = gUnit === 'sg' ? Math.max(0, decimals - SG_STEADY_DECIMALS) : 0;
    big = dim ? text.slice(0, -dim) : text;
    tail = dim ? text.slice(-dim) : '';
  }
  const brew = pill.brew;
  const v = r?.velocity ?? null;
  return {
    ...base,
    kind: 'gravity',
    head: brew ? brew.name : 'No brew running',
    day: brew ? `Day ${Math.max(1, Math.floor((now - brew.startedAt) / DAY) + 1)}` : '',
    big,
    tail,
    unit: r?.gravity != null ? (gUnit === 'plato' ? '°P' : 'SG') : '',
    second: temp(r?.temperature),
    warn: r?.gravity != null && !plausibleGravity(r.gravity) ? 'Gravity looks wrong: is the pill floating?' : '',
    stats: [
      { l: 'ABV', v: brew?.stats.abv == null ? '–' : `${fixedText(brew.stats.abv, 1)}%` },
      { l: 'Velocity', v: v === null ? '–' : `${v > 0 ? '+' : ''}${fixedText(v, 1)}`, s: v === null ? '' : 'pts/day' },
      battery,
      lastSeen,
    ],
    // The shape in SG whatever the units (as the web's), leaving out readings from a pill that wasn't floating.
    chart: { main: series(h?.gravity, PAD_MAIN, 0.004, h?.implausible), second: series(h?.temperature, PAD_SECOND, 3) },
  };
}

function bleText(ble: BleStatus): string {
  if (ble.state === 'scanning') return 'Listening';
  if (ble.state === 'off') return 'Switched off';
  if (ble.state === 'starting') return 'Starting';
  return ble.error ?? 'Not available';
}

async function tick(range: Range, demo: boolean): Promise<void> {
  const [state, hub] = await Promise.all([get<{ pills: Pill[]; ble: BleStatus }>('/api/state'), get<HubSettings>('/api/settings/hub')]);
  if (!state || !hub) return;
  const now = Date.now();
  // In the dashboard's order.
  const pills = state.pills
    .map((p, i) => ({ p, i }))
    .filter(({ p }) => !p.archived)
    .sort((a, b) => a.p.order - b.p.order || a.i - b.i)
    .map(({ p }) => p);
  const cards = [];
  if (demo) {
    for (const d of demoDevices(now)) {
      const { from, to } = rangeOf(d.pill, range, now);
      cards.push(card(d.pill, hub, demoHistory(d, from, to, now), range, now));
    }
  } else {
    for (const p of pills) {
      const { from, to } = rangeOf(p, range, now);
      cards.push(card(p, hub, await history(p, from, to, now), range, now));
    }
  }
  const name = __node.networkName().has;
  const ip =
    Object.values(__node.interfaces())
      .flat()
      .find((a) => a.family === 'IPv4' && !a.internal)?.address ?? '';
  const json = JSON.stringify({
    hub: {
      name: shownHubName(hub.name),
      url: name ? `http://${name}.local` : ip ? `http://${ip}` : '',
      ip,
      ble: bleText(state.ble),
      bleOn: state.ble.state === 'scanning',
      devices: pills.length,
      version: typeof __RAPTHOOKER_VERSION__ === 'string' ? __RAPTHOOKER_VERSION__ : __node.board().firmware,
    },
    cards,
  });
  // The last one sent, for the console: js __screenFeed
  (globalThis as { __screenFeed?: string }).__screenFeed = json;
  __display.update(json);
}

// Only on a board with a screen (main/Kconfig.projbuild).
if (typeof __display !== 'undefined' && __display.available()) {
  let running = false;
  let serial = -1;
  let last = 0;
  setInterval(() => {
    const prefs = __display.prefs();
    // Every few seconds, and as soon as the screen needs something else (the charts' range, demo data).
    if (running || (prefs.serial === serial && Date.now() - last < EVERY_MS)) return;
    running = true;
    serial = prefs.serial;
    last = Date.now();
    tick(prefs.range, prefs.demo)
      .catch((err: unknown) => console.warn('the screen could not be updated:', (err as Error).message))
      .finally(() => (running = false));
  }, PREFS_EVERY_MS);
}

/**
 * What a device's card on the board's own screen says, as text ready to show, and the time its chart covers. Apart from
 * screen-feed.ts, which gets the readings, so it can be tested without a board.
 */
import {
  DEFAULT_PLATFORM,
  DEFAULT_VESSEL,
  SG_STEADY_DECIMALS,
  decimalsFrom,
  fixedText,
  gravityDecimals,
  gravityIn,
  isTemperatureOnly,
  measuresPressure,
  plausibleGravity,
  PRESSURE_DECIMALS,
  pressureIn,
  pressureUnitFrom,
  temperatureIn,
  volumeScale,
  type History,
  type HubSettings,
  type Pill,
} from '@rapthooker/shared';
import { chartSeries } from './screen-series.js';

export type Range = 'auto' | '24h' | '7d';

const DAY = 86_400_000;
const POINTS = 96;
// The Sparkline's padding (6 and 10 of its 60 high) and smallest spans.
const PAD_MAIN = 0.1;
const PAD_SECOND = 1 / 6;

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
export function rangeOf(pill: Pill, range: Range, now: number): { from: number; to: number; label: string } {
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

interface Stat {
  l: string;
  v: string;
  s?: string;
  low?: boolean;
  /** A status dot, and whether it's on. */
  on?: boolean;
}

export function card(pill: Pill, hub: HubSettings, h: History | null, range: Range, now: number) {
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

  const platform = pill.kind === 'scale' ? { ...DEFAULT_PLATFORM, ...pill.scale } : null;
  if (platform && platform.container !== 'keg') {
    const kg = (g: number | null | undefined) => (g === null || g === undefined ? '–' : fixedText(g / 1000, 2));
    const loss = pill.scaleLive?.lossRate ?? null;
    return {
      ...base,
      kind: 'keg',
      head: pill.cylinder?.name || (platform.container === 'co2' ? 'CO2 cylinder' : 'On the scale'),
      day: '',
      big: kg(r?.contents),
      tail: '',
      unit: r?.contents != null ? 'kg' : '',
      second: r?.fill == null ? '' : `${Math.round(r.fill)}% full`,
      warn: pill.scaleLive?.leak ? 'It may be leaking' : '',
      stats: [
        { l: 'Loss', v: loss === null ? '–' : fixedText(loss, 0), s: loss === null ? '' : 'g/h' },
        { l: 'Holds', v: platform.capacityG ? kg(platform.capacityG) : '–', s: platform.capacityG ? 'kg' : '' },
        { l: 'Signal', v: signal(pill.live.rssi) },
        lastSeen,
      ],
      chart: {
        main: series(
          h?.contents?.map((g) => (g === null ? null : g / 1000)),
          PAD_MAIN,
          1,
        ),
        second: [],
      },
    };
  }

  if (pill.kind === 'laser-level' || platform) {
    const scale = volumeScale('l', pill.servingUnit);
    const litres = (v: number | null | undefined) => (v === null || v === undefined ? '–' : fixedText(v * scale.perLitre, scale.decimals));
    const holds = platform
      ? platform.capacityG && platform.density
        ? platform.capacityG / platform.density / 1000
        : null
      : (pill.vessel ?? DEFAULT_VESSEL).capacity;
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
          : { l: 'Holds', v: litres(holds), s: holds === null ? '' : scale.symbol },
        // A scale measures neither.
        ...(platform ? [{ l: 'Signal', v: signal(pill.live.rssi) }] : [{ l: 'Temp', v: temp(r?.temperature) }, battery]),
        lastSeen,
      ],
      chart: {
        main: series(h?.volume, PAD_MAIN, 1),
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

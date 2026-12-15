/**
 * What the board's own screen shows (main/ui.c), from the hub's API as the web app's TV mode gets it: each pill's
 * card (its reading, brew, chart and stats, in the hub's own units) and the hub's status. Sent as text ready to show,
 * every few seconds. Only on a board with a screen; nothing here runs on a Pi.
 */
import {
  decimalsFrom,
  fixedText,
  gravityDecimals,
  gravityIn,
  plausibleGravity,
  temperatureIn,
  type BleStatus,
  type HubSettings,
  type Pill,
} from '@rapthooker/shared';
import { hubApp } from '../node/fastify.js';

declare const __RAPTHOOKER_VERSION__: string | undefined;

interface History {
  ts: number[];
  gravity: (number | null)[];
  temperature: (number | null)[];
}

const EVERY_MS = 10_000;
const HISTORY_EVERY_MS = 5 * 60_000;
const HISTORY_MS = 48 * 3_600_000;
const CHART_POINTS = 96;

const histories = new Map<string, { at: number; h: History }>();

async function get<T>(url: string): Promise<T | null> {
  const app = hubApp();
  if (!app) return null;
  const r = await app.inject({ url });
  return r.statusCode === 200 ? r.json<T>() : null;
}

function ago(ts: number | null | undefined, now: number): string {
  if (!ts) return 'never';
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 10) return 'just now';
  if (s < 60) return `${s} s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}

/** Up to CHART_POINTS values, as averages of equal slices of time (null where there was nothing). */
function series(h: History, values: (number | null)[], from: number, to: number): (number | null)[] {
  const out: (number | null)[] = [];
  const step = (to - from) / CHART_POINTS;
  let i = 0;
  for (let k = 0; k < CHART_POINTS; k++) {
    const end = from + (k + 1) * step;
    let sum = 0;
    let n = 0;
    while (i < h.ts.length && h.ts[i]! < end) {
      const v = values[i];
      if (h.ts[i]! >= from && v !== null && v !== undefined) {
        sum += v;
        n++;
      }
      i++;
    }
    out.push(n ? sum / n : null);
  }
  return out;
}

async function history(pill: Pill, now: number): Promise<History | null> {
  const had = histories.get(pill.id);
  if (had && now - had.at < HISTORY_EVERY_MS) return had.h;
  const h = await get<History>(`/api/pills/${encodeURIComponent(pill.id)}/history?from=${now - HISTORY_MS}&to=${now}`);
  if (h) histories.set(pill.id, { at: now, h });
  return h ?? had?.h ?? null;
}

function card(pill: Pill, hub: HubSettings, h: History | null, now: number) {
  const d = decimalsFrom(hub.decimals);
  const gUnit = hub.units.gravity;
  const tUnit = hub.units.temperature;
  const r = pill.live.latest;
  const temp = (c: number | null | undefined) =>
    c === null || c === undefined ? '-' : `${fixedText(temperatureIn(c, tUnit), d.temperature)} °${tUnit}`;
  const thermometer = pill.kind === 'thermometer';
  let big = '-';
  let tail = '';
  let unit = thermometer ? `°${tUnit}` : gUnit === 'plato' ? '°P' : 'SG';
  if (thermometer) big = r?.temperature == null ? '-' : fixedText(temperatureIn(r.temperature, tUnit), d.temperature);
  else if (r?.gravity != null) {
    const text = fixedText(gravityIn(r.gravity, gUnit), gravityDecimals(d, gUnit));
    // As the web app: SG's last digits smaller (1.0|638).
    if (gUnit === 'sg' && text.length > 3) {
      big = text.slice(0, 3);
      tail = text.slice(3);
    } else big = text;
  }
  if (big === '-') unit = '';
  const brew = pill.brew;
  const day = brew ? Math.floor((now - brew.startedAt) / 86_400_000) + 1 : 0;
  const head = thermometer ? 'Thermometer' : brew ? `${brew.name} • Day ${day}` : 'No brew running';
  const v = r?.velocity ?? null;
  const battery = r?.battery == null ? '-' : `${Math.round(r.battery)}%`;
  const seen = ago(pill.live.lastHeardAt ?? pill.live.lastReadingAt, now);
  const stats: [string, string][] = thermometer
    ? [
        ['Signal', pill.live.rssi == null ? '-' : `${pill.live.rssi} dBm`],
        ['Last seen', seen],
      ]
    : [
        ['ABV', brew?.stats.abv == null ? '-' : `${fixedText(brew.stats.abv, 1)}%`],
        ['Velocity', v === null ? '-' : `${v > 0 ? '+' : ''}${fixedText(v, 1)} pts/day`],
        ['Battery', battery],
        ['Last seen', seen],
      ];
  const from = now - HISTORY_MS;
  return {
    name: pill.name,
    color: pill.color,
    head,
    big,
    tail,
    unit,
    second: thermometer ? '' : temp(r?.temperature),
    warn: !thermometer && r?.gravity != null && !plausibleGravity(r.gravity) ? 'Gravity looks wrong: is the pill floating?' : '',
    online: pill.live.online,
    stats,
    chart: h
      ? {
          main: series(h, thermometer ? h.temperature : h.gravity.map((g) => (g === null ? null : gravityIn(g, gUnit))), from, now),
          second: thermometer ? [] : series(h, h.temperature, from, now),
        }
      : { main: [], second: [] },
  };
}

function bleText(ble: BleStatus): string {
  if (ble.state === 'scanning') return 'Listening';
  if (ble.state === 'off') return 'Switched off';
  if (ble.state === 'starting') return 'Starting';
  return ble.error ?? 'Not available';
}

async function tick(): Promise<void> {
  const [state, hub] = await Promise.all([get<{ pills: Pill[]; ble: BleStatus }>('/api/state'), get<HubSettings>('/api/settings/hub')]);
  if (!state || !hub) return;
  const now = Date.now();
  const pills = state.pills.filter((p) => !p.archived);
  const cards = [];
  for (const p of pills) cards.push(card(p, hub, await history(p, now), now));
  const name = __node.networkName().has;
  const ip =
    Object.values(__node.interfaces())
      .flat()
      .find((a) => a.family === 'IPv4' && !a.internal)?.address ?? '';
  __display.update(
    JSON.stringify({
      hub: {
        name: hub.name,
        url: name ? `http://${name}.local` : ip ? `http://${ip}` : '',
        ip,
        ble: bleText(state.ble),
        pills: pills.length,
        version: typeof __RAPTHOOKER_VERSION__ === 'string' ? __RAPTHOOKER_VERSION__ : __node.board().firmware,
      },
      cards,
    }),
  );
}

// Only on a board with a screen (main/Kconfig.projbuild).
if (typeof __display !== 'undefined' && __display.available()) {
  let running = false;
  setInterval(() => {
    if (running) return;
    running = true;
    tick()
      .catch((err: unknown) => console.warn('the screen could not be updated:', (err as Error).message))
      .finally(() => (running = false));
  }, EVERY_MS);
}

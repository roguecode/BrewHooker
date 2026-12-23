/**
 * What the board's own screen shows (main/ui*.c), from the hub's API as the web app's TV mode gets it: each device's
 * card (its reading, brew or keg, chart and stats, in the hub's own units) and the hub's status, sent as text ready to
 * show every few seconds, and straight away when the screen's settings change what it needs. Or the demo devices
 * (screen-demo.ts) in their place. Only on a board with a screen; nothing here runs on a Pi.
 */
import { fillHistory, shownHubName, type BleStatus, type History, type HubSettings, type Pill } from '@rapthooker/shared';
import { hubApp } from '../node/fastify.js';
import { card, rangeOf, type Range } from './screen-card.js';
import { demoDevices, demoHistory } from './screen-demo.js';

declare const __RAPTHOOKER_VERSION__: string | undefined;

const EVERY_MS = 10_000;
const PREFS_EVERY_MS = 1000;
const HISTORY_EVERY_MS = 5 * 60_000;

const histories = new Map<string, { key: string; at: number; h: History }>();

async function get<T>(url: string): Promise<T | null> {
  const app = hubApp();
  if (!app) return null;
  const r = await app.inject({ url });
  return r.statusCode === 200 ? r.json<T>() : null;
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

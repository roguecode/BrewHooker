import { useSyncExternalStore } from 'react';
import {
  DEFAULT_PILL_MODEL,
  demoCompareCurves,
  demoDevices,
  demoHistory,
  demoNearby,
  isDemoId,
  makeCustomDemoController,
  PILL_COLORS,
  pillIdFromAddress,
  raptControllerKindFrom,
  raptIdFromAddress,
  type AdoptPillBody,
  type BleStatus,
  type BluetoothRecording,
  type Brew,
  type DemoDevice,
  type IspindelInfo,
  type Keg,
  type NearbyPill,
  type Pill,
  type PillPatchBody,
  type ScalesInfo,
  type ScaleUsbStatus,
  type Session,
} from '@rapthooker/shared';
import { t } from './i18n';
import { navigate } from './router';

const DEMO_KEY = 'rapthooker.demo';

const DEMO_BLE: BleStatus = {
  state: 'scanning',
  adapter: 'hci0',
  adapters: ['hci0'],
  mode: 'passive',
  modeReason: null,
  error: null,
  lastAdvertAt: Date.now(),
  since: Date.now() - 3_600_000,
  relays: [],
};

const DEMO_SESSION: Session = { role: 'owner', user: 'demo', via: 'localhost', secure: true, pinSet: true };

const IDLE_RECORDING: BluetoothRecording = {
  state: 'idle',
  startedAt: null,
  endsAt: null,
  stoppedAt: null,
  radioError: null,
  full: false,
  notes: [],
  devices: [],
  deviceCount: 0,
};

const DEMO_ISPINDEL: IspindelInfo = {
  token: 'rh_ispindel_demo_only',
  server: { host: '192.168.1.20', hosts: ['192.168.1.20'], port: 8080, path: '/api/ispindel' },
  wifi: {
    canSetUp: false,
    reason: 'Demo mode is active',
    ssid: 'Brewery',
    channel: 6,
    band: 2.4,
    goesOffline: false,
    knowsPassword: false,
  },
  hotspots: [],
  scannedAt: null,
  setup: null,
};

const DEMO_SCALES: ScalesInfo = {
  boards: [],
  found: [],
  hotspots: [],
  scannedAt: null,
  wifi: DEMO_ISPINDEL.wifi,
  setup: null,
  firmware: null,
  firmwareProblem: null,
};

const DEMO_SCALE_USB: ScaleUsbStatus = { canSetUp: false, reason: 'Demo mode is active', esptool: null, ports: [], scales: {} };

interface DemoMemState {
  patches: Map<string, Partial<Pill>>;
  removedIds: Set<string>;
  added: DemoDevice[];
  ignoredAddresses: Set<string>;
  orderIds: string[] | null;
}

const freshMem = (): DemoMemState => ({
  patches: new Map(),
  removedIds: new Set(),
  added: [],
  ignoredAddresses: new Set(),
  orderIds: null,
});

let mem: DemoMemState = freshMem();
let version = 0;
const listeners = new Set<() => void>();

function notify() {
  version++;
  for (const fn of listeners) fn();
}

function readStoredFlag(): boolean {
  try {
    return sessionStorage.getItem(DEMO_KEY) === '1';
  } catch {
    return false;
  }
}

let active = readStoredFlag();

export function isDemoMode(): boolean {
  return active;
}

export function setDemoMode(on: boolean): void {
  if (active === on) return;
  active = on;
  mem = freshMem();
  try {
    if (on) sessionStorage.setItem(DEMO_KEY, '1');
    else sessionStorage.removeItem(DEMO_KEY);
  } catch {
    // Private browsing without sessionStorage: keep in memory for this tab.
  }
  if (!on && typeof window !== 'undefined' && /demo-/i.test(window.location.hash)) {
    navigate('#/');
  }
  notify();
}

export function toggleDemoMode(): void {
  setDemoMode(!active);
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function useDemoMode(): boolean {
  return useSyncExternalStore(subscribe, () => active);
}

export function useDemoVersion(): number {
  return useSyncExternalStore(subscribe, () => version);
}

function currentDevices(now = Date.now()): DemoDevice[] {
  const base = [...demoDevices(now), ...mem.added].filter((d) => !mem.removedIds.has(d.pill.id));
  const patched = base.map((d) => {
    const p = mem.patches.get(d.pill.id);
    return p ? { ...d, pill: { ...d.pill, ...p } } : d;
  });
  if (mem.orderIds) {
    const rank = new Map(mem.orderIds.map((id, idx) => [id, idx]));
    patched.forEach((d, idx) => {
      d.pill = { ...d.pill, order: rank.get(d.pill.id) ?? 1000 + idx };
    });
  }
  patched.sort((a, b) => a.pill.order - b.pill.order);
  return patched;
}

export function getDemoSnapshot(now = Date.now()): {
  pills: Pill[];
  nearby: NearbyPill[];
  ble: BleStatus;
  session: Session;
} {
  const devs = currentDevices(now);
  const adoptedAddresses = new Set(devs.map((d) => d.pill.address.toUpperCase()));
  const nearby = demoNearby(now).filter(
    (n) => !adoptedAddresses.has(n.address.toUpperCase()) && !mem.ignoredAddresses.has(n.address.toUpperCase()),
  );
  return {
    pills: devs.map((d) => d.pill),
    nearby,
    ble: { ...DEMO_BLE, lastAdvertAt: now },
    session: DEMO_SESSION,
  };
}

export function upsertDemoPill(pill: Pill): void {
  mem.patches.set(pill.id, pill);
  notify();
}

export class DemoBlockedError extends Error {
  readonly status = 409;
  constructor() {
    super(t('Demo mode is on — leave demo mode to change your hub.'));
  }
}

/**
 * Handles API requests completely in browser memory while demo mode is active (or for `demo-*` ids), so nothing ever
 * modifies the hub's recordings, SQLite database, webhooks, MQTT or settings. Returns `{ handled: false }` only for
 * read-only hub status/update GETs that are safe to read as-is.
 */
export function handleDemoRequest(method: string, url: string, body?: unknown): { handled: true; data: unknown } | { handled: false } {
  const m = method.toUpperCase();
  const [path = '', rawQuery = ''] = url.split('?');
  const params = new URLSearchParams(rawQuery);
  const now = Date.now();
  const devs = currentDevices(now);

  if (m === 'GET' && path === '/api/state') {
    const snap = getDemoSnapshot(now);
    return { handled: true, data: { pills: snap.pills, nearby: snap.nearby, ble: snap.ble, clockSynced: true } };
  }
  if (m === 'GET' && path === '/api/pills') return { handled: true, data: devs.map((d) => d.pill) };

  const historyMatch = /^\/api\/pills\/([^/]+)\/history$/.exec(path);
  if (m === 'GET' && historyMatch) {
    const id = decodeURIComponent(historyMatch[1]!);
    const dev = devs.find((d) => d.pill.id === id);
    const from = Number(params.get('from') ?? now - 86_400_000);
    const to = Number(params.get('to') ?? now);
    const points = Number(params.get('points') ?? 240);
    if (!dev) {
      return {
        handled: true,
        data: {
          pillId: id,
          from,
          to,
          bucketMs: 60_000,
          ts: [],
          gravity: [],
          temperature: [],
          velocity: [],
          battery: [],
          rssi: [],
          tilt: [],
          implausible: [],
        },
      };
    }
    return { handled: true, data: demoHistory(dev, from, to, now, points) };
  }

  if (m === 'POST' && path === '/api/pills') {
    const input = (body ?? {}) as Partial<AdoptPillBody>;
    const address = (input.address ?? 'E0:E2:E6:96:B6:12').toUpperCase();
    const id = `demo-${pillIdFromAddress(address)}`;
    const kind = input.kind ?? raptControllerKindFrom(input.thingName) ?? 'temp-controller';
    const pressure = kind === 'pressure-controller';
    const order = devs.length;
    const newPill: Pill = {
      id,
      kind,
      address,
      raptId: raptIdFromAddress(address),
      name: input.name?.trim() || (kind === 'ferm-chamber' ? 'Demo Chamber' : pressure ? 'Keg Regulator' : 'Cellar Controller'),
      color: input.color ?? PILL_COLORS[order % PILL_COLORS.length]!,
      createdAt: now - 3 * 86_400_000,
      archived: false,
      offsets: { gravity: 0, temperature: 0 },
      model: DEFAULT_PILL_MODEL,
      order,
      info: {
        firmware: pressure ? null : '2.0.4',
        deviceType:
          kind === 'ferm-chamber' ? 'RAPT Fermentation Chamber' : pressure ? 'RAPT Pressure Controller' : 'RAPT Temperature Controller',
        payloadVersion: null,
      },
      exclusions: [],
      hasThingName: true,
      ...(pressure
        ? {}
        : {
            probeOnly: Boolean(input.probeOnly),
            linkedPillId: input.linkedPillId ?? null,
            chamberPillIds: input.chamberPillIds ?? (input.linkedPillId ? [input.linkedPillId] : []),
          }),
      live: {
        lastHeardAt: now,
        lastReadingAt: now,
        firstReadingAt: now - 3 * 86_400_000,
        online: true,
        rssi: -66,
        intervalSec: 60,
        latest: {
          ts: now,
          gravity: null,
          temperature: pressure ? 4 : 10.6,
          velocity: null,
          battery: null,
          rssi: -66,
          tilt: null,
          ...(pressure ? { pressure: 83.4 } : {}),
          x: null,
          y: null,
          z: null,
          plausible: true,
          pillGravity: null,
          pillVelocity: null,
        },
        computedVelocity: null,
        caught: null,
      },
      brew: null,
    };
    mem.added = [...mem.added.filter((a) => a.pill.id !== id), makeCustomDemoController(newPill)];
    mem.removedIds.delete(id);
    notify();
    return { handled: true, data: newPill };
  }

  const pillPatchMatch = /^\/api\/pills\/([^/]+)$/.exec(path);
  if (m === 'PATCH' && pillPatchMatch) {
    const id = decodeURIComponent(pillPatchMatch[1]!);
    const dev = devs.find((d) => d.pill.id === id);
    if (!dev) throw new DemoBlockedError();
    const patch = (body ?? {}) as PillPatchBody;
    const prev = mem.patches.get(id) ?? {};
    const updated: Pill = {
      ...dev.pill,
      ...prev,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.color !== undefined ? { color: patch.color } : {}),
      ...(patch.offsets !== undefined ? { offsets: patch.offsets } : {}),
      ...(patch.archived !== undefined ? { archived: patch.archived } : {}),
      ...(patch.order !== undefined ? { order: patch.order } : {}),
      ...(patch.vessel !== undefined ? { vessel: patch.vessel } : {}),
      ...(patch.servingUnit !== undefined ? { servingUnit: patch.servingUnit } : {}),
      ...(patch.probeOnly !== undefined ? { probeOnly: patch.probeOnly } : {}),
      ...(patch.linkedPillId !== undefined ? { linkedPillId: patch.linkedPillId } : {}),
      ...(patch.chamberPillIds !== undefined ? { chamberPillIds: patch.chamberPillIds } : {}),
    };
    mem.patches.set(id, updated);
    notify();
    return { handled: true, data: updated };
  }

  if (m === 'DELETE' && pillPatchMatch) {
    const id = decodeURIComponent(pillPatchMatch[1]!);
    mem.removedIds.add(id);
    notify();
    return { handled: true, data: undefined };
  }

  if (m === 'POST' && path === '/api/pills/order') {
    const { ids } = (body ?? {}) as { ids?: string[] };
    if (Array.isArray(ids)) {
      mem.orderIds = ids;
      notify();
    }
    return { handled: true, data: undefined };
  }

  if (m === 'POST' && path === '/api/nearby/ignore') {
    const { address, ignored } = (body ?? {}) as { address?: string; ignored?: boolean };
    if (address) {
      if (ignored === false) mem.ignoredAddresses.delete(address.toUpperCase());
      else mem.ignoredAddresses.add(address.toUpperCase());
      notify();
    }
    return { handled: true, data: { ignored: [...mem.ignoredAddresses] } };
  }

  // Brews & comparisons
  const demoBrews: Brew[] = devs.map((d) => d.pill.brew).filter((b): b is Brew => Boolean(b));
  if (m === 'GET' && path === '/api/brews') {
    const pillFilter = params.get('pill');
    return { handled: true, data: pillFilter ? demoBrews.filter((b) => b.pillId === pillFilter) : demoBrews };
  }
  if (m === 'GET' && path === '/api/brews/compare') {
    const ids = (params.get('ids') ?? '').split(',').filter(Boolean);
    return { handled: true, data: demoCompareCurves(devs, ids, now) };
  }
  const brewMatch = /^\/api\/brews\/([^/]+)$/.exec(path);
  if (m === 'GET' && brewMatch) {
    const id = decodeURIComponent(brewMatch[1]!);
    const found = demoBrews.find((b) => b.id === id);
    if (found) return { handled: true, data: found };
  }
  if (m === 'GET' && /^\/api\/brews\/[^/]+\/events$/.test(path)) return { handled: true, data: [] };
  if (m === 'GET' && /^\/api\/brews\/[^/]+\/alerts$/.test(path)) return { handled: true, data: [] };
  if (m === 'GET' && path === '/api/brew-profiles') return { handled: true, data: [] };

  // Kegs
  const demoKegs: Keg[] = devs.map((d) => d.pill.keg).filter((k): k is Keg => Boolean(k));
  if (m === 'GET' && path === '/api/kegs') {
    const pillFilter = params.get('pill');
    return { handled: true, data: pillFilter ? demoKegs.filter((k) => k.pillId === pillFilter) : demoKegs };
  }

  // Other read-only lists in demo mode
  if (m === 'GET' && path === '/api/alerts/events') return { handled: true, data: [] };
  if (m === 'GET' && path === '/api/alerts') return { handled: true, data: [] };
  if (m === 'GET' && path === '/api/webhooks') return { handled: true, data: [] };
  if (m === 'GET' && path === '/api/channels') return { handled: true, data: [] };
  if (m === 'GET' && path === '/api/screens') return { handled: true, data: [] };
  if (m === 'GET' && path === '/api/tokens') return { handled: true, data: [] };
  if (m === 'GET' && path === '/api/ispindel') return { handled: true, data: DEMO_ISPINDEL };
  if (m === 'GET' && path === '/api/scales') return { handled: true, data: DEMO_SCALES };
  if (m === 'GET' && path === '/api/scales/usb') return { handled: true, data: DEMO_SCALE_USB };
  if (m === 'GET' && path === '/api/bluetooth/recording') return { handled: true, data: IDLE_RECORDING };

  // Never allow any mutating request to reach the real hub while demo mode is on!
  if (m !== 'GET') {
    throw new DemoBlockedError();
  }

  // Safe read-only GETs (such as /api/status, /api/settings/hub, /api/system/hardware) may read normally, unless targeting a demo-* id.
  if (path.split('/').some((seg) => isDemoId(decodeURIComponent(seg)))) {
    return { handled: true, data: null };
  }
  return { handled: false };
}

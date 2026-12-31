import { randomBytes, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  MAX_PLATFORMS,
  NEW_HUB_NAME,
  SCALE_EVENT_KINDS,
  SCALE_REPORT_PATH,
  drinkOf,
  isScaleHotspot,
  parseScaleCode,
  scaleAddress,
  scaleHostname,
  scaleHotspot,
  scaleLogRecordsSchema,
  scaleReportSchema,
  shownHubName,
  type ContainerKind,
  type FoundScale,
  type HubAddress,
  type ScaleBoard,
  type ScaleBoardPatch,
  type ScaleBoardPlatform,
  type ScaleEvent,
  type ScaleEventKind,
  type ScaleHotspot,
  type ScaleLive,
  type ScaleOp,
  type ScalePlatform,
  type ScalePlatformPatch,
  type ScaleSetupInput,
  type ScaleSetupProgress,
  type ScalesInfo,
  type ScaleState,
  type ScaleUsbCommandInput,
  type ScaleUsbId,
  type ScaleUsbStatus,
} from '@rapthooker/shared';
import type { Store } from '../db.js';
import { isLogKind, type LogKind } from '../keg-left.js';
import type { Logger } from '../log.js';
import type { KegScales, KegService } from '../kegs.js';
import type { KegTypeService } from '../kegTypes.js';
import { PillError, type PillService } from '../pills.js';
import { UsbError } from '../screens/usb/types.js';
import type { WifiController } from '../screens/wifi/types.js';
import type { Settings } from '../settings.js';
import type { TokenService } from '../tokens.js';
import {
  fitScaleText,
  ScaleClient,
  ScaleRequestError,
  type ScaleClaim,
  type ScaleInfo,
  type ScaleSettings,
  type ScaleSettingsPlatform,
  type ScaleUpdateStatus,
} from './client.js';
import type { ScaleFirmwareSource } from './firmware-source.js';
import { followsRev, NO_KEGS_REV, inParts, planTypes, sharedType, typeOf, type KegPush, type SharedType } from './keg-sync.js';
import { HotspotScaleSetup, LanScaleAdopt, SCALE_NAME, UsbScaleSetup } from './setup.js';
import { whoisScales, type ScaleUsb } from './usb.js';

export class ScaleError extends Error {
  constructor(
    message: string,
    readonly statusCode = 400,
  ) {
    super(message);
  }
}

export interface ScaleServiceDeps {
  store: Store;
  pills: PillService;
  tokens: TokenService;
  settings: Pick<Settings, 'hub'>;
  wifi: WifiController;
  usb: ScaleUsb;
  /** The firmware the hub puts on boards it sets up over USB (scales then update themselves). */
  firmware: ScaleFirmwareSource;
  /** The hub's addresses on its network. */
  addresses: () => Promise<HubAddress[]>;
  /** Looks for a scale on the network by its mDNS name; its address or null. */
  lookup: (hostname: string) => Promise<string | null>;
  /** Scales on the network (mDNS). */
  browse: () => Promise<FoundScale[]>;
  /** The hub's Wi-Fi is busy setting a screen or an iSpindel up. */
  wifiBusy?: () => boolean;
  /**
   * The hub's clock can be believed (ClockGuard): a Pi starts on a stale time until it syncs, and a scale given that
   * would log hours out. Scales' clocks are only set from the hub's once it can (always, if not given).
   */
  clockTrusted?: () => boolean;
  log: Logger;
  now?: () => number;
  /** Shorter waits (tests). */
  fast?: boolean;
  /** How many days the hub keeps raw readings (0: for ever). An older gap isn't filled from a scale's log. */
  rawRetentionDays?: number;
}

/** A scale's platform as the hub keeps it with the scale. */
type SavedPlatform = Omit<ScaleBoardPlatform, 'pillId'>;

/** A stretch a platform has no readings for (between two it has, ms), still to be filled from the scale's log. */
interface Gap {
  index: number;
  from: number;
  to: number;
}

/** What the hub keeps about a scale it has set up (scale_boards.json). Saved over what was there, so fields added later stay. */
interface SavedBoard {
  name: string;
  model: string;
  hostname: string;
  ip: string | null;
  /** The key the hub gave it: it proves it has it, and changes need it. */
  token: string;
  /** The key it reports with. */
  linkToken: string;
  /** The relay token the hub made for it (it shows under Settings → API tokens), and the token, to hand it again. */
  relayTokenId: string | null;
  relayToken: string | null;
  /** Passing on what it hears over Bluetooth (its own setting: this is the hub's copy). */
  relay: boolean;
  firmware: string | null;
  /** It's offered pre-releases of its firmware too (its own setting: this is the hub's copy). */
  betas: boolean;
  /** Its settings' fingerprint (its reports' device.cfg) when the hub last read them. */
  cfg: string | null;
  platforms: SavedPlatform[];
  /** Platforms whose device was removed, that the scale is still to be told to switch off (it was away). */
  turnOff: number[];
  /** Gaps in its platforms' readings that the hub hasn't been able to fill from its log yet. */
  gaps: Gap[];
  /**
   * Its setup code, once the hub has known it to be right (from the scale's USB, or it got the hub on its hotspot or
   * took it over): so the hub can set it up from its hotspot again, or take it back, without asking. A secret, like the
   * keys: it's the hotspot's password. Never sent out but to the owner, during a set-up over USB.
   */
  code: string | null;
  /** What its firmware can do, of what the hub needs to know when it isn't there: "kegs", "keg-types". */
  features: string[];
  /** Its kegs' `rev` when the hub's were last level with them. */
  kegsRev: string | null;
  /** Kegs deleted here that it's still to be told of. */
  deletedKegs: string[];
  /** Its own types of keg as they were when the hub's were last level with them, by id. */
  kegTypes: Record<string, SharedType> | null;
}

interface Board {
  saved: SavedBoard;
  raw: Record<string, unknown>;
  createdAt: number;
  lastSeenAt: number | null;
  /** When it last reported by itself, or was looked after because it hadn't. */
  heardAt: number | null;
  rssi: number | null;
  clockValid: boolean | null;
  /** Its clock is right as far as anyone knows: it has the internet's time. */
  clockNtp: boolean | null;
  /** How far ahead of the hub's it is, ms, when the hub last looked. */
  clockOff: number;
  /** The ids of the last events it sent, to know one it sends again. */
  heardIds: string[];
  /** How its relay is doing (whether it's on is a setting: `saved.relay`). */
  relayStatus: Omit<NonNullable<ScaleBoard['relay']>, 'enabled'> | null;
  error: string | null;
  /** The hub has asked it to update itself, and is waiting for it to come back. */
  updating: boolean;
  /** It said it's updating itself. */
  selfUpdating: boolean;
  /** Newer firmware it said it can update itself to. */
  update: string | null;
  /** When /api/info was last read for its relay and clock. */
  infoAt: number;
  /** The settings fingerprint its last report had, which a successful read of its settings takes as the hub's. */
  reportedCfg: string | null;
  /** How often it logs (s), as it last said. */
  logInterval: number | null;
  /** Its firmware's HTTP API level, as it last said. */
  api: number | null;
  /** Its types of keg may not be the hub's: one was changed here. */
  typesDue?: boolean;
  /** How many times it has been set up. */
  setUps: number;
}

/** Keys and tokens a set-up made for a scale before it was saved (dropped if the set-up fails). */
interface PendingClaim {
  token: string;
  linkToken: string;
  relayTokenId: string;
  relayToken: string;
}

const MINUTE = 60_000;
/** A scale that hasn't reported for this long is asked whether it's still there (and told where to report). */
const QUIET_MS = 3 * MINUTE;
/** Not heard from in this long: offline. */
const OFFLINE_MS = 15 * MINUTE;
const TICK_MS = MINUTE;
/** Its relay and clock are read this often. */
const INFO_MS = 5 * MINUTE;
const BROWSE_MS = 30 * MINUTE;
/** While someone has the scale tab open, the hub looks for scale hotspots this often… */
const WATCHED_SCAN_MS = 15_000;
/** …for this long after they last asked. */
const WATCH_MS = 90_000;
/** Otherwise from what the Wi-Fi has seen anyway, this often. */
const BACKGROUND_SCAN_MS = 60_000;
/** A gap longer than this many log intervals is filled from the scale's own log. */
const GAP_INTERVALS = 2.5;
/** Gaps are filled at most this far back (a scale's log keeps a few weeks; the hub keeps its raw readings so long). */
const BACKFILL_MAX_MS = 7 * 86_400_000;
/** Events missed in a gap are looked for from this long before it. */
const EVENT_SLACK_MS = 5 * MINUTE;
/** A scale's clock is wrong if it's this far from the hub's, and it wasn't set from the internet. */
const CLOCK_OFF_MS = 2 * MINUTE;
/** What it logs further ahead than this isn't kept: it would be the newest until that time came. */
const FUTURE_MS = 5 * MINUTE;
/** Gaps kept to fill, at most. */
const MAX_GAPS = 50;
/** One from the scale's log is one the hub had without an id if it's the same kind, this close and (a pour) as much. */
const EVENT_MATCH_MS = 2 * MINUTE;
const ENDED_KEEP_MS = 15 * MINUTE;
/** How long a scale has to download and install its own update and come back on it. */
const UPDATE_MS = 6 * MINUTE;
/** How long a scale has to look for an update. */
const CHECK_MS = 30_000;
/** How long the Add device dialog waits for a look at the firmware's releases, when one is due. */
const FIRMWARE_LOOK_MS = 4000;
/** How long kegging up (or changing a keg) waits for the scale to have it too. After that it's done in the background. */
const LEVEL_MS = 8000;
/** How long a set-up waits for the hub to have read the scale's settings, kegs and readings. */
const READY_MS = 10_000;
/** The features the hub keeps in mind (SavedBoard.features). */
const KNOWN_FEATURES = ['kegs', 'keg-types', 'drinks', 'left-by-pours'];
/** Ended kegs a scale keeps: with this many, the oldest makes room for the next. */
const SCALE_KEGS = 100;
/** From this many it may have, though it has fewer now. */
const NEARLY_ALL = SCALE_KEGS - 10;
/** How many more events than were asked for there can be, so the last drink has all its pours. */
const REST_OF_DRINK = 50;

/** What a scale takes for its name and its platforms', and for the hub's (bytes). */
const NAME_BYTES = 31;
/** What a scale calls its platforms to start with. */
const UNNAMED = /^(CO2|Scale [1-4])$/;
const HUB_BYTES = 63;

/** The relay tokens made for set-ups that are still going, to remove if the hub is restarted before they end. */
const PENDING_TOKENS_KEY = 'scalePendingTokens';

/** A key a scale takes: 16-64 of A-Z a-z 0-9 - _. */
const newKey = () => randomBytes(24).toString('base64url');

const sameKey = (a: string, b: string): boolean => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const containerOf = (kind: string): ContainerKind => (kind === 'keg' || kind === 'co2' ? kind : 'other');
/** Whether a scale has these settings (numbers as near as it keeps them; it doesn't show its keys). */
const hasSettings = (has: unknown, want: Record<string, unknown>): boolean => {
  if (!has || typeof has !== 'object') return false;
  const now = has as Record<string, unknown>;
  return Object.entries(want).every(([k, v]) => {
    if (k === 'index' || k === 'token') return true;
    if (Array.isArray(v)) return v.every((x: { index: number }) => hasSettings((now[k] as unknown[] | undefined)?.[x.index], { ...x }));
    if (typeof v === 'object' && v) return hasSettings(now[k], { ...v });
    return typeof v === 'number' ? Math.abs(Number(now[k]) - v) < 0.0005 * Math.max(1, v) : now[k] === v;
  });
};
const numOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** A platform's settings, from the scale's, for the hub's copy. */
export function platformFromSettings(p: ScaleSettingsPlatform): Omit<ScalePlatform, 'board' | 'index'> {
  return {
    container: containerOf(p.kind),
    emptyG: Number(p.container) || 0,
    capacityG: Number(p.capacity) || 0,
    density: Number(p.density) || 1.01,
    lowPct: Number(p.low) || 0,
    leakGph: Number(p.leakGph) || 0,
    pourMinG: Number(p.pourMin) || 40,
    // Firmware from before these: the defaults it would have had.
    purgeMaxG: typeof p.purgeMax === 'number' ? p.purgeMax : 100,
    purgeGapS: Number(p.purgeGap) || 60,
    drinkMaxMl: typeof p.drinkMax === 'number' ? p.drinkMax : null,
    calibrated: p.calibrated ?? Number(p.factor) !== 0,
  };
}

/**
 * RogueBrew Scales: the ones the hub has set up (with their platforms as devices of kind "scale"), what they report
 * (routes/scales.ts), setting them up from their hotspot, over the hub's USB or on the network, and looking after them
 * (their settings, filling gaps in their readings from their own log, their own firmware updates, the relay token).
 *
 * Emits 'scale' (ScaleBoard), 'removed' (id), 'setup' (ScaleSetupProgress), 'found' (FoundScale[], ScaleHotspot[],
 * scannedAt), 'event' (ScaleEvent) and 'history' (a device's id: what was in its keg a while ago is known better).
 */
export class ScaleService extends EventEmitter implements KegScales {
  private readonly boards = new Map<string, Board>();
  private readonly now: () => number;
  private timer: NodeJS.Timeout | undefined;
  private job: HotspotScaleSetup | LanScaleAdopt | UsbScaleSetup | null = null;
  private lastSetup: ScaleSetupProgress | null = null;
  private readonly pending = new Map<string, PendingClaim>();
  /** Setup hotspots opened over USB, and until when. */
  private readonly opened = new Map<string, number>();
  private readonly locks = new Map<string, Promise<unknown>>();
  private foundList: FoundScale[] = [];
  /** Every scale's setup hotspot in the last scan; hotspotList is those of scales new to the hub. */
  private hotspotsSeen: ScaleHotspot[] = [];
  private hotspotList: ScaleHotspot[] = [];
  /** The scales the last look on the network found, the hub's own too. */
  private onNetwork = new Set<string>();
  private readonly startedAt: number;
  private scannedAt: number | null = null;
  private browsedAt = 0;
  private watchUntil = 0;
  private lastFresh = 0;
  private scanning: Promise<void> | null = null;
  private browsing: Promise<FoundScale[]> | null = null;
  private readonly states = new Map<string, ScaleState>();
  private readonly emitTimers = new Map<string, NodeJS.Timeout>();
  private readonly nameTimers = new Map<string, NodeJS.Timeout>();
  /** Things to do once for a scale after a report (read its settings, set its clock, fill gaps), so a burst does them once. */
  private readonly todo = new Map<string, Set<string>>();
  private kegs: KegService | null = null;
  private types: KegTypeService | null = null;
  /** Why scales turned changes to kegs down lately, by the keg's id. */
  private readonly refused = new Map<string, { why: string; at: number }>();
  /** Kegs being changed by someone who'll hear if the scale won't have it, so it's all or nothing. */
  private readonly changing = new Set<string>();

  constructor(private readonly deps: ScaleServiceDeps) {
    super();
    this.now = deps.now ?? Date.now;
    this.startedAt = this.now();
    deps.pills.on('removed', (pillId: string) => this.platformRemoved(pillId));
    deps.pills.on('pill', (pill: { id: string; kind: string; name: string; scale?: ScalePlatform }) => {
      if (pill.kind === 'scale' && pill.scale) this.nameChanged(pill.scale.board, pill.scale.index, pill.name);
    });
  }

  load(): void {
    for (const row of this.deps.store.listScaleBoardRows()) {
      let raw: Record<string, unknown> = {};
      try {
        raw = JSON.parse(row.json) as Record<string, unknown>;
      } catch {}
      this.boards.set(row.id, {
        saved: upgradeBoard(raw, row.id),
        raw,
        createdAt: row.created_at,
        lastSeenAt: null,
        heardAt: null,
        rssi: null,
        clockValid: null,
        clockNtp: null,
        clockOff: 0,
        heardIds: [],
        relayStatus: null,
        error: null,
        updating: false,
        selfUpdating: false,
        update: null,
        infoAt: 0,
        reportedCfg: null,
        logInterval: null,
        api: null,
        setUps: 0,
      });
    }
    const left = JSON.parse(this.deps.store.getMeta(PENDING_TOKENS_KEY) ?? '[]') as string[];
    const kept = new Set([...this.boards.values()].map((b) => b.saved.relayTokenId));
    for (const token of left) if (!kept.has(token)) this.deps.tokens.remove(token);
    if (left.length) this.notePending();
  }

  private notePending(): void {
    this.deps.store.setMeta(PENDING_TOKENS_KEY, JSON.stringify([...this.pending.values()].map((p) => p.relayTokenId)));
  }

  start(): void {
    this.timer = setInterval(() => void this.tick(), this.deps.fast ? 200 : TICK_MS);
    this.timer.unref();
    void this.tick();
  }

  stop(): void {
    clearInterval(this.timer);
    for (const t of [...this.emitTimers.values(), ...this.nameTimers.values()]) clearTimeout(t);
    this.emitTimers.clear();
    this.nameTimers.clear();
  }

  /** The hub's kegs and types of keg, which are kept level with those of scales that keep their own. */
  useKegs(kegs: KegService, types: KegTypeService): void {
    this.kegs = kegs;
    this.types = types;
    types.changed = () => this.typesChanged();
  }

  /** The hub's types of keg changed (`by`: a scale's did, so that one has them): the scales are to get them. */
  private typesChanged(by?: string): void {
    for (const [id, b] of this.boards) {
      if (id === by || !b.saved.features.includes('keg-types')) continue;
      b.typesDue = true;
      this.need(id, 'kegs');
    }
  }

  /** One thing at a time for each scale. */
  private serial<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.locks.get(id) ?? Promise.resolve()).catch(() => undefined).then(fn);
    const tail = run.catch(() => undefined);
    this.locks.set(id, tail);
    void tail.then(() => {
      if (this.locks.get(id) === tail) this.locks.delete(id);
    });
    return run;
  }

  // ---- what the app sees

  list(): ScaleBoard[] {
    return [...this.boards.keys()].map((id) => this.view(id)!);
  }

  get(id: string): ScaleBoard | null {
    return this.boards.has(id) ? this.view(id) : null;
  }

  /** The newest firmware the hub knows it can put on a board over USB. */
  firmwareVersion(): string | null {
    return this.deps.firmware.latest()?.version ?? null;
  }

  private state(b: Board): ScaleState {
    if (b.lastSeenAt === null) return 'unknown';
    const age = this.now() - b.lastSeenAt;
    if (age < QUIET_MS) return 'online';
    if (age < OFFLINE_MS) return 'late';
    return 'offline';
  }

  private view(id: string): ScaleBoard | null {
    const b = this.boards.get(id);
    if (!b) return null;
    const s = b.saved;
    const devices = this.deps.pills.platformsOf(id);
    return {
      id,
      name: s.name,
      model: s.model,
      firmware: s.firmware,
      hostname: s.hostname,
      ip: s.ip,
      createdAt: b.createdAt,
      lastSeenAt: b.lastSeenAt,
      state: this.state(b),
      rssi: b.rssi,
      clockValid: b.clockValid,
      relay: b.relayStatus || s.relayToken ? { heard: 0, sent: 0, lastError: '', ...b.relayStatus, enabled: s.relay } : null,
      platforms: s.platforms.map((p) => ({ ...p, pillId: devices.get(p.index) ?? null })),
      update: b.update,
      betas: s.betas,
      updating: b.updating || b.selfUpdating,
      selfUpdates: b.api === null ? null : b.api >= 2,
      error: b.error,
    };
  }

  /** Tells the app about a scale (at most every second: reports come in bursts). */
  private changed(id: string, now = false): void {
    const send = () => {
      this.emitTimers.delete(id);
      const v = this.view(id);
      if (v) {
        this.states.set(id, v.state);
        this.emit('scale', v);
      }
    };
    if (now) {
      clearTimeout(this.emitTimers.get(id));
      send();
      return;
    }
    if (this.emitTimers.has(id)) return;
    const t = setTimeout(send, this.deps.fast ? 5 : 1000);
    t.unref?.();
    this.emitTimers.set(id, t);
  }

  /** What the Add device dialog needs. Viewers don't get the hub's network name or how a set-up is going. */
  async info(owner: boolean): Promise<ScalesInfo> {
    // A look at the firmware's releases when one is due (every few hours), without keeping the dialog waiting long.
    if (owner) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        this.deps.firmware.refresh().catch(() => null),
        new Promise((r) => (timer = setTimeout(r, this.deps.fast ? 200 : FIRMWARE_LOOK_MS))),
      ]);
      clearTimeout(timer);
    }
    const wifi = await this.deps.wifi.status();
    return {
      boards: this.list(),
      found: this.found(),
      hotspots: this.hotspots(),
      scannedAt: this.scannedAt,
      wifi: owner ? wifi : { ...wifi, ssid: null },
      setup: owner ? this.setupProgress() : null,
      firmware: this.firmwareVersion(),
      firmwareProblem: this.firmwareVersion() ? null : this.deps.firmware.problem(),
    };
  }

  /**
   * What a platform noticed, newest first. A few more than `limit` if the last of them would be part of a drink, or there
   * are others from the same moment (the next page is from before that).
   */
  events(pillId: string, limit = 50, before?: number): ScaleEvent[] {
    const n = Math.max(1, Math.min(500, limit));
    const events = this.deps.store.listScaleEvents(pillId, n + REST_OF_DRINK, before).map((r): ScaleEvent => {
      let data: Record<string, unknown> = {};
      try {
        data = JSON.parse(r.json) as Record<string, unknown>;
      } catch {}
      return { id: Number(r.id), pillId: r.pill_id, at: Number(r.at), kind: r.kind as ScaleEventKind, data };
    });
    let end = Math.min(n, events.length);
    for (let i = 0; i < end; i++) {
      const { at } = events[i]!;
      const from = Math.min(at, (drinkOf(events[i]!) ?? Infinity) * 1000);
      while (end < events.length && events[end]!.at >= from) end++;
    }
    return events.slice(0, end);
  }

  // ---- saving

  private write(id: string, saved: SavedBoard, createdAt?: number): void {
    const had = this.boards.get(id);
    // What a newer version saved is kept, a platform's too (by its number), so going back and forward loses nothing.
    const before = Array.isArray(had?.raw.platforms) ? (had.raw.platforms as Record<string, unknown>[]) : [];
    const platforms = [
      ...saved.platforms.map((p) => ({ ...(before.find((x) => x?.index === p.index) ?? {}), ...p })),
      ...before.filter((x) => !saved.platforms.some((p) => p.index === x?.index)),
    ];
    const raw = { ...(had?.raw ?? {}), ...saved, platforms };
    const at = had?.createdAt ?? createdAt ?? this.now();
    this.deps.store.saveScaleBoard(id, raw, at);
    if (had) Object.assign(had, { saved, raw });
    else
      this.boards.set(id, {
        saved,
        raw,
        createdAt: at,
        lastSeenAt: null,
        heardAt: null,
        rssi: null,
        clockValid: null,
        clockNtp: null,
        clockOff: 0,
        heardIds: [],
        relayStatus: null,
        error: null,
        updating: false,
        selfUpdating: false,
        update: null,
        infoAt: 0,
        reportedCfg: null,
        logInterval: null,
        api: null,
        setUps: 0,
      });
  }

  /** Saves a scale once a set-up has it on the network with the hub's key, and adds a device for each platform it has on. */
  private addBoard(info: ScaleInfo, claim: ScaleClaim, ip: string | null, code: string | null = null): string {
    const id = info.id;
    const pending = this.pending.get(id);
    this.pending.delete(id);
    const old = this.boards.get(id)?.saved;
    const platforms: SavedPlatform[] = Array.from({ length: MAX_PLATFORMS }, (_, index) => {
      const on = info.scales.find((s) => s.index === index);
      const had = old?.platforms.find((p) => p.index === index);
      return {
        index,
        enabled: !!on,
        name: on?.name ?? had?.name ?? `Scale ${index + 1}`,
        container: containerOf(on?.kind ?? had?.container ?? 'co2'),
        calibrated: on?.calibrated ?? had?.calibrated ?? false,
        dt: had?.dt ?? 0,
        sck: had?.sck ?? 0,
      };
    });
    const saved: SavedBoard = {
      name: claim.name || info.name || SCALE_NAME,
      model: info.model || old?.model || '',
      hostname: info.hostname || scaleHostname(id),
      ip,
      token: claim.token,
      linkToken: claim.link?.token ?? old?.linkToken ?? pending?.linkToken ?? newKey(),
      relayTokenId: pending?.relayTokenId ?? old?.relayTokenId ?? null,
      relayToken: claim.relay?.token ?? old?.relayToken ?? null,
      relay: claim.relay?.enabled ?? info.relay?.enabled ?? old?.relay ?? false,
      firmware: info.version || old?.firmware || null,
      betas: info.betas ?? old?.betas ?? false,
      cfg: null,
      platforms,
      turnOff: [],
      gaps: old?.gaps ?? [],
      code: code ?? old?.code ?? null,
      features: featuresOf(info) ?? old?.features ?? [],
      // New to the hub (or back after who knows what): both sides' kegs and types are put together afresh. Ones deleted
      // here since it was last heard from stay deleted.
      kegsRev: null,
      deletedKegs: old?.deletedKegs ?? [],
      kegTypes: this.deletedTypes(old?.kegTypes ?? null),
    };
    // Given new keys (it hadn't proved it had the old ones): the old relay token goes.
    if (old?.relayTokenId && pending && old.relayTokenId !== pending.relayTokenId) this.deps.tokens.remove(old.relayTokenId);
    this.write(id, saved);
    if (pending) this.notePending();
    const b = this.boards.get(id)!;
    b.setUps++;
    b.lastSeenAt = this.now();
    b.heardAt = this.now();
    b.error = null;
    this.takeClock(b, info);
    b.api = typeof info.api === 'number' ? info.api : b.api;
    b.update = info.update ?? null;
    b.selfUpdating = info.updating === true;
    const on = platforms.filter((p) => p.enabled);
    // The only one on is called what the scale is, unless it was given a name on the scale.
    for (const p of on) this.ensureDevice(id, p, on.length === 1 && UNNAMED.test(p.name) ? claim.name : undefined);
    this.deps.log.info({ id, ip, platforms: on.length }, 'scale added');
    if (this.foundList.some((f) => f.id === id)) {
      this.foundList = this.foundList.filter((f) => f.id !== id);
      this.emitFound();
    }
    this.showHotspots();
    this.changed(id, true);
    this.need(id, 'settings');
    this.need(id, 'time');
    this.need(id, 'gaps');
    return id;
  }

  /** Of the types a scale last had, the ones the hub hasn't any more. */
  private deletedTypes(had: SavedBoard['kegTypes']): SavedBoard['kegTypes'] {
    if (!had || !this.types) return null;
    const own = new Set(this.types.own().map((t) => t.id));
    return Object.fromEntries(Object.entries(had).filter(([id]) => !own.has(id)));
  }

  /** A device for a platform, if the hub hasn't got one. */
  private ensureDevice(boardId: string, p: SavedPlatform, name?: string): void {
    if (this.deps.pills.platformsOf(boardId).has(p.index)) return;
    try {
      this.deps.pills.adopt(scaleAddress(boardId, p.index), {
        name: name || p.name,
        scale: { container: p.container, calibrated: p.calibrated },
        firmware: this.boards.get(boardId)?.saved.firmware ?? null,
      });
    } catch (err) {
      // Archived: put back as it was.
      if (!(err instanceof PillError)) throw err;
      this.deps.log.warn({ err: err.message, boardId, index: p.index }, "couldn't add a scale's platform");
    }
  }

  // ---- reports (routes/scales.ts)

  /**
   * What a scale pushed (its key already in `token`). Answers 410 for a scale the hub doesn't have (it stops), 401 for
   * the wrong key.
   */
  report(body: unknown, token: string | null, ip: string | null): { status: number; body: Record<string, unknown> } {
    const parsed = scaleReportSchema.safeParse(body);
    if (!parsed.success) {
      return { status: 400, body: { error: parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ') } };
    }
    const r = parsed.data;
    const id = r.device.id;
    const b = this.boards.get(id);
    // One being set up isn't saved yet: it's asked to send it again shortly, rather than told to forget the hub.
    const pend = this.pending.get(id);
    if (pend && token && sameKey(token, pend.linkToken)) return { status: 503, body: { error: 'The hub is still setting this scale up' } };
    if (!b) return { status: 410, body: { error: "This hub doesn't have this scale" } };
    if (!token || !sameKey(token, b.saved.linkToken)) return { status: 401, body: { error: 'Wrong key' } };
    const now = this.now();
    b.lastSeenAt = now;
    b.heardAt = now;
    b.error = null;
    if (typeof r.device.rssi === 'number') b.rssi = r.device.rssi;
    if (typeof r.device.api === 'number') b.api = r.device.api;
    const fw = r.device.fw ?? b.saved.firmware;
    // Where it reported from is where it is (a port the hub had for it stays: a pretend scale's).
    const from = ip ?? r.device.ip ?? null;
    const addr = from && from !== b.saved.ip?.split(':')[0] ? from : b.saved.ip;
    if (fw !== b.saved.firmware || addr !== b.saved.ip) this.write(id, { ...b.saved, firmware: fw, ip: addr });
    // The newer firmware it knows of (firmware with no updates of its own doesn't say).
    if (r.device.update !== undefined && r.device.update !== b.update) {
      b.update = r.device.update;
      this.changed(id);
    }
    if (r.test) {
      this.changed(id);
      return { status: 200, body: { ok: true } };
    }
    // The scale's clock isn't set (it says 0): it logs nothing until it is.
    const clockOk = r.time > 1_700_000_000;
    b.clockValid = clockOk;
    // Or it's ahead (set from a phone's that was wrong, say). One that may have the internet's time is believed.
    const ahead = clockOk && b.clockNtp !== true && this.timeTrusted() && r.time * 1000 > now + FUTURE_MS;
    if (!clockOk || ahead) this.need(id, 'time');
    const wrong = !clockOk || (ahead && b.clockNtp === false);
    const devices = this.deps.pills.platformsOf(id);
    const byPours = b.saved.features.includes('left-by-pours');
    for (const p of r.scales ?? []) {
      const pillId = devices.get(p.index);
      if (!pillId) continue;
      const keg = byPours ? (p.keg as { id?: unknown; left_g?: unknown } | null | undefined) : null;
      if (typeof keg?.id === 'string' && keg.left_g !== undefined) this.kegs?.leftNow(pillId, keg.id, numOrNull(keg.left_g));
      this.deps.pills.scaleHeard(pillId, liveOf(p, now), now, b.rssi);
    }

    if (r.event === 'log') {
      const records = scaleLogRecordsSchema.safeParse(r.data ?? {});
      if (records.success && !wrong) this.logged(id, records.data.records, records.data.interval ?? 60);
    } else if (r.event === 'online') {
      this.need(id, 'settings');
      this.need(id, 'gaps');
    } else if ((SCALE_EVENT_KINDS as readonly string[]).includes(r.event) && r.scale !== undefined) {
      const pillId = devices.get(r.scale);
      const keg = r.event === 'keg_up' || r.event === 'keg_empty' ? kegOfEvent(r.data?.keg) : null;
      // A keg's is when it was kegged up or emptied, which can be a while ago.
      const at = (keg && !wrong ? (r.event === 'keg_up' ? keg.kegged : keg.ended) : null) ?? (wrong ? now : r.time * 1000);
      // One with an id is known by it (it may have been found in the scale's log first, at the time it keeps for it).
      const eventId = r.event_id ?? null;
      // Its answer can get lost, and then it comes again: with no time on it, only the report's own id says so.
      const again = !eventId && r.id !== undefined && b.heardIds.includes(r.id);
      if (
        pillId &&
        !again &&
        !(eventId ? this.deps.store.hasScaleEventId(pillId, eventId) : this.deps.store.hasScaleEvent(pillId, at, r.event))
      ) {
        const data = keg ? keg.data : (r.data ?? {});
        const rowId = this.deps.store.addScaleEvent(pillId, at, r.event, data, eventId);
        if (r.id !== undefined) b.heardIds = [...b.heardIds, r.id].slice(-50);
        this.emit('event', { id: rowId, pillId, at, kind: r.event as ScaleEventKind, data } satisfies ScaleEvent);
      }
    }
    if (r.device.cfg && r.device.cfg !== b.saved.cfg) {
      b.reportedCfg = r.device.cfg;
      this.need(id, 'settings');
    }
    if (r.device.kegs !== undefined && b.saved.features.includes('kegs') && (r.device.kegs !== b.saved.kegsRev || this.owes(id))) {
      this.need(id, 'kegs');
    }
    // More has gone from a keg than it has told of, say: its log says what.
    if (byPours && [...this.recording(id).values()].some((pillId) => this.kegs?.toLookUp(pillId, true).length)) this.need(id, 'log');
    if (this.states.get(id) !== this.state(b)) this.changed(id);
    return { status: 200, body: { ok: true } };
  }

  /** Records what a scale logged, and fills any gap before it from its own log. */
  private logged(id: string, records: { index: number; t: number; g: number }[], interval: number): void {
    const devices = this.recording(id);
    const b = this.boards.get(id);
    if (!b) return;
    b.logInterval = interval;
    const gaps: Gap[] = [];
    const byIndex = new Map<number, { ts: number; weight: number }[]>();
    for (const r of records) byIndex.set(r.index, [...(byIndex.get(r.index) ?? []), { ts: r.t * 1000, weight: r.g }]);
    for (const [index, points] of byIndex) {
      const pillId = devices.get(index);
      if (!pillId) continue;
      const first = Math.min(...points.map((p) => p.ts));
      const last = this.deps.pills.lastReadingAt(pillId);
      if (last !== null && first - last > GAP_INTERVALS * interval * 1000) gaps.push({ index, from: last, to: first });
    }
    if (gaps.length) {
      this.noteGaps(id, gaps);
      this.need(id, 'missing');
    }
    for (const [index, points] of byIndex) {
      const pillId = devices.get(index);
      if (pillId) this.deps.pills.scaleReadings(pillId, points, b.rssi);
    }
  }

  /** A scale's platforms with readings to keep, by their number: not the archived ones. */
  private recording(id: string): Map<number, string> {
    return new Map([...this.deps.pills.platformsOf(id)].filter(([, pillId]) => this.deps.pills.get(pillId)?.archived === false));
  }

  /** Asks for a job to be done for a scale soon (once, however many reports ask for it). */
  private need(id: string, what: 'settings' | 'time' | 'gaps' | 'missing' | 'kegs' | 'log'): void {
    const set = this.todo.get(id) ?? new Set<string>();
    const first = set.size === 0;
    set.add(what);
    this.todo.set(id, set);
    if (!first) return;
    setTimeout(() => void this.doTodo(id), this.deps.fast ? 5 : 500).unref?.();
  }

  private async doTodo(id: string): Promise<void> {
    const set = this.todo.get(id);
    this.todo.delete(id);
    if (!set || !this.boards.has(id)) return;
    await this.serial(id, async () => {
      try {
        const { client, info } = await this.trusted(id);
        if (this.clockWrong(info)) await this.setTime(client);
        if (set.has('settings')) await this.sync(id, client, info);
        else if (set.has('kegs')) await this.levelAll(id, client, weighed(info.scales));
        if (set.has('gaps')) await this.fillGaps(id, client, info);
        else if (set.has('missing')) await this.fillMissing(id, client, info);
        await this.lookUpKegs(id, client, info);
      } catch (err) {
        this.fail(id, err);
      }
    });
  }

  private fail(id: string, err: unknown): void {
    const b = this.boards.get(id);
    if (!b) return;
    const message = (err as Error).message;
    if (b.error !== message) {
      b.error = message;
      this.deps.log.debug({ id, err: message }, "couldn't reach a scale");
      this.changed(id);
    }
  }

  // ---- talking to scales

  /**
   * A client for the scale at an address that has proved it has the hub's key: where it was last, else where its mDNS
   * name points. The key is only ever sent to such an address.
   */
  private async trusted(id: string): Promise<{ client: ScaleClient; info: ScaleInfo }> {
    const b = this.boards.get(id);
    if (!b) throw new ScaleError('Unknown scale', 404);
    const s = b.saved;
    let last: Error | null = null;
    // Its name is only looked up if it isn't where it was: that can take seconds on a network where names don't work.
    for (const where of [async () => s.ip, () => this.deps.lookup(s.hostname).catch(() => null)]) {
      const host = await where();
      if (!host || (last && host === s.ip)) continue;
      const client = new ScaleClient(host, s.token);
      try {
        const info = await client.prove(id, 5000);
        const now = this.boards.get(id);
        if (now) {
          now.lastSeenAt = Math.max(now.lastSeenAt ?? 0, this.now());
          now.error = null;
          if (typeof info.wifi.rssi === 'number') now.rssi = info.wifi.rssi;
          this.takeClock(now, info);
          this.takeRelay(now, info);
          now.infoAt = this.now();
          if (typeof info.api === 'number') now.api = info.api;
          now.selfUpdating = info.updating === true;
          if (info.update !== undefined) now.update = info.update;
          const betas = typeof info.betas === 'boolean' ? info.betas : now.saved.betas;
          const features = featuresOf(info) ?? now.saved.features;
          const learned = features.some((f) => !now.saved.features.includes(f));
          if (now.saved.features.includes('kegs') && !features.includes('kegs')) {
            for (const pillId of this.deps.pills.platformsOf(id).values()) this.kegs?.apart(pillId);
          }
          if (
            now.saved.ip !== host ||
            (info.version && info.version !== now.saved.firmware) ||
            betas !== now.saved.betas ||
            features.join() !== now.saved.features.join()
          )
            this.write(id, { ...now.saved, ip: host, firmware: info.version || now.saved.firmware, betas, features });
          // Updated to firmware that keeps its own kegs (it's given the one that's on), or with settings the hub hasn't.
          if (learned) this.need(id, 'settings');
        }
        return { client, info };
      } catch (err) {
        last = err as Error;
      }
    }
    throw last ?? new ScaleError("The hub doesn't know where this scale is", 409);
  }

  /** A client for one of the hub's scales, or the error the app should show. */
  private async reach(id: string): Promise<{ client: ScaleClient; info: ScaleInfo }> {
    try {
      return await this.trusted(id);
    } catch (err) {
      if (err instanceof ScaleError) throw err;
      this.fail(id, err);
      throw new ScaleError(`The scale didn't answer: ${(err as Error).message}`, 502);
    }
  }

  /** Where scales report and relay to: the hub's LAN address, on the scale's subnet if it has several. */
  private async urls(near: string | null): Promise<{ link: string; relay: string } | null> {
    const all = await this.deps.addresses().catch(() => [] as HubAddress[]);
    // A scale on this very machine (a pretend one) reaches the hub there, which may only be listening on 127.0.0.1.
    if (near && /^(127\.|localhost(:|$))/.test(near) && all[0]) {
      const { port } = new URL(all[0].url);
      const base = `http://127.0.0.1${port ? `:${port}` : ''}`;
      return { link: `${base}${SCALE_REPORT_PATH}`, relay: `${base}/api/relay` };
    }
    const lan = all.filter((a) => a.kind === 'lan' && !a.url.includes('['));
    if (!lan.length) return null;
    const prefix = near ? near.split(':')[0]!.split('.').slice(0, 3).join('.') + '.' : null;
    const base = (prefix && lan.find((a) => new URL(a.url).hostname.startsWith(prefix))) || lan[0]!;
    return { link: `${base.url}${SCALE_REPORT_PATH}`, relay: `${base.url}/api/relay` };
  }

  /**
   * Reads the scale's settings into the hub's copy (its platforms, and each device's), and puts right what the hub
   * needs of them: where it reports and relays to (the hub's address can change), and its log being on.
   */
  private async sync(id: string, client: ScaleClient, info: ScaleInfo): Promise<void> {
    // Its settings may have been changed so it can take what it couldn't.
    for (const pillId of this.deps.pills.platformsOf(id).values()) {
      this.kegs?.release(pillId);
      this.kegs?.lookAgain(pillId);
    }
    await this.levelAll(id, client, weighed(info.scales));
    const b = this.boards.get(id);
    if (!b) return;
    let settings = await client.settings();
    const urls = await this.urls(client.host);
    const fix: Record<string, unknown> = {};
    if (urls && (settings.link?.url !== urls.link || !settings.link?.tokenSet)) fix.link = { url: urls.link, token: b.saved.linkToken };
    // Whether it relays is left as the scale has it: it may have been switched on its own page.
    if (urls && b.saved.relayToken && (settings.relay?.url !== urls.relay || !settings.relay.tokenSet))
      fix.relay = { url: urls.relay, token: b.saved.relayToken };
    if (!settings.log?.enabled) fix.log = { enabled: true };
    // Platforms whose devices were removed while it was away.
    const { turnOff } = b.saved;
    const off = turnOff.filter((i) => settings.scales[i]?.enabled !== false);
    if (off.length) fix.scales = off.map((index) => ({ index, enabled: false }));
    if (Object.keys(fix).length) {
      settings = await client.changeSettings(fix);
      this.deps.log.info({ id, fixed: Object.keys(fix) }, "put a scale's settings right");
    }
    // Not any removed while that was asked.
    if (turnOff.length) this.write(id, { ...b.saved, turnOff: b.saved.turnOff.filter((i) => !turnOff.includes(i)) });
    this.takeSettings(id, settings, info);
  }

  /** The hub's copy of a scale's settings: its platforms, and each device's. */
  private takeSettings(id: string, settings: ScaleSettings, info?: ScaleInfo): void {
    const b = this.boards.get(id);
    if (!b) return;
    if (typeof settings.log?.interval === 'number' && settings.log.interval > 0) b.logInterval = settings.log.interval;
    const platforms: SavedPlatform[] = Array.from({ length: MAX_PLATFORMS }, (_, index) => {
      const p = settings.scales[index];
      const had = b.saved.platforms.find((x) => x.index === index);
      return {
        index,
        enabled: p?.enabled ?? had?.enabled ?? false,
        name: p?.name ?? had?.name ?? `Scale ${index + 1}`,
        container: containerOf(p?.kind ?? had?.container ?? 'co2'),
        calibrated: p ? (p.calibrated ?? Number(p.factor) !== 0) : (had?.calibrated ?? false),
        dt: typeof p?.dt === 'number' ? p.dt : (had?.dt ?? 0),
        sck: typeof p?.sck === 'number' ? p.sck : (had?.sck ?? 0),
      };
    });
    this.write(id, {
      ...b.saved,
      name: typeof settings.name === 'string' && settings.name ? settings.name : b.saved.name,
      relay: settings.relay?.enabled ?? b.saved.relay,
      betas: settings.update?.betas ?? b.saved.betas,
      platforms,
      firmware: info?.version || b.saved.firmware,
      cfg: b.reportedCfg ?? b.saved.cfg,
    });
    // One switched on from the scale's own page (not one that's still to be switched off) is a device too.
    const had = this.deps.pills.platformsOf(id).size;
    for (const p of platforms) if (p.enabled && !b.saved.turnOff.includes(p.index)) this.ensureDevice(id, p);
    const devices = this.deps.pills.platformsOf(id);
    if (devices.size > had) {
      // With what's on it, and what it has weighed since that was put on.
      this.need(id, 'kegs');
      this.need(id, 'gaps');
    }
    for (const [index, pillId] of devices) {
      const p = settings.scales[index];
      if (!p) continue;
      const platform: Partial<ScalePlatform> = platformFromSettings(p);
      // The keg that's on says what it's in, and these settings may be from before it was put on.
      if (this.kegs?.setsUp(pillId)) for (const k of ['container', 'emptyG', 'capacityG', 'density'] as const) delete platform[k];
      this.deps.pills.setPlatform(pillId, platform, info?.version || b.saved.firmware);
    }
    this.changed(id);
  }

  /** Fills every platform's gap since its last reading from the scale's log (after the scale or the hub was away). */
  private async fillGaps(id: string, client: ScaleClient, info: ScaleInfo): Promise<void> {
    const now = this.now();
    const least = Math.max(2 * MINUTE, 1.5 * (this.boards.get(id)?.logInterval ?? 60) * 1000);
    const gaps = [...this.recording(id)].flatMap(([index, pillId]): Gap[] => {
      // On a platform that's new to the hub, from when what's on it was kegged up.
      const last = this.deps.pills.lastReadingAt(pillId) ?? this.kegs?.activeFor(pillId)?.keggedAt ?? null;
      return last !== null && now - last >= least ? [{ index, from: last, to: now }] : [];
    });
    if (gaps.length) this.noteGaps(id, gaps);
    await this.fillMissing(id, client, info);
  }

  /** Keeps gaps until they're filled: once newer readings are in, nothing else says they're there. */
  private noteGaps(id: string, gaps: Gap[]): void {
    const b = this.boards.get(id);
    if (!b) return;
    // One that's noted already goes on for longer.
    const same = (a: Gap, g: Gap) => a.index === g.index && a.from <= g.from && a.to >= g.from;
    const kept = b.saved.gaps.map((a) => {
      const g = gaps.find((x) => same(a, x));
      return g && g.to > a.to ? { ...a, to: g.to } : a;
    });
    const added = gaps.filter((g) => !b.saved.gaps.some((a) => same(a, g)));
    if (added.length || kept.some((g, i) => g !== b.saved.gaps[i]))
      this.write(id, { ...b.saved, gaps: [...kept, ...added].slice(-MAX_GAPS) });
  }

  /** Fills the gaps noted, and forgets each once it's done. */
  private async fillMissing(id: string, client: ScaleClient, info: ScaleInfo): Promise<void> {
    let failed: Error | null = null;
    const stuck = new Set<number>();
    for (const gap of this.boards.get(id)?.saved.gaps ?? []) {
      // One that can't be filled doesn't hold up the other platforms'.
      if (stuck.has(gap.index)) continue;
      const pillId = this.recording(id).get(gap.index);
      // An archived platform's waits until it's back (or until it's too old to fill).
      if (!pillId && this.deps.pills.platformsOf(id).has(gap.index) && gap.to > this.now() - BACKFILL_MAX_MS) continue;
      try {
        if (pillId) await this.backfill(id, client, pillId, gap.index, gap.from, gap.to, hasEventIds(info));
      } catch (err) {
        failed = err as Error;
        stuck.add(gap.index);
        continue;
      }
      const now = this.boards.get(id);
      if (!now) return;
      this.write(id, { ...now.saved, gaps: now.saved.gaps.filter((g) => g !== gap) });
    }
    if (failed) throw failed;
  }

  /**
   * Readings for (from, to) ms from the scale's log, put in their place quietly (they're old news: only the newest goes
   * on to webhooks, alerts and MQTT, if it's newer than any the hub has). And with `events`, the events it missed then.
   */
  private async backfill(
    id: string,
    client: ScaleClient,
    pillId: string,
    index: number,
    from: number,
    to: number,
    events = false,
  ): Promise<number> {
    // (0 days: the hub keeps them all.)
    const days = this.deps.rawRetentionDays || Infinity;
    const keep = Math.min(BACKFILL_MAX_MS, days * 86_400_000);
    const start = Math.max(from, this.now() - keep);
    let added = 0;
    // 2000 points of its log interval each per request: the scale averages its log over buckets of at least that, so
    // these are its records as it logged them.
    const interval = this.boards.get(id)?.logInterval ?? 60;
    const span = 2000 * interval;
    // Each lot goes in once the next has something newer, so only the newest of them all is news.
    let lot: { ts: number; weight: number }[] = [];
    const put = (more: boolean) => {
      if (lot.length) added += this.deps.pills.scaleReadings(pillId, lot, null, { quiet: true, more });
    };
    for (let s = Math.floor(start / 1000) + 1; s < Math.floor(to / 1000); s += span) {
      const e = Math.min(s + span, Math.floor(to / 1000));
      const h = await client.history(index, s, e, 2000);
      const points = h.p.map(([t, g]) => ({ ts: t * 1000, weight: g })).filter((p) => p.ts > from && p.ts < to);
      if (!points.length) continue;
      put(true);
      lot = points;
    }
    put(false);
    if (added) this.deps.log.info({ pillId, added, from: new Date(from).toISOString() }, "filled a gap from a scale's log");
    if (events) await this.missedEvents(client, pillId, index, start, to);
    return added;
  }

  /**
   * Events a platform noticed in (from, to) ms that never reached the hub (it was away for longer than the scale keeps
   * trying), from the scale's log. Each has the id it was sent with there, so the ones the hub has are left out. Older
   * firmware sent them without one: those are matched by what and when. What it only logs (LOG_KINDS) is kept, but not told.
   */
  private async missedEvents(client: ScaleClient, pillId: string, index: number, from: number, to: number): Promise<number> {
    // From a little before: a pour is kept at when it began, and sent once it's over.
    const start = from - EVENT_SLACK_MS;
    const had = this.deps.store.scaleEventsBetween(pillId, start - EVENT_MATCH_MS, to + EVENT_MATCH_MS);
    const unnamed = had.filter((e) => !e.event_id);
    // The log has a keg going on when it's said to have now, with an id to match: it's the same one if that was changed.
    const kegOf = (kind: string, data: Record<string, unknown>) => (typeof data.keg === 'string' ? `${kind} ${data.keg}` : null);
    const kegs = new Set(
      this.deps.store
        .scaleEventsBetween(pillId, 0, Number.MAX_SAFE_INTEGER, ['keg_up', 'keg_empty'])
        .map((e) => kegOf(e.kind, JSON.parse(e.json) as Record<string, unknown>)),
    );
    const density = this.deps.pills.get(pillId)?.scale?.density ?? null;
    let added = 0;
    let quietly = 0;
    let calibrated = 0;
    let s = Math.floor(start / 1000);
    const end = Math.ceil(to / 1000);
    for (let page = 0; page < 20 && s < end; page++) {
      const res = await client.events(index, s, end);
      const list = Array.isArray(res.events) ? res.events : [];
      let last = s;
      let purged = 0;
      for (const raw of list) {
        const { t, event, g } = (raw ?? {}) as { t?: unknown; event?: unknown; g?: unknown };
        if (typeof t === 'number' && Number.isFinite(t)) last = Math.max(last, t);
        const e = loggedEvent(raw, density, purged);
        // Kept as events of their own just before the pour they were for, which says how much when it's sent.
        if (event === 'purge') purged += numOrNull(g) ?? 0;
        else if (event === 'pour' || event === 'top_up') purged = 0;
        // What went in or out of a keg while it was off is from when it came off, but in the grams of when it was back.
        else if (event === 'calibrate' && typeof t === 'number') calibrated = Math.max(calibrated, t);
        if (e && (event === 'gone' || event === 'added') && e.at < calibrated * 1000) e.data.grams_at = calibrated;
        // (Looked up now, as one can have come by itself while the log was on its way.)
        if (!e || this.deps.store.hasScaleEventId(pillId, e.eventId)) continue;
        const keg = e.kind === 'keg_up' || e.kind === 'keg_empty' ? kegOf(e.kind, e.data) : null;
        if (keg !== null && kegs.has(keg)) continue;
        const twin = unnamed.findIndex((h) => h.kind === e.kind && Math.abs(h.at - e.at) <= EVENT_MATCH_MS && sameAmount(h.json, e.data));
        if (twin >= 0) {
          unnamed.splice(twin, 1);
          continue;
        }
        const { at, kind, data } = e;
        const rowId = this.deps.store.addScaleEvent(pillId, at, kind, data, e.eventId);
        if (isLogKind(kind)) quietly++;
        else this.emit('event', { id: rowId, pillId, at, kind, data } satisfies ScaleEvent);
        added++;
      }
      if (res.more !== true || last <= s) break;
      s = last;
    }
    if (quietly) this.emit('history', pillId);
    if (added) this.deps.log.info({ pillId, added }, "added events from a scale's log that the hub missed");
    return added;
  }

  /** Looks through a scale's log for what was in the kegs that go by their pours, when it may say more than the hub knows. */
  private async lookUpKegs(id: string, client: ScaleClient, info: ScaleInfo): Promise<void> {
    const kegs = this.kegs;
    if (!kegs || !hasEventIds(info)) return;
    const byPours = this.boards.get(id)?.saved.features.includes('left-by-pours') === true;
    for (const [index, pillId] of this.recording(id)) {
      for (const keg of kegs.toLookUp(pillId, byPours)) {
        kegs.lookedUp(keg.id, 'now');
        try {
          // (Its clock can be a little ahead of the hub's.)
          await this.missedEvents(client, pillId, index, keg.from, keg.to ?? this.now() + CLOCK_OFF_MS);
        } catch (err) {
          kegs.lookedUp(keg.id, 'failed');
          throw err;
        }
        kegs.lookedUp(keg.id, 'done');
      }
    }
  }

  // ---- kegs, on scales that keep their own

  /** Whether the scale under a device keeps its own kegs. */
  keepsKegs(pillId: string): boolean {
    const p = this.deps.pills.platform(pillId);
    return p !== undefined && this.boards.get(p.board)?.saved.features.includes('kegs') === true;
  }

  /** Puts a device's kegs level with its scale's, in the background if the scale can't be reached or takes its time. */
  async levelKegs(pillId: string, opts: { sure?: boolean; keg?: string } = {}): Promise<ReadonlyMap<string, string>> {
    const none = new Map<string, string>();
    const id = this.deps.pills.platform(pillId)?.board;
    const b = id === undefined ? undefined : this.boards.get(id);
    if (!id || !b) return none;
    const from = this.now();
    if (opts.keg) this.changing.add(opts.keg);
    const job = this.serial(id, async () => {
      const { client, info } = await this.trusted(id);
      if (info.clock && !info.clock.valid) await this.setTime(client);
      this.kegs?.release(pillId);
      await this.syncKegs(id, client, weighed(info.scales));
    })
      // Tried again when it next reports, or is asked how it is.
      .catch((err: unknown) => this.fail(id, err))
      .finally(() => opts.keg && this.changing.delete(opts.keg))
      // Whichever job got to it: one that was under way may have.
      .then(() => new Map([...this.refused].flatMap(([kegId, r]) => (r.at >= from ? [[kegId, r.why] as const] : []))));
    if (opts.sure) return job;
    if (this.state(b) !== 'online') return none;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<typeof none>((r) => (timer = setTimeout(() => r(none), LEVEL_MS)));
    try {
      return await Promise.race([job, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  kegDeleted(pillId: string, kegId: string): void {
    const id = this.deps.pills.platform(pillId)?.board;
    const b = id === undefined ? undefined : this.boards.get(id);
    if (id && b) this.write(id, { ...b.saved, deletedKegs: [...new Set([...b.saved.deletedKegs, kegId])] });
  }

  /** A scale that's still to be given something about its kegs or types. */
  private owes(id: string): boolean {
    const b = this.boards.get(id);
    if (!b?.saved.features.includes('kegs')) return false;
    return (
      b.typesDue === true ||
      b.saved.deletedKegs.length > 0 ||
      [...this.deps.pills.platformsOf(id).values()].some((pillId) => this.kegs?.owesScale(pillId))
    );
  }

  private async levelAll(id: string, client: ScaleClient, weighs: Weighs): Promise<void> {
    try {
      await this.syncKegs(id, client, weighs);
      await this.syncTypes(id, client);
    } catch (err) {
      // It answered, but not as it should: the rest of what the hub does for it goes on.
      const { status, message } = err as Error & { status?: number | null };
      if (status == null) throw err;
      this.deps.log.warn({ id, err: message }, "couldn't put a scale's kegs level with the hub's");
    }
  }

  /**
   * Puts the hub's kegs and the scale's level: what changed there is taken, what changed here is sent, until there's
   * nothing left to say. `weighs`: what each of its platforms is set up for now.
   */
  private async syncKegs(id: string, client: ScaleClient, weighs: Weighs): Promise<void> {
    const kegs = this.kegs;
    if (!kegs) return;
    for (let round = 0; round < 5; round++) {
      let b = this.boards.get(id);
      if (!b?.saved.features.includes('kegs')) break;
      const { rev, kegs: list } = await client.kegs();
      const now = list.some((k) => Math.max(k.kegged, k.ended ?? 0) * 1000 > this.now() + CLOCK_OFF_MS)
        ? await this.timeOnBoth(client)
        : null;
      b = this.boards.get(id);
      if (!b) break;
      const devices = [...this.deps.pills.platformsOf(id)];
      const deleted = new Set(b.saved.deletedKegs);
      const known = followsRev(b.saved.kegsRev, rev);
      // With about as many over as it keeps, any it hasn't got from before all it has may be ones it made room by. (Deleting
      // its oldest there doesn't delete it here, then.)
      const ended = list.flatMap((k) => (k.ended === null ? [] : [k.ended]));
      const ids = new Set(list.map((k) => k.id));
      const gone = devices.reduce((n, [, pillId]) => n + kegs.goneFrom(pillId, ids), 0);
      const oldest = ended.length && ended.length + gone >= NEARLY_ALL ? Math.min(...ended) : null;
      const plans = devices.map(([index, pillId]) =>
        kegs.takeFromScale(
          pillId,
          index,
          list.filter((k) => k.scale === index),
          {
            known,
            oldest,
            deleted,
            weighs: weighs.get(index) ?? null,
            byPours: b!.saved.features.includes('left-by-pours'),
            now,
            clock: this.now() + b!.clockOff,
          },
        ),
      );
      const changes = plans.flatMap((p) => p.changes);
      const starts = plans.flatMap((p) => p.starts);
      // One that has lost its kegs has lost its types too (or has a backup's): any it hasn't got weren't deleted there.
      const kept = known || b.saved.kegsRev === NO_KEGS_REV;
      this.write(id, { ...b.saved, kegsRev: rev, kegTypes: kept ? b.saved.kegTypes : this.deletedTypes(b.saved.kegTypes) });
      for (const kegId of deleted) {
        if (ids.has(kegId)) await client.deleteKeg(kegId).catch(ignore(404));
        const saved = this.boards.get(id)?.saved;
        if (saved) this.write(id, { ...saved, deletedKegs: saved.deletedKegs.filter((x) => x !== kegId) });
      }
      // Without the time it can't take any: once it has.
      if ((!changes.length && !starts.length && !deleted.size) || this.boards.get(id)?.clockValid === false) break;
      await this.changeKegs(id, client, changes);
      for (const { start, end } of starts) {
        if ((await this.askKeg(id, client, start)) !== null) {
          kegs.notStarted(start.id);
          continue;
        }
        kegs.settled(start);
        if (end) await this.changeKegs(id, client, [end]);
      }
    }
  }

  /** Has a scale change kegs of its. What it won't have goes back to how the scale has it. */
  private async changeKegs(id: string, client: ScaleClient, changes: KegPush[]): Promise<void> {
    const kegs = this.kegs!;
    // One keg's times can be in the way of another's: any it won't have are tried again after the rest.
    let left = changes;
    let refused = new Map<KegPush, string>();
    for (let before = left.length + 1; left.length && left.length < before;) {
      before = left.length;
      refused = new Map();
      for (const push of left) {
        const why = await this.askKeg(id, client, push);
        if (why === null) kegs.settled(push);
        else refused.set(push, why);
      }
      left = [...refused.keys()];
    }
    for (const [push, said] of refused) {
      const parts = this.changing.has(push.id) ? [push] : inParts(push);
      for (const part of parts) {
        const why = parts.length > 1 ? await this.askKeg(id, client, part) : said;
        if (why !== null) {
          for (const [kegId, r] of this.refused) if (r.at < this.now() - MINUTE) this.refused.delete(kegId);
          this.refused.set(push.id, { why, at: this.now() });
        }
        kegs.settled(part);
      }
    }
  }

  /** Asks a scale to start or change a keg. Returns why it won't, or null. */
  private async askKeg(id: string, client: ScaleClient, push: KegPush): Promise<string | null> {
    try {
      if (push.how === 'change') {
        await client.changeKeg(push.body);
        return null;
      }
      const { keg } = await client.startKeg(push.body);
      if (keg.kind === push.kind) return null;
      // Its platform was set to weigh something else just then, so it was started as that.
      await client.deleteKeg(push.id).catch(ignore(404));
      return 'Its platform weighs something else now';
    } catch (err) {
      const { status, message } = err as Error & { status?: number | null };
      if (status !== 400 && status !== 404 && status !== 409) throw err;
      this.deps.log.warn({ id, keg: push.id, how: push.how, err: message }, "a scale wouldn't take a keg");
      return message;
    }
  }

  /** The same for people's own types of keg and cylinder. */
  private async syncTypes(id: string, client: ScaleClient): Promise<void> {
    const types = this.types;
    if (!types || !this.boards.get(id)?.saved.features.includes('keg-types')) return;
    const theirs = await client.kegTypes();
    const b = this.boards.get(id);
    if (!b) return;
    const own = new Map(types.own().map((t) => [t.id, sharedType(t)]));
    const base = b.saved.kegTypes ? new Map(Object.entries(b.saved.kegTypes)) : null;
    const plan = planTypes(own, base, theirs);
    // Any changed here from now on are for next time.
    b.typesDue = false;
    const took = types.take(
      new Map(
        [...plan.hub.put].map(([typeId, { holds, ...t }]) => [
          typeId,
          { ...t, capacityL: t.kind === 'keg' ? holds / 1000 : null, capacityG: t.kind === 'co2' ? holds : null },
        ]),
      ),
      plan.hub.remove,
    );
    if (took) this.typesChanged(id);
    // What the next changes are told from: what the scale is known to have, whatever the hub's are by then. But not ones
    // the hub couldn't take: they'd look deleted here.
    const mine = new Set([...types.own().map((t) => t.id), ...plan.scale.remove]);
    const has = new Map(theirs.filter((t) => !t.built_in && mine.has(t.id)).map((t) => [t.id, typeOf(t)]));
    const save = () => {
      const saved = this.boards.get(id)?.saved;
      if (saved) this.write(id, { ...saved, kegTypes: Object.fromEntries(has) });
    };
    save();
    try {
      for (const typeId of plan.scale.remove) {
        await client.deleteKegType(typeId).catch(ignore(404));
        has.delete(typeId);
      }
      for (const [typeId, t] of plan.scale.put) {
        try {
          await client.saveKegType({
            id: typeId,
            kind: t.kind,
            name: t.name,
            empty_g: t.emptyG,
            [t.kind === 'keg' ? 'capacity_ml' : 'capacity_g']: t.holds,
          });
          has.set(typeId, t);
        } catch (err) {
          // It has as many as it keeps (or one by that name): the hub's is as it was, and offered again next time.
          const { status, message } = err as Error & { status?: number | null };
          if (status !== 400 && status !== 409) throw err;
          this.deps.log.info({ id, type: t.name, err: message }, "a scale wouldn't take a type of keg");
        }
      }
    } catch (err) {
      b.typesDue = true;
      throw err;
    } finally {
      save();
    }
  }

  // ---- keeping an eye on them

  private timeTrusted(): boolean {
    return this.deps.clockTrusted?.() ?? true;
  }

  /** How its relay is doing. */
  private takeRelay(b: Board, { relay }: ScaleInfo): void {
    if (relay) b.relayStatus = { heard: relay.heard, sent: relay.sent, lastError: relay.lastError ?? '' };
  }

  private takeClock(b: Board, { clock }: ScaleInfo): void {
    if (!clock) return;
    b.clockValid = clock.valid;
    b.clockNtp = clock.valid && clock.source === 'ntp';
    b.clockOff = clock.valid ? clock.epoch * 1000 - this.now() : 0;
  }

  /** A scale has no time, or one that didn't come from the internet and isn't the hub's. */
  private clockWrong({ clock }: ScaleInfo): boolean {
    if (!clock) return false;
    return !clock.valid || (clock.source !== 'ntp' && Math.abs(clock.epoch * 1000 - this.now()) > CLOCK_OFF_MS);
  }

  /** The time, ms, if the hub's clock can be believed and the scale has the same (its own, if it's a little behind). */
  private async timeOnBoth(client: ScaleClient): Promise<number | null> {
    if (!this.timeTrusted()) return null;
    const { clock } = await client.info();
    const now = this.now();
    return clock?.valid && Math.abs(clock.epoch * 1000 - now) <= CLOCK_OFF_MS ? Math.min(now, clock.epoch * 1000) : null;
  }

  /** Gives a scale the hub's time, if the hub's clock can be believed (the scale keeps NTP's over it). */
  private async setTime(client: ScaleClient): Promise<void> {
    if (this.timeTrusted()) await client.time(this.now()).catch(() => undefined);
  }

  /**
   * The hub's clock has just become trustworthy: scales with no time get it now, and any that took a time from
   * somewhere other than NTP (an older one of the hub's, perhaps) get it again.
   */
  clockNowTrusted(): void {
    for (const id of this.boards.keys()) {
      void this.serial(id, async () => {
        try {
          const { client, info } = await this.trusted(id);
          if (info.clock && (!info.clock.valid || info.clock.source !== 'ntp')) await this.setTime(client);
        } catch (err) {
          this.fail(id, err);
        }
      });
    }
  }

  private async tick(): Promise<void> {
    const now = this.now();
    for (const [id, b] of this.boards) {
      if (this.states.get(id) !== this.state(b)) this.changed(id);
      const quiet = b.heardAt === null || now - b.heardAt > QUIET_MS;
      const due = quiet || b.saved.gaps.length > 0 || now - b.infoAt > INFO_MS || this.owes(id);
      if (due && !this.locks.has(id) && !b.updating) {
        void this.serial(id, async () => {
          try {
            const { client, info } = await this.trusted(id);
            if (this.clockWrong(info)) await this.setTime(client);
            // Heard from again (it may not have known where to report): put its settings right and fill the gap.
            if (quiet) {
              await this.sync(id, client, info);
              b.heardAt = this.now();
              await this.fillGaps(id, client, info);
            } else {
              if (this.owes(id)) await this.levelAll(id, client, weighed(info.scales));
              await this.fillMissing(id, client, info);
              await this.lookUpKegs(id, client, info);
            }
            this.changed(id);
          } catch (err) {
            this.fail(id, err);
          }
        });
      }
    }
    if (!this.job && !this.deps.wifiBusy?.()) {
      if (now < this.watchUntil && now - this.lastFresh >= WATCHED_SCAN_MS) await this.scan(true);
      else if (now - (this.scannedAt ?? 0) >= BACKGROUND_SCAN_MS) await this.scan(false);
    }
    if (now - this.browsedAt >= BROWSE_MS) void this.discover().catch(() => undefined);
  }

  // ---- finding scales

  found(): FoundScale[] {
    return this.foundList.map((f) => ({ ...f }));
  }

  hotspots(): ScaleHotspot[] {
    return this.hotspotList.map((h) => ({ ...h }));
  }

  private emitFound(): void {
    this.emit('found', this.found(), this.hotspots(), this.scannedAt);
  }

  /** Offers the setup hotspots of scales new to the hub, and says when that changes. */
  private showHotspots(force = false): void {
    const list = this.hotspotsSeen
      .filter((h) => this.newScaleHotspot(h.ssid))
      .map((h) => ({ ...h, codeKnown: this.codeForHotspot(h.ssid) !== null }));
    const changed =
      JSON.stringify(list.map((h) => [h.ssid, h.codeKnown])) !== JSON.stringify(this.hotspotList.map((h) => [h.ssid, h.codeKnown]));
    for (const h of list)
      if (!this.hotspotList.some((f) => f.ssid === h.ssid)) this.deps.log.info({ ssid: h.ssid }, 'found a scale in setup mode');
    this.hotspotList = list;
    if (changed || force) this.emitFound();
  }

  /** The setup code the hub has for the scale with this hotspot (one it has set up before). */
  private codeForHotspot(ssid: string): string | null {
    for (const [id, b] of this.boards)
      if (b.saved.code && scaleHotspot(id).toLowerCase() === ssid.trim().toLowerCase()) return b.saved.code;
    return null;
  }

  /**
   * A scale opens its hotspot for a couple of minutes each time it starts, so one the hub has, or that's on the network,
   * isn't new. Unless the hub hasn't heard from it in a while: it may have been reset.
   */
  private newScaleHotspot(ssid: string): boolean {
    if ((this.opened.get(ssid) ?? 0) > this.now()) return true;
    const tail = ssid.slice(-6).toLowerCase();
    for (const id of this.onNetwork) if (id.endsWith(tail)) return false;
    for (const [id, b] of this.boards) {
      if (id.endsWith(tail) && this.now() - (b.lastSeenAt ?? this.startedAt) < OFFLINE_MS) return false;
    }
    return true;
  }

  /** Someone is looking: scan properly every few seconds for a while. */
  watch(): void {
    this.watchUntil = this.now() + WATCH_MS;
    if (this.now() - this.lastFresh > 10_000) void this.scan(true);
  }

  /** Looks for scales' setup hotspots: a fresh scan, or what the Wi-Fi has seen lately. */
  scan(fresh: boolean): Promise<void> {
    if (this.job || this.deps.wifiBusy?.()) return Promise.resolve();
    this.scanning ??= (async () => {
      try {
        const nets = await this.deps.wifi.scan({ cached: !fresh });
        const at = this.now();
        if (fresh) this.lastFresh = at;
        this.hotspotsSeen = nets
          .filter((n) => isScaleHotspot(n.ssid))
          .map((n): ScaleHotspot => ({
            ssid: n.ssid,
            bssid: n.bssid,
            signal: n.signal,
            channel: n.channel,
            seenAt: at,
            secure: n.secure,
            codeKnown: false,
          }));
        this.scannedAt = at;
        // What's on the network decides which are new: a look that's under way first.
        await this.browsing?.catch(() => undefined);
        this.showHotspots(fresh);
      } catch (err) {
        this.deps.log.debug({ err: (err as Error).message }, 'looking for scale hotspots failed');
      } finally {
        this.scanning = null;
      }
    })();
    return this.scanning;
  }

  /** Looks for scales on the network (mDNS) the hub hasn't got. */
  discover(): Promise<FoundScale[]> {
    this.browsing ??= this.browse().finally(() => (this.browsing = null));
    return this.browsing;
  }

  private async browse(): Promise<FoundScale[]> {
    this.browsedAt = this.now();
    const all = await this.deps.browse().catch(() => [] as FoundScale[]);
    const list = all.filter((f) => !this.boards.has(f.id));
    const changed =
      JSON.stringify(list.map((f) => [f.id, f.ip, f.claimed])) !== JSON.stringify(this.foundList.map((f) => [f.id, f.ip, f.claimed]));
    this.foundList = list;
    this.onNetwork = new Set(all.map((f) => f.id));
    if (changed) this.emitFound();
    this.showHotspots();
    // A scale the hub has, somewhere new: talk to it there.
    for (const f of all) {
      const b = this.boards.get(f.id);
      if (b && b.saved.ip !== f.ip && (b.lastSeenAt === null || this.now() - b.lastSeenAt > QUIET_MS)) {
        this.write(f.id, { ...b.saved, ip: f.ip });
      }
    }
    return this.found();
  }

  /** Boards on the hub's USB, and which of them are scales. */
  async usbStatus(): Promise<ScaleUsbStatus> {
    const status = await this.deps.usb.status();
    const busy = this.job instanceof UsbScaleSetup ? this.job.port : null;
    const ask = status.canSetUp ? status.ports.filter((p) => p.likely && p.path !== busy).map((p) => p.path) : [];
    const scales = ask.length ? await whoisScales(this.deps.usb, ask).catch(() => new Map()) : new Map();
    return { ...status, scales: Object.fromEntries(scales) };
  }

  /**
   * Asks a scale on the hub's USB to open its setup hotspot (for 15 minutes), or to do a factory reset, which takes its
   * own id (as it answered "?RBSCALE") so it can't reach another board plugged in since. Firmware API level 3 on.
   */
  async usbCommand(input: ScaleUsbCommandInput): Promise<{ ok: true; ssid?: string; minutes?: number }> {
    const { usb } = this.deps;
    if (this.job instanceof UsbScaleSetup) throw new ScaleError('A scale is being set up over USB', 409);
    const status = await usb.status();
    if (!status.canSetUp) throw new ScaleError("This hub can't talk to boards over USB", 409);
    const who = (await whoisScales(usb, [input.port]).catch(() => new Map<string, ScaleUsbId>())).get(input.port);
    if (!who) throw new ScaleError('No scale answered on that port', 404);
    if ((who.api ?? 1) < 3) throw new ScaleError("This scale's firmware can't do that over USB: update it first", 409);
    if (input.command === 'factory-reset' && input.id !== who.id) throw new ScaleError('Another scale is on that port now', 409);
    const prefix = input.command === 'hotspot' ? 'RBSCALE-HOTSPOT ' : 'RBSCALE-FACTORY-RESET ';
    const line = input.command === 'hotspot' ? '?RBSCALE-HOTSPOT' : `?RBSCALE-FACTORY-RESET ${who.id}`;
    const got: { answer: { ok?: unknown; error?: unknown; ssid?: unknown; minutes?: unknown } | null } = { answer: null };
    const talked = await usb
      .exchange(input.port, line, 8000, (text) => {
        const i = text.indexOf(prefix);
        // Not the line it was sent, if it prints that back.
        if (i < 0 || text[i - 1] === '?') return false;
        try {
          const parsed: unknown = JSON.parse(text.slice(i + prefix.length));
          if (!parsed || typeof parsed !== 'object') return false;
          got.answer = parsed as typeof got.answer;
        } catch {
          return false;
        }
        return true;
      })
      .catch((err: Error) => {
        throw new ScaleError(err instanceof UsbError && err.code === 'busy' ? 'The USB port is busy' : err.message, 502);
      });
    const said = got.answer;
    if (!talked || !said) throw new ScaleError("The scale didn't answer over USB", 502);
    if (said.ok !== true) throw new ScaleError(typeof said.error === 'string' && said.error ? said.error : 'The scale said no', 409);
    this.deps.log.info({ port: input.port, id: who.id, command: input.command }, 'scale over USB');
    if (input.command === 'hotspot') this.opened.set(scaleHotspot(who.id), this.now() + 15 * MINUTE);
    return input.command === 'hotspot'
      ? {
          ok: true,
          ...(typeof said.ssid === 'string' ? { ssid: said.ssid } : {}),
          ...(typeof said.minutes === 'number' ? { minutes: said.minutes } : {}),
        }
      : { ok: true };
  }

  // ---- setting one up

  setupProgress(): ScaleSetupProgress | null {
    if (this.job) return this.job.snapshot();
    if (this.lastSetup && this.now() - this.lastSetup.updatedAt > ENDED_KEEP_MS) this.lastSetup = null;
    return this.lastSetup;
  }

  /** A page has shown how this set-up ended. */
  forget(id: string): void {
    if (this.lastSetup?.id === id) this.lastSetup = null;
  }

  busy(): boolean {
    return this.job !== null;
  }

  /** Starts setting a scale up; follow it with setupProgress or the 'setup' events. */
  async startSetup(input: ScaleSetupInput): Promise<ScaleSetupProgress> {
    if (this.job) throw new ScaleError('A scale is already being set up', 409);
    if (input.via === 'wifi' && this.deps.wifiBusy?.()) throw new ScaleError("The hub's Wi-Fi is busy setting something else up", 409);
    // Worked out while the hub is still on its network.
    const urls = await this.urls(input.via === 'lan' ? input.address : null);
    if (!urls) throw new ScaleError("The hub doesn't know its own address on the network, so a scale couldn't report to it", 409);
    if (this.job) throw new ScaleError('A scale is already being set up', 409);
    const made: string[] = [];
    const deps = {
      wifi: this.deps.wifi,
      usb: this.deps.usb,
      firmware: this.deps.firmware,
      claim: (boardId: string, name: string, has?: { fresh?: boolean; kept?: boolean }) => this.claim(boardId, name, urls, made, has),
      tokenOf: (boardId: string) => this.boards.get(boardId)?.saved.token ?? null,
      codeOf: (boardId: string) => this.boards.get(boardId)?.saved.code ?? null,
      codeForHotspot: (ssid: string) => this.codeForHotspot(ssid),
      hotspotSecure: (ssid: string) => this.hotspotsSeen.find((h) => h.ssid === ssid)?.secure ?? null,
      lookup: this.deps.lookup,
      save: ({ info, claim, ip, code }: { info: ScaleInfo; claim: ScaleClaim; ip: string | null; code: string | null }) =>
        this.addBoard(info, claim, ip, code),
      ready: (id: string) => {
        let timer: NodeJS.Timeout | undefined;
        const late = new Promise<void>((r) => (timer = setTimeout(r, READY_MS)));
        return Promise.race([this.doTodo(id), late]).finally(() => clearTimeout(timer));
      },
      log: this.deps.log,
      now: this.now,
      fast: this.deps.fast,
    };
    const job =
      input.via === 'wifi'
        ? new HotspotScaleSetup(input, deps)
        : input.via === 'usb'
          ? new UsbScaleSetup(input, deps)
          : new LanScaleAdopt(input, deps);
    this.job = job;
    job.on('progress', (p: ScaleSetupProgress) => {
      if (p.state !== 'running' && this.job === job) {
        this.lastSetup = p;
        this.job = null;
        // Tokens made for a scale that didn't get saved with them go again.
        if (p.state === 'failed') {
          for (const boardId of made) {
            const pend = this.pending.get(boardId);
            if (pend && this.boards.get(boardId)?.saved.relayTokenId !== pend.relayTokenId) this.deps.tokens.remove(pend.relayTokenId);
            this.pending.delete(boardId);
          }
          if (made.length) this.notePending();
        }
        if (input.via === 'wifi') void this.scan(true);
      }
      this.emit('setup', p);
    });
    void job.run().catch((err: Error) => this.deps.log.error({ err: err.message }, 'scale set-up crashed'));
    return job.snapshot();
  }

  /**
   * What to hand a scale being set up: the keys the hub has for it, or new ones (and a relay token). `fresh`: new ones
   * even for a scale the hub has, as it hasn't proved it's that scale (anything can say it is). `kept`: it still has its
   * own settings.
   */
  private claim(
    boardId: string,
    name: string,
    urls: { link: string; relay: string },
    made: string[],
    { fresh = false, kept = false }: { fresh?: boolean; kept?: boolean } = {},
  ): ScaleClaim {
    const had = this.boards.get(boardId)?.saved;
    const old = fresh ? undefined : had;
    let pend = this.pending.get(boardId);
    if (!old && !pend) {
      const relay = this.deps.tokens.create(`${SCALE_NAME} ${name || had?.name || boardId.slice(-6)}`.slice(0, 60), 'relay', this.now());
      pend = { token: newKey(), linkToken: newKey(), relayTokenId: relay.id, relayToken: relay.token };
      this.pending.set(boardId, pend);
      this.notePending();
      made.push(boardId);
    }
    let relayToken = old ? old.relayToken : (pend?.relayToken ?? null);
    if (old && (!old.relayTokenId || !this.deps.tokens.has(old.relayTokenId))) {
      // Its relay token was deleted under Settings → API tokens: a new one.
      const relay = this.deps.tokens.create(`${SCALE_NAME} ${old.name}`.slice(0, 60), 'relay', this.now());
      relayToken = relay.token;
      this.write(boardId, { ...old, relayTokenId: relay.id, relayToken: relay.token });
    }
    return {
      token: old?.token ?? pend!.token,
      hub: fitScaleText(shownHubName(this.deps.settings.hub().name) || NEW_HUB_NAME, HUB_BYTES),
      name: fitScaleText(name || had?.name || SCALE_NAME, NAME_BYTES),
      link: { url: urls.link, token: old?.linkToken ?? pend!.linkToken },
      // Off until someone switches it on: it leaves a RogueBrew Scale board short of memory. One the hub has stays as it
      // is, which the scale knows best, unless it was reset.
      relay: { ...(had && kept ? {} : { enabled: had?.relay ?? false }), url: urls.relay, token: relayToken! },
      settings: { log: { enabled: true } },
      ...(this.timeTrusted() ? { time: Math.floor(this.now() / 1000) } : {}),
    };
  }

  // ---- changes from the app

  private platformOf(pillId: string): { board: string; index: number; b: Board } {
    const p = this.deps.pills.platform(pillId);
    const b = p ? this.boards.get(p.board) : undefined;
    if (!p || !b) throw new ScaleError('That device is not on a scale the hub has', 404);
    return { board: p.board, index: p.index, b };
  }

  /** Changes a scale's settings, as someone asked in the app. What it has then, or the error to show. */
  private async change(client: ScaleClient, body: Record<string, unknown>): Promise<ScaleSettings> {
    return client.changeSettings(body).catch(async (err: Error & { status?: number | null }) => {
      // It may have taken them, and its answer got lost or it had no memory for one (503): what it has now says.
      const now = err.status == null || err.status === 503 ? await client.settings().catch(() => null) : null;
      if (now && hasSettings(now, body)) return now;
      throw new ScaleError(`The scale didn't take it: ${err.message}`, 502);
    });
  }

  /** Changes what's on a platform (its container, how full is full...): on the scale, then the hub's copy. */
  async patchPlatform(pillId: string, patch: ScalePlatformPatch): Promise<ScalePlatform> {
    const { board, index } = this.platformOf(pillId);
    const out: Record<string, unknown> = { index };
    if (patch.container !== undefined) out.kind = patch.container;
    if (patch.emptyG !== undefined) out.container = patch.emptyG;
    if (patch.capacityG !== undefined) out.capacity = patch.capacityG;
    if (patch.density !== undefined) out.density = patch.density;
    if (patch.lowPct !== undefined) out.low = patch.lowPct;
    if (patch.leakGph !== undefined) out.leakGph = patch.leakGph;
    if (patch.pourMinG !== undefined) out.pourMin = patch.pourMinG;
    if (patch.purgeMaxG !== undefined) out.purgeMax = patch.purgeMaxG;
    if (patch.purgeGapS !== undefined) out.purgeGap = patch.purgeGapS;
    if (patch.drinkMaxMl !== undefined) out.drinkMax = patch.drinkMaxMl;
    await this.serial(board, async () => {
      const { client, info } = await this.reach(board);
      if (patch.drinkMaxMl !== undefined && !featuresOf(info)?.includes('drinks')) {
        throw new ScaleError("This scale's firmware doesn't have a biggest drink: update it first", 409);
      }
      // It's about the keg that's on, so the scale has to have that first. And the keg changes with it.
      await this.syncKegs(board, client, weighed(info.scales)).catch((err: Error) => {
        this.fail(board, err);
        throw new ScaleError(`The scale didn't answer: ${err.message}`, 502);
      });
      const settings = await this.change(client, { scales: [out] });
      this.kegs?.fits(pillId, patch);
      this.kegs?.release(pillId);
      await this.syncKegs(board, client, weighed(settings.scales));
      this.takeSettings(board, settings);
    });
    return this.deps.pills.platform(pillId)!;
  }

  /** Zeroes or calibrates a platform (the scale takes a couple of seconds of readings); follow it with opStatus. */
  async op(pillId: string, input: ScaleOp): Promise<void> {
    const { board, index } = this.platformOf(pillId);
    await this.serial(board, async () => {
      const { client } = await this.reach(board);
      await client.op(index, input.op, input.mass).catch((err: Error) => {
        throw new ScaleError(err.message, 409);
      });
    });
  }

  /** A platform as the scale has it this moment: what's on it, and how a zeroing or calibration is going. */
  async opStatus(pillId: string): Promise<Record<string, unknown>> {
    const { board, index } = this.platformOf(pillId);
    const { client, info } = await this.reach(board);
    const status = await client.status();
    const p = status.scales.find((s) => s.i === index) ?? null;
    // A zeroing or calibration that's finished changed the scale's settings: the hub's copy follows.
    if (p && !p.op && p.last?.ok) {
      const seen = this.lastOp.get(pillId);
      if (seen !== p.last.id) {
        this.lastOp.set(pillId, p.last.id);
        await this.serial(board, async () => {
          await this.syncKegs(board, client, weighed(info.scales));
          this.takeSettings(board, await client.settings());
        }).catch(() => undefined);
      }
    }
    return { platform: p, clock: status.time ?? null };
  }

  private readonly lastOp = new Map<string, number>();

  /**
   * Changes a scale: its name, whether it relays, whether it's offered betas of its firmware, which platforms it has on
   * (a device is added for one turned on).
   */
  async patchBoard(id: string, patch: ScaleBoardPatch): Promise<ScaleBoard> {
    if (!this.boards.has(id)) throw new ScaleError('Unknown scale', 404);
    await this.serial(id, async () => {
      const { client } = await this.reach(id);
      const b = this.boards.get(id)!;
      const body: Record<string, unknown> = {};
      const name = patch.name === undefined ? undefined : fitScaleText(patch.name, NAME_BYTES);
      if (name !== undefined) body.name = name;
      if (patch.relay !== undefined) {
        const urls = await this.urls(client.host);
        let relayToken = b.saved.relayToken;
        let relayTokenId = b.saved.relayTokenId;
        if (patch.relay && (!relayTokenId || !this.deps.tokens.has(relayTokenId))) {
          const made = this.deps.tokens.create(`${SCALE_NAME} ${b.saved.name}`.slice(0, 60), 'relay', this.now());
          relayToken = made.token;
          relayTokenId = made.id;
        }
        body.relay = { enabled: patch.relay, ...(urls ? { url: urls.relay } : {}), ...(relayToken ? { token: relayToken } : {}) };
        this.write(id, { ...b.saved, relayToken, relayTokenId });
      }
      if (patch.betas !== undefined) body.update = { betas: patch.betas };
      if (patch.platforms) {
        body.scales = patch.platforms.map((p) => ({
          index: p.index,
          enabled: p.enabled,
          ...(p.name ? { name: fitScaleText(p.name, NAME_BYTES) } : {}),
          ...(p.dt !== undefined ? { dt: p.dt } : {}),
          ...(p.sck !== undefined ? { sck: p.sck } : {}),
        }));
        // Switched on or off now: what was still to be switched off is settled.
        const settled = new Set(patch.platforms.map((p) => p.index));
        if (b.saved.turnOff.some((i) => settled.has(i)))
          this.write(id, { ...b.saved, turnOff: b.saved.turnOff.filter((i) => !settled.has(i)) });
      }
      const settings = await this.change(client, body);
      // Offered betas or not: it looks again (and says what it found in its next report).
      if (patch.betas !== undefined) await client.update('check').catch(() => undefined);
      const info = await client.info().catch(() => undefined);
      const now = this.boards.get(id);
      if (now && info) this.takeRelay(now, info);
      this.takeSettings(id, settings, info);
      if (name !== undefined) this.write(id, { ...this.boards.get(id)!.saved, name });
      for (const p of this.boards.get(id)!.saved.platforms) {
        if (p.enabled && patch.platforms?.some((x) => x.index === p.index && x.enabled)) {
          this.ensureDevice(id, p);
          const pillId = this.deps.pills.platformsOf(id).get(p.index);
          const sp = settings.scales[p.index];
          if (pillId && sp) this.deps.pills.setPlatform(pillId, platformFromSettings(sp));
        }
      }
    });
    this.changed(id, true);
    return this.view(id)!;
  }

  async action(id: string, what: 'identify' | 'reboot'): Promise<void> {
    if (!this.boards.has(id)) throw new ScaleError('Unknown scale', 404);
    const { client } = await this.reach(id);
    await (what === 'identify' ? client.identify() : client.reboot()).catch((err: Error) => {
      throw new ScaleError(err.message, 502);
    });
  }

  async log(id: string): Promise<string> {
    if (!this.boards.has(id)) throw new ScaleError('Unknown scale', 404);
    const { client } = await this.reach(id);
    return client.log().catch((err: Error) => {
      throw new ScaleError(err.message, 502);
    });
  }

  /**
   * Forgets a scale and every one of its platforms (and their readings), and its relay token. A scale that answers is
   * let go of first (it forgets the hub's key and stops reporting); one that doesn't hears 410 when it next reports.
   */
  async remove(id: string): Promise<void> {
    const b = this.boards.get(id);
    if (!b) throw new ScaleError('Unknown scale', 404);
    const { setUps } = b;
    const again = () => this.boards.get(id) !== b || b.setUps !== setUps;
    try {
      await this.serial(id, async () => {
        const { client } = await this.trusted(id);
        if (!again()) await client.release();
      });
    } catch (err) {
      this.deps.log.info({ id, err: (err as Error).message }, "a scale being removed didn't answer: it's told when it next reports");
    }
    // Set up again while that waited for it: that one stays.
    if (again()) return;
    this.boards.delete(id);
    this.deps.store.deleteScaleBoard(id);
    if (b.saved.relayTokenId) this.deps.tokens.remove(b.saved.relayTokenId);
    for (const pillId of this.deps.pills.platformsOf(id).values()) {
      try {
        this.deps.pills.remove(pillId);
      } catch {}
    }
    this.states.delete(id);
    this.deps.log.info({ id }, 'scale removed');
    this.emit('removed', id);
    this.showHotspots();
  }

  /**
   * A platform's device was deleted: the scale stops weighing it (if it answers), so it isn't added back. The last one
   * takes the scale with it: there'd be nowhere left to switch a platform on, or to remove the scale.
   */
  private platformRemoved(pillId: string): void {
    const m = /^scale-([0-9a-f]{12})-([0-3])$/.exec(pillId);
    if (!m) return;
    const [, id, i] = m;
    const b = this.boards.get(id!);
    if (!b) return;
    if (!this.deps.pills.platformsOf(id!).size) return void this.remove(id!);
    const index = Number(i);
    const turnOff = [...new Set([...b.saved.turnOff, index])];
    this.write(id!, { ...b.saved, turnOff, platforms: b.saved.platforms.map((p) => (p.index === index ? { ...p, enabled: false } : p)) });
    void this.serial(id!, async () => {
      try {
        const client = (await this.trusted(id!)).client;
        await client.changeSettings({ scales: [{ index, enabled: false }] });
        const now = this.boards.get(id!);
        if (now) this.write(id!, { ...now.saved, turnOff: now.saved.turnOff.filter((x) => x !== index) });
      } catch (err) {
        // Told when it's back (sync()).
        this.fail(id!, err);
      }
    });
    this.changed(id!);
  }

  /** A platform's device was renamed: the scale's own name for it follows. */
  private nameChanged(id: string, index: number, name: string): void {
    const b = this.boards.get(id);
    const p = b?.saved.platforms.find((x) => x.index === index);
    const want = fitScaleText(name, NAME_BYTES);
    if (!b || !p || !want || p.name === want) return;
    const key = `${id}:${index}`;
    clearTimeout(this.nameTimers.get(key));
    const t = setTimeout(
      () => {
        this.nameTimers.delete(key);
        void this.serial(id, async () => {
          try {
            const client = (await this.trusted(id)).client;
            this.takeSettings(id, await client.changeSettings({ scales: [{ index, name: want }] }));
          } catch (err) {
            this.fail(id, err);
          }
        });
      },
      this.deps.fast ? 5 : 2000,
    );
    t.unref?.();
    this.nameTimers.set(key, t);
  }

  // ---- firmware: scales update themselves, from their firmware's releases on GitHub

  private sleep(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, this.deps.fast ? Math.min(ms, 20) : ms));
  }

  /** A client for a scale whose firmware updates itself. */
  private async updater(id: string): Promise<{ client: ScaleClient; info: ScaleInfo }> {
    const reached = await this.trusted(id).catch((err: Error) => {
      if (err instanceof ScaleError) throw err;
      this.fail(id, err);
      throw new ScaleError(`The scale didn't answer: ${err.message}`, 502);
    });
    if ((reached.info.api ?? 1) < 2) throw new ScaleError("This scale's firmware can't update itself: set it up again over USB", 409);
    return reached;
  }

  /**
   * Has a scale look for newer firmware, waits (half a minute at most) for it to finish looking, and returns the scale
   * with what it found in `update`.
   */
  async checkFirmware(id: string): Promise<ScaleBoard> {
    if (!this.boards.has(id)) throw new ScaleError('Unknown scale', 404);
    await this.serial(id, async () => {
      const { client } = await this.updater(id);
      // 409: it's looking (or updating) already, which will do.
      await client.update('check').catch((err: Error & { status?: number | null }) => {
        if (err.status !== 409) throw new ScaleError(`The scale couldn't look for updates: ${err.message}`, 502);
      });
      const until = this.now() + (this.deps.fast ? 5000 : CHECK_MS);
      let status: ScaleUpdateStatus | null = null;
      while (this.now() < until) {
        await this.sleep(1000);
        status = await client.updateStatus().catch(() => null);
        if (status && status.state !== 'checking') break;
      }
      const b = this.boards.get(id);
      if (b && status) {
        b.update = status.available?.version ?? null;
        b.selfUpdating = ['downloading', 'installing', 'restarting'].includes(status.state);
      }
      if (status?.error && status.state === 'idle') throw new ScaleError(`The scale couldn't look for updates: ${status.error}`, 502);
      await this.trusted(id).catch(() => undefined);
    });
    this.changed(id, true);
    return this.view(id)!;
  }

  /**
   * Has a scale update itself to the newest firmware it knows of, and waits (a few minutes at most) for it to come back
   * running it.
   */
  async updateFirmware(id: string): Promise<ScaleBoard> {
    const b = this.boards.get(id);
    if (!b) throw new ScaleError('Unknown scale', 404);
    if (b.updating) throw new ScaleError('Already updating', 409);
    b.updating = true;
    b.error = null;
    this.changed(id, true);
    let version: string | null = null;
    try {
      await this.serial(id, async () => {
        const { client, info } = await this.updater(id);
        const from = info.version;
        const before = await client.updateStatus().catch(() => null);
        await client.update('install').catch((err: Error & { status?: number | null }) => {
          if (err instanceof ScaleRequestError && err.status === 404)
            throw new ScaleError('The scale has no newer firmware to update to', 404);
          if (err instanceof ScaleRequestError && err.status === 409) throw new ScaleError(`The scale is busy: ${err.message}`, 409);
          throw err;
        });
        this.deps.log.info({ id, from, to: before?.available?.version ?? info.update ?? null }, 'a scale is updating itself');
        const until = this.now() + (this.deps.fast ? 10_000 : UPDATE_MS);
        for (;;) {
          await this.sleep(3000);
          // While it restarts nothing answers. It clears `error` before it answers an install, so an error now, with it
          // idle, is this install failing (even if it's the same as the last one's).
          const status = await client.updateStatus(4000).catch(() => null);
          if (status?.state === 'idle' && status.error) throw new Error(status.error);
          const now = await client.info(4000).catch(() => null);
          if (now && now.version !== from && !now.updating) {
            version = now.version;
            break;
          }
          if (this.now() > until) throw new Error("It hasn't come back on newer firmware yet");
        }
        const cur = this.boards.get(id);
        if (cur) this.write(id, { ...cur.saved, firmware: version });
        for (const pillId of this.deps.pills.platformsOf(id).values()) this.deps.pills.setPlatform(pillId, {}, version);
        await this.trusted(id).catch(() => undefined);
      });
      this.deps.log.info({ id, version }, 'scale firmware updated');
    } catch (err) {
      if (err instanceof ScaleError && err.statusCode !== 502) throw err;
      b.error = `update: ${(err as Error).message}`;
      throw new ScaleError(`The update didn't finish: ${(err as Error).message}`, 502);
    } finally {
      b.updating = false;
      this.changed(id, true);
    }
    return this.view(id)!;
  }
}

/** Lets an answer with this status go by. */
const ignore =
  (status: number) =>
  (err: Error & { status?: number | null }): void => {
    if (err.status !== status) throw err;
  };

/** What each platform of a scale is set up for, by its number. Ones that are off have none. */
type Weighs = ReadonlyMap<number, ContainerKind>;
const weighed = (scales: readonly { index?: number; kind: string; enabled?: boolean }[]): Weighs =>
  new Map(scales.flatMap((p, i) => (p.enabled === false ? [] : [[p.index ?? i, containerOf(p.kind)] as const])));

/** What its firmware can do, of what the hub keeps in mind. Undefined if it doesn't say. */
const featuresOf = (info: ScaleInfo): string[] | undefined =>
  Array.isArray(info.features) ? KNOWN_FEATURES.filter((f) => info.features!.includes(f)) : undefined;

/** The keg in a keg_up or keg_empty: when it was, and what the hub keeps with the event. */
function kegOfEvent(keg: unknown): { kegged: number | null; ended: number | null; data: Record<string, unknown> } | null {
  if (!keg || typeof keg !== 'object') return null;
  const k = keg as Record<string, unknown>;
  const ms = (v: unknown) => (typeof v === 'number' && v > 1_600_000_000 ? Math.floor(v) * 1000 : null);
  return { kegged: ms(k.kegged), ended: ms(k.ended), data: kegData(k.id, k.name) };
}

const kegData = (id: unknown, name: unknown): Record<string, unknown> => ({
  ...(typeof id === 'string' ? { keg: id.slice(0, 40) } : {}),
  ...(typeof name === 'string' ? { name: name.slice(0, 60) } : {}),
});

/** A saved scale with what older saves don't have filled in. */
function upgradeBoard(raw: Record<string, unknown>, id: string): SavedBoard {
  const str = (k: string) => (typeof raw[k] === 'string' ? (raw[k] as string) : null);
  const list = Array.isArray(raw.platforms) ? (raw.platforms as Partial<SavedPlatform>[]) : [];
  return {
    name: str('name') ?? SCALE_NAME,
    model: str('model') ?? '',
    hostname: str('hostname') ?? scaleHostname(id),
    ip: str('ip'),
    token: str('token') ?? '',
    linkToken: str('linkToken') ?? '',
    relayTokenId: str('relayTokenId'),
    relayToken: str('relayToken'),
    relay: raw.relay === true,
    firmware: str('firmware'),
    betas: raw.betas === true,
    cfg: str('cfg'),
    turnOff: Array.isArray(raw.turnOff) ? raw.turnOff.filter((i): i is number => Number.isInteger(i) && i >= 0 && i < MAX_PLATFORMS) : [],
    gaps: (Array.isArray(raw.gaps) ? (raw.gaps as Partial<Gap>[]) : []).flatMap((g) =>
      Number.isInteger(g?.index) && Number.isFinite(g.from) && Number.isFinite(g.to) ? [{ index: g.index!, from: g.from!, to: g.to! }] : [],
    ),
    code: parseScaleCode(str('code') ?? ''),
    features: strings(raw.features),
    kegsRev: str('kegsRev'),
    deletedKegs: strings(raw.deletedKegs),
    kegTypes: raw.kegTypes && typeof raw.kegTypes === 'object' ? (raw.kegTypes as Record<string, SharedType>) : null,
    platforms: Array.from({ length: MAX_PLATFORMS }, (_, index) => {
      const p = list.find((x) => x?.index === index) ?? {};
      return {
        index,
        enabled: p.enabled === true,
        name: typeof p.name === 'string' ? p.name : `Scale ${index + 1}`,
        container: containerOf(typeof p.container === 'string' ? p.container : 'co2'),
        calibrated: p.calibrated === true,
        dt: typeof p.dt === 'number' ? p.dt : 0,
        sck: typeof p.sck === 'number' ? p.sck : 0,
      };
    }),
  };
}

/** A platform's state from a report. */
function liveOf(p: Record<string, unknown> & { index: number }, at: number): ScaleLive {
  const day = p.day as { since?: number; used_g?: number | null; pours?: number } | null | undefined;
  return {
    at,
    ok: p.ok === true,
    stable: p.stable === true,
    removed: p.removed === true,
    fault: p.fault === true,
    low: p.low === true,
    empty: p.empty === true,
    leak: p.leak === true,
    lossRate: numOrNull(p.loss_g_per_h),
    grossG: numOrNull(p.gross_g),
    day: day
      ? { since: typeof day.since === 'number' ? day.since * 1000 : null, usedG: numOrNull(day.used_g) ?? 0, pours: day.pours ?? null }
      : null,
  };
}

/** Its log says which events it sent, with the id it sent each with (firmware with the "event-id" feature). */
const hasEventIds = (info: ScaleInfo): boolean => info.features?.includes('event-id') === true;

/**
 * An event from a scale's log (/api/events) as it would have come: `t` (s) when it happened (a pour's start), named
 * as the webhooks name it (a top-up is a pour, marked as one), with the numbers it kept. Null for one that's never sent
 * and says nothing of what's in a keg (purge, tare, most calibrations) or without an id. `purged`: what was run off just
 * before it, g.
 */
function loggedEvent(
  raw: unknown,
  density: number | null,
  purged: number,
): { at: number; kind: ScaleEventKind | LogKind; data: Record<string, unknown>; eventId: string } | null {
  if (!raw || typeof raw !== 'object') return null;
  const { t, event, event_id: eventId, ...rest } = raw as Record<string, unknown>;
  if (typeof t !== 'number' || !Number.isInteger(t) || t < 1_700_000_000) return null;
  if (typeof eventId !== 'string' || !eventId || eventId.length > 120) return null;
  const kind = event === 'top_up' ? 'pour' : event;
  if (!isLogKind(kind) && !(SCALE_EVENT_KINDS as readonly unknown[]).includes(kind)) return null;
  if (kind === 'calibrate' && numOrNull(rest.ratio) === null) return null;
  const data: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rest)) if (/^[a-z_]{1,32}$/.test(k) && numOrNull(v) !== null) data[k] = v;
  if (kind === 'keg_up' || kind === 'keg_empty') Object.assign(data, kegData(rest.keg, rest.name));
  if (kind === 'pour') {
    data.started = t;
    if (event === 'top_up') data.top_up = true;
    if (purged > 0) data.purged_g = purged;
    // What the scale works out for it when it sends it.
    if (density && density > 0) {
      if (typeof data.g === 'number') data.ml = Math.round(data.g / density);
      if (purged > 0) data.purged_ml = Math.round(purged / density);
    }
  }
  return { at: t * 1000, kind: kind as ScaleEventKind | LogKind, data, eventId };
}

/** Whether an event the hub has (its JSON) is about the same amount as one from the scale's log: a pour's grams. */
function sameAmount(json: string, data: Record<string, unknown>): boolean {
  let had: Record<string, unknown> = {};
  try {
    had = JSON.parse(json) as Record<string, unknown>;
  } catch {}
  const a = numOrNull(had.g);
  const b = numOrNull(data.g);
  return a === null || b === null || Math.abs(a - b) < 1;
}

import { createHmac, pbkdf2Sync, randomBytes, timingSafeEqual } from 'node:crypto';
import type { ScaleConfirm } from '@rapthooker/shared';
import { request, ScreenRequestError } from '../screens/client.js';

/** What a RogueBrew Scale says about itself at /api/info (the firmware's README). Fields only get added. */
export interface ScaleInfo {
  firmware: string;
  version: string;
  /** 2 on: it updates itself (/api/update). */
  api: number;
  model: string;
  /** What people call its board ("RogueBrew Scale board, Rev A"). */
  board?: string;
  /** esptool's name for its chip ("esp32c3"). */
  chip?: string;
  id: string;
  mac: string;
  hostname: string;
  name: string;
  hub: string;
  claimed: boolean;
  /** An admin password is set on it. */
  auth?: boolean;
  state: 'setup' | 'connecting' | 'online' | 'offline';
  /** Updating itself. */
  updating?: boolean;
  /** Newer firmware it knows of, that it can update itself to, or null. */
  update?: string | null;
  /** It's offered pre-releases of its firmware too. */
  betas?: boolean;
  features?: string[];
  /** HMAC of the challenge sent with /api/info, keyed with the scale's key (scaleProof). */
  proof?: string;
  wifi: { ssid: string; ip?: string; rssi?: number; channel: number; hotspot: string; hotspotOn: boolean };
  setup: { trial: 'idle' | 'testing' | 'connected' | 'failed'; error: string; ip?: string; saved: boolean };
  /**
   * Taking it over: one waiting for a yes, and how (`code`: the request again with its setup code; `button`: BOOT).
   * `nonce`: what a proof of its setup code is made with (firmware with the "setup-code" feature), good for one try.
   */
  adopt?: { waiting: boolean; expiresIn: number; hub?: string; confirm?: string[]; nonce?: string };
  link?: { url: string; lastAt?: number; lastCode?: number; lastError?: string; queued?: number };
  relay?: {
    enabled: boolean;
    url: string;
    heard: number;
    sent: number;
    dropped?: number;
    lastAt?: number;
    lastCode?: number;
    lastError: string;
  };
  clock?: { valid: boolean; source: string; epoch: number };
  scales: { index: number; id: string; name: string; kind: string; ok: boolean; calibrated?: boolean }[];
  system: {
    uptime: number;
    heap: number;
    sketchSize?: number;
    freeSketch?: number;
    sketchMd5?: string;
    resetReason?: string;
    chip?: string;
    boot?: number;
  };
}

/** One platform in the scale's settings (GET /api/settings `scales`). */
export interface ScaleSettingsPlatform {
  index?: number;
  enabled: boolean;
  name: string;
  kind: string;
  dt: number;
  sck: number;
  calibrated?: boolean;
  container: number;
  capacity: number;
  density: number;
  low: number;
  pourMin: number;
  /** Firmware 1.0.2 on: up to this much (g) with a pour soon after is purging the line (0: off). */
  purgeMax?: number;
  /** Firmware 1.0.2 on: how soon (s) the pour must follow. */
  purgeGap?: number;
  /** The "drinks" feature: the biggest drink, however many pours it takes, ml. */
  drinkMax?: number;
  leakGph: number;
  smoothing?: number;
  stable?: number;
  sim?: boolean;
  [key: string]: unknown;
}

/** The scale's settings as it shows them (secrets hidden). Only what the hub uses is typed. */
export interface ScaleSettings {
  name: string;
  hostname?: string;
  scales: ScaleSettingsPlatform[];
  log?: { enabled: boolean; interval: number; retention?: number };
  link?: { url: string; tokenSet?: boolean };
  relay?: { enabled: boolean; url: string; tokenSet?: boolean };
  /** Its own updates: pre-releases too, and whether it checks daily by itself. */
  update?: { betas: boolean; check: boolean };
  [key: string]: unknown;
}

/** How the scale's own updates are going (GET /api/update). */
export interface ScaleUpdateStatus {
  model: string;
  current: string;
  repo: string;
  betas: boolean;
  check: boolean;
  state: 'idle' | 'checking' | 'downloading' | 'installing' | 'restarting';
  /** 0-100 while downloading or installing. */
  percent: number | null;
  /** What went wrong with the last check or install ('' if nothing). */
  error: string;
  /** When it last checked, unix seconds (0: never). */
  checkedAt: number;
  /** The newer firmware it knows of, or null. */
  available: { version: string; tag: string; beta: boolean; size: number; url: string } | null;
}

/** A keg or cylinder as the scale has it (GET /api/kegs, firmware with the "kegs" feature; its docs/kegs.md). */
export interface ScaleKeg {
  id: string;
  /** The platform it's on, 0-3. */
  scale: number;
  kind: 'keg' | 'co2';
  name: string;
  style: string;
  abv: number | null;
  /** Epoch s; `ended` is null while it's on. */
  kegged: number;
  ended: number | null;
  type?: string;
  type_id?: string;
  empty_g: number;
  capacity_g: number;
  density?: number;
  /** What went in, g; null until it has read something. It can still change until `start_final`. */
  start_g: number | null;
  start_final?: boolean;
  /**
   * What's in it now, or when it ended, g. With the "left-by-pours" feature that's what went in less everything poured,
   * and `weighed_g` is what the scale reads.
   */
  left_g?: number | null;
  weighed_g?: number | null;
  /** The platform's settings before it. */
  before?: { empty_g: number; capacity_g: number; density: number };
  [key: string]: unknown;
}

/** A type of keg or cylinder on the scale (GET /api/keg-types, the "keg-types" feature). */
export interface ScaleKegType {
  id: string;
  name: string;
  kind: 'keg' | 'co2';
  empty_g: number | null;
  capacity_ml?: number | null;
  capacity_g?: number | null;
  built_in?: boolean;
}

/** What the hub hands a scale when it sets it up or takes it over. */
export interface ScaleClaim {
  token: string;
  hub: string;
  name?: string;
  link?: { url: string; token: string };
  /** Without `enabled`, whether it relays stays as the scale has it. */
  relay?: { enabled?: boolean; url: string; token: string };
  settings?: Record<string, unknown>;
  /** The hub's clock (epoch s), for a scale that hasn't got the time (it logs nothing until it has). */
  time?: number;
}

export interface ScaleSetupBody extends ScaleClaim {
  ssid: string;
  password: string;
  channel: number;
}

export interface ScaleSetupStatus {
  trial: 'idle' | 'testing' | 'connected' | 'failed';
  error: string;
  ip?: string;
  saved: boolean;
  channel?: number;
}

/** A platform's live state in GET /api/status (only what the hub uses). */
export interface ScaleStatusPlatform {
  i: number;
  enabled: boolean;
  present?: boolean;
  calibrated?: boolean;
  gross?: number | null;
  net?: number | null;
  pct?: number | null;
  stable?: boolean;
  op?: string | null;
  opProgress?: number;
  last?: { ok: boolean; msg: string; ago: number; id: number };
  [key: string]: unknown;
}

export interface ScaleStatus {
  scales: ScaleStatusPlatform[];
  time?: { epoch: number; valid: boolean; source: string };
  [key: string]: unknown;
}

/** A name cut to what a scale takes: it counts UTF-8 bytes, so letters with accents count twice. */
export function fitScaleText(text: string, bytes: number): string {
  let out = '';
  let n = 0;
  for (const c of text.trim()) {
    n += Buffer.byteLength(c);
    if (n > bytes) break;
    out += c;
  }
  return out.trim();
}

/** What a scale with key `token` answers to `challenge` (the firmware's /api/info). */
export function scaleProof(token: string, id: string, challenge: string): string {
  return createHmac('sha256', token).update(`rbscale-proof:${id}:${challenge}`).digest('hex');
}

/**
 * The proof that the hub knows scale `id`'s setup code, for a request with this `nonce` (its /api/info `adopt.nonce`)
 * that gives it the key `token` (the firmware's docs/api.md, "The setup code"). The code's key is PBKDF2: slow on purpose.
 */
export function scaleCodeProof(code: string, id: string, nonce: string, token: string): string {
  const key = pbkdf2Sync(code.toUpperCase(), `rbscale-code:${id}`, 10_000, 32, 'sha256');
  return createHmac('sha256', key).update(`rbscale-code:${id}:${nonce}:${token}`).digest('hex');
}

/** How long a scale says to wait before it looks at another setup code (seconds), from the error it answered with. */
export const retryInOf = (err: unknown): number | null => {
  const r = (err as { retryIn?: unknown } | null)?.retryIn;
  return typeof r === 'number' && Number.isFinite(r) && r > 0 ? Math.ceil(r) : null;
};

/** Whether `proof` is the scale's answer to `challenge`, compared in constant time. */
export function provesScaleKey(proof: unknown, token: string, id: string, challenge: string): boolean {
  if (typeof proof !== 'string' || !/^[0-9a-f]{64}$/i.test(proof)) return false;
  return timingSafeEqual(Buffer.from(proof.toLowerCase(), 'hex'), Buffer.from(scaleProof(token, id, challenge), 'hex'));
}

export { ScreenRequestError as ScaleRequestError };

const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const CUT_SHORT = 'its answer was cut short';

const isKind = (v: unknown): v is 'keg' | 'co2' => v === 'keg' || v === 'co2';

function isKeg(v: unknown): v is ScaleKeg {
  const k = v as Partial<ScaleKeg> | null;
  return (
    !!k &&
    typeof k.id === 'string' &&
    /^[\w-]{1,40}$/.test(k.id) &&
    isKind(k.kind) &&
    [k.scale, k.kegged, k.empty_g, k.capacity_g].every(isNumber) &&
    (k.ended === null || isNumber(k.ended))
  );
}

function isKegType(v: unknown): v is ScaleKegType {
  const t = v as Partial<ScaleKegType> | null;
  return !!t && typeof t.id === 'string' && typeof t.name === 'string' && isKind(t.kind) && (t.empty_g === null || isNumber(t.empty_g));
}

/** A RogueBrew Scale (its firmware's web API is the other side). */
export class ScaleClient {
  constructor(
    readonly host: string,
    private readonly token: string | null = null,
    private readonly localAddress?: string,
  ) {}

  private bearer(): Record<string, string> {
    return this.token ? { Authorization: 'Bearer ' + this.token } : {};
  }

  private async call<T>(
    method: string,
    path: string,
    json?: unknown,
    timeoutMs = 10_000,
    auth = true,
  ): Promise<{ status: number; data: T }> {
    const headers: Record<string, string> = auth ? this.bearer() : {};
    if (json !== undefined) headers['Content-Type'] = 'application/json';
    const res = await request(this.host, path, {
      method,
      headers,
      body: json === undefined ? undefined : JSON.stringify(json),
      timeoutMs,
      localAddress: this.localAddress,
    });
    let data: unknown = null;
    try {
      data = JSON.parse(res.body.toString('utf8'));
    } catch {}
    if (res.status < 200 || res.status >= 300) {
      const error = (data as { error?: string } | null)?.error;
      const err = new ScreenRequestError(error ?? `HTTP ${res.status}`, res.status);
      // A wrong setup code: how long before it looks at another.
      const retryIn = (data as { retryIn?: unknown } | null)?.retryIn;
      if (typeof retryIn === 'number') Object.assign(err, { retryIn });
      throw err;
    }
    // Short of memory, it can stop part way. It has done what it was asked, but there's nothing to go by.
    if (method === 'GET' && data === null && /^\s*[[{]/.test(res.body.toString('utf8'))) {
      throw new ScreenRequestError(CUT_SHORT, null);
    }
    return { status: res.status, data: data as T };
  }

  private async json<T>(method: string, path: string, body?: unknown, timeoutMs?: number, auth = true): Promise<T> {
    return (await this.call<T>(method, path, body, timeoutMs, auth)).data;
  }

  /** What the scale says about itself. Never sent with the key; with `challenge`, a scale that has one proves it. */
  info(timeoutMs = 8000, challenge?: string): Promise<ScaleInfo> {
    return this.json('GET', `/api/info${challenge ? `?challenge=${challenge}` : ''}`, undefined, timeoutMs, false);
  }

  /**
   * Has the scale here prove it's scale `id` with this client's key, without sending the key. Throws if it's another
   * scale, not a scale at all, or one without the key (reset, or taken over by another hub): status 401.
   */
  async prove(id: string, timeoutMs = 8000): Promise<ScaleInfo> {
    const { info, proved } = await this.look(id, timeoutMs);
    if (!proved) throw new ScreenRequestError("the scale there doesn't have the hub's key", 401);
    return info;
  }

  /**
   * Scale `id` here, and whether it proves it has this client's key. Throws if nothing answers, or it's another device.
   */
  async look(id: string, timeoutMs = 8000): Promise<{ info: ScaleInfo; proved: boolean }> {
    const challenge = randomBytes(16).toString('hex');
    const info = await this.info(timeoutMs, challenge);
    if (info.id !== id) throw new ScreenRequestError('another device is at that address', null);
    return { info, proved: !!this.token && provesScaleKey(info.proof, this.token, id, challenge) };
  }

  setup(body: ScaleSetupBody, code?: string): Promise<{ ok: boolean; trial: string; channel?: number }> {
    return this.withCode(code, body.token, (proof) => this.json('POST', '/api/setup', { ...body, ...proof }));
  }

  setupStatus(): Promise<ScaleSetupStatus> {
    return this.json('GET', '/api/setup', undefined, 4000);
  }

  finish(): Promise<unknown> {
    return this.json('POST', '/api/setup/finish');
  }

  /**
   * Takes the scale over: done (at once with its key, its setup code, or on one nobody has), or waiting for someone at
   * the scale to say yes (`confirm`: how they can; before firmware API level 3, only BOOT).
   */
  async adopt(body: ScaleClaim, code?: string): Promise<{ done: boolean; confirm: ScaleConfirm[] }> {
    const res = await this.withCode(code, body.token, (proof) =>
      this.call<{ ok: boolean; waiting?: string; confirm?: unknown }>('POST', '/api/adopt', { ...body, ...proof }),
    );
    const said = Array.isArray(res.data?.confirm) ? res.data.confirm : [];
    const confirm = said.filter((c): c is ScaleConfirm => c === 'code' || c === 'button');
    return { done: res.status === 200 && !res.data?.waiting, confirm: confirm.length ? confirm : ['button'] };
  }

  /**
   * Sends a request with a proof of the setup code (if there's one), made with a nonce fresh from the scale. A nonce
   * that went stale in between is tried once more with a new one. Firmware without setup codes gets none.
   */
  private async withCode<T>(code: string | undefined, token: string, send: (proof: Record<string, string>) => Promise<T>): Promise<T> {
    if (!code) return send({});
    for (let tries = 0; ; tries++) {
      const info = await this.info(8000);
      const nonce = info.adopt?.nonce;
      if (typeof nonce !== 'string' || !/^[0-9a-f]{16,64}$/i.test(nonce)) return send({});
      try {
        return await send({ nonce, codeProof: scaleCodeProof(code, info.id, nonce, token) });
      } catch (err) {
        if (tries === 0 && err instanceof ScreenRequestError && err.status === 409 && /nonce/i.test(err.message)) continue;
        throw err;
      }
    }
  }

  release(): Promise<unknown> {
    return this.json('POST', '/api/release', {});
  }

  settings(): Promise<ScaleSettings> {
    return this.json('GET', '/api/settings');
  }

  /** Changes settings: only the fields given. */
  async changeSettings(body: Record<string, unknown>): Promise<ScaleSettings> {
    const res = await this.json<{ ok: boolean; settings?: ScaleSettings }>('POST', '/api/settings', body);
    return res?.settings ?? (await this.settings());
  }

  status(): Promise<ScaleStatus> {
    return this.json('GET', '/api/status');
  }

  /** The averages a platform logged between two times (s): `p` is [[t, g], …], at most `points` of them. */
  history(scale: number, from: number, to: number, points: number): Promise<{ bucket: number; p: [number, number][] }> {
    return this.json('GET', `/api/history?scale=${scale}&from=${from}&to=${to}&points=${points}`, undefined, 20_000, false);
  }

  /** What a platform noticed between two times (s), from its log: 5000 at most, and `more` if there were more. */
  events(scale: number, from: number, to: number): Promise<{ events?: unknown[]; more?: boolean }> {
    return this.json('GET', `/api/events?scale=${scale}&from=${from}&to=${to}`, undefined, 20_000, false);
  }

  /** Every keg and cylinder it has: what's on, then the earlier ones. `rev` changes whenever one does. */
  async kegs(): Promise<{ rev: string; kegs: ScaleKeg[] }> {
    const res = await this.json<{ rev?: unknown; kegs?: unknown }>('GET', '/api/kegs', undefined, 20_000, false);
    const kegs = Array.isArray(res?.kegs) ? res.kegs : null;
    if (!kegs) throw new ScreenRequestError("the scale's kegs didn't read", null);
    return { rev: String(res.rev ?? ''), kegs: kegs.filter(isKeg) };
  }

  /** Kegs one up. With an id there already is, nothing changes, so it can be sent again. */
  async startKeg(body: Record<string, unknown>): Promise<{ ok: boolean; rev: string; keg: ScaleKeg }> {
    const res = await this.json<{ ok: boolean; rev: string; keg: ScaleKeg } | null>('POST', '/api/kegs', body);
    if (!res?.keg) throw new ScreenRequestError(CUT_SHORT, null, true);
    return res;
  }

  /** Changes a keg: only what's given. */
  changeKeg(body: Record<string, unknown>): Promise<{ ok: boolean; rev: string; keg: ScaleKeg }> {
    return this.json('POST', '/api/kegs/change', body);
  }

  deleteKeg(id: string): Promise<unknown> {
    return this.json('POST', '/api/kegs/delete', { id });
  }

  async kegTypes(): Promise<ScaleKegType[]> {
    const res = await this.json<{ types?: unknown }>('GET', '/api/keg-types', undefined, undefined, false);
    if (!Array.isArray(res?.types)) throw new ScreenRequestError("the scale's keg types didn't read", null);
    return res.types.filter(isKegType);
  }

  /** Adds a type, or changes the one with its id. */
  saveKegType(body: Record<string, unknown>): Promise<unknown> {
    return this.json('POST', '/api/keg-types', body);
  }

  deleteKegType(id: string): Promise<unknown> {
    return this.json('POST', '/api/keg-types/delete', { id });
  }

  /** Zeroing or calibrating a platform: done by the scale over a couple of seconds of readings. */
  op(index: number, op: string, mass?: number): Promise<unknown> {
    return this.json('POST', '/api/scale', { i: index, op, ...(mass !== undefined ? { mass } : {}) });
  }

  /** Sets the scale's clock (ms), if it hasn't got the time from the internet (or always, with `force`). */
  time(epochMs: number, force = false): Promise<{ ok: boolean; set: boolean }> {
    return this.json('POST', '/api/time', { epoch: Math.floor(epochMs / 1000), force });
  }

  identify(): Promise<unknown> {
    return this.json('POST', '/api/identify');
  }

  reboot(): Promise<unknown> {
    return this.json('POST', '/api/reboot');
  }

  /** Factory reset: forgets everything (its Wi-Fi too, unless kept). */
  reset(keepWifi = false): Promise<unknown> {
    return this.json('POST', '/api/reset', { keepWifi });
  }

  async log(): Promise<string> {
    const res = await request(this.host, '/api/log', { headers: this.bearer(), localAddress: this.localAddress });
    if (res.status !== 200) throw new ScreenRequestError(`HTTP ${res.status}`, res.status);
    return res.body.toString('utf8');
  }

  /** How its own updates are going, and the newer firmware it knows of. */
  updateStatus(timeoutMs = 6000): Promise<ScaleUpdateStatus> {
    return this.json('GET', '/api/update', undefined, timeoutMs);
  }

  /**
   * Has it look for newer firmware, or download and install the newest it knows of and restart: both carry on after it
   * answers (202). Throws with status 409 if it's busy already, 404 if there's nothing newer to install.
   */
  update(action: 'check' | 'install'): Promise<unknown> {
    return this.json('POST', '/api/update', { action });
  }
}

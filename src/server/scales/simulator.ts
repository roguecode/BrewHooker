import { createHash, randomBytes, randomInt } from 'node:crypto';
import { EventEmitter } from 'node:events';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  MAX_PLATFORMS,
  parseScaleCode,
  SCALE_CODE_CHARS,
  SCALE_CODE_LENGTH,
  SCALE_FIRMWARE,
  SCALE_FIRMWARE_REPO,
  scaleHostname,
  scaleHotspot,
  type UsbPort,
  type UsbStatus,
} from '@rapthooker/shared';
import { request } from '../screens/client.js';
import { compareVersions, md5 } from '../screens/firmware.js';
import { UsbError, type FlashRegion, type UsbBoard } from '../screens/usb/types.js';
import { scaleCodeProof, scaleProof } from './client.js';
import { FakeDrinks, type FakePour } from './fake-drinks.js';
import { FakeKegs, type FakeKegHost } from './fake-kegs.js';
import {
  CHIP_IDS,
  SCALE_APP_AT,
  scaleImageMarker,
  sha256,
  type ScaleBoardFirmware,
  type ScaleFirmwareImage,
  type ScaleFirmwareRelease,
} from './firmware.js';
import { ScaleFirmwareError, type ScaleFirmwareSource } from './firmware-source.js';
import type { ScaleUsb } from './usb.js';

/**
 * A pretend RogueBrew Scale, for tests, the end-to-end tests and the development server: it answers like the firmware,
 * opens its hotspot until it's set up, weighs made-up containers, logs them and reports them to the hub it's given, and
 * updates itself to pretend newer firmware. MockScaleUsb is a pretend board plugged into the hub, which becomes one when
 * it's written to, and MockScaleFirmware the pretend firmware a hub in mock mode puts on it.
 */

/** The boards the pretend firmware is for, as the real firmware's releases have them. */
export const PRETEND_BOARDS: readonly { model: string; name: string; chip: string }[] = [
  { model: 'esp32s3-supermini', name: 'ESP32-S3 SuperMini', chip: 'esp32s3' },
  { model: 'rbscale-a', name: 'RogueBrew Scale board, Rev A', chip: 'esp32c3' },
];

const pretendBoard = (model: string) => PRETEND_BOARDS.find((b) => b.model === model) ?? PRETEND_BOARDS[0]!;

/** A whole ESP32 app image with the scale firmware's marker (one segment, its checksum and SHA-256), for a board. */
export function fakeScaleImage(version: string, model = 'esp32s3-supermini', chipId = CHIP_IDS[pretendBoard(model).chip]!): Buffer {
  const payload = Buffer.from(`\0RBSCALE-FW:${model}:${version}\0 the rest of the firmware`);
  const head = Buffer.alloc(24);
  head[0] = 0xe9;
  head[1] = 1;
  head[2] = 2;
  head[3] = 0x2f;
  head.writeUInt32LE(0x40370000, 4);
  head.writeUInt16LE(chipId, 12);
  head[23] = 1;
  const segment = Buffer.alloc(8);
  segment.writeUInt32LE(0x3c000020, 0);
  segment.writeUInt32LE(payload.length, 4);
  let sum = 0xef;
  for (const b of payload) sum ^= b;
  let image = Buffer.concat([head, segment, payload]);
  const pad = (16 - ((image.length + 1) % 16)) % 16;
  image = Buffer.concat([image, Buffer.alloc(pad), Buffer.from([sum])]);
  return Buffer.concat([image, createHash('sha256').update(image).digest()]);
}

/** The flash from 0 to the app: a boot loader's first byte, and the scale's partition table. */
export function fakeScaleBoot(): Buffer {
  const blob = Buffer.alloc(0x10000, 0xff);
  blob[0] = 0xe9;
  const entry = (at: number, type: number, subtype: number, offset: number, size: number, label: string) => {
    blob[at] = 0xaa;
    blob[at + 1] = 0x50;
    blob[at + 2] = type;
    blob[at + 3] = subtype;
    blob.writeUInt32LE(offset, at + 4);
    blob.writeUInt32LE(size, at + 8);
    blob.fill(0, at + 12, at + 28);
    blob.write(label, at + 12, 'latin1');
    blob.writeUInt32LE(0, at + 28);
  };
  entry(0x8000, 1, 2, 0x9000, 0x5000, 'nvs');
  entry(0x8020, 1, 0, 0xe000, 0x2000, 'otadata');
  entry(0x8040, 0, 0x10, 0x10000, 0x180000, 'app0');
  entry(0x8060, 0, 0x11, 0x190000, 0x180000, 'app1');
  entry(0x8080, 1, 0x82, 0x310000, 0xf0000, 'spiffs');
  return blob;
}

/** A board's manifest for these images, as a release has it. */
export function fakeScaleManifest(
  board: { model: string; name: string; chip: string },
  version: string,
  data: Buffer = fakeScaleImage(version, board.model),
  boot: Buffer = fakeScaleBoot(),
): ScaleBoardFirmware {
  return {
    model: board.model,
    name: board.name,
    chip: board.chip,
    chipId: CHIP_IDS[board.chip]!,
    version,
    api: 2,
    file: `${board.model}.bin`,
    size: data.length,
    md5: md5(data),
    sha256: sha256(data),
    boot: { file: `${board.model}.boot.bin`, at: 0, size: boot.length, md5: md5(boot), sha256: sha256(boot) },
    appAt: SCALE_APP_AT,
    flashMb: 4,
  };
}

/** Pretend firmware for every pretend board (mock mode): nothing goes to the internet. */
export class MockScaleFirmware implements ScaleFirmwareSource {
  readonly name = 'pretend';
  private readonly release: ScaleFirmwareRelease;
  private readonly images = new Map<string, ScaleFirmwareImage>();

  constructor(version = '1.0.0', boards = PRETEND_BOARDS) {
    const list = boards.map((b) => {
      const data = fakeScaleImage(version, b.model);
      const boot = fakeScaleBoot();
      const board = fakeScaleManifest(b, version, data, boot);
      this.images.set(b.model, { board, data, boot });
      return board;
    });
    this.release = { version, api: 2, tag: `v${version}`, beta: false, boards: list };
  }

  latest(): ScaleFirmwareRelease {
    return this.release;
  }

  async refresh(): Promise<ScaleFirmwareRelease> {
    return this.release;
  }

  problem(): null {
    return null;
  }

  async get(model: string): Promise<ScaleFirmwareImage> {
    const image = this.images.get(model);
    if (!image) throw new ScaleFirmwareError(`There's no pretend firmware for the ${model} board`);
    return image;
  }
}

type UpdateState = 'idle' | 'checking' | 'downloading' | 'installing' | 'restarting';

/** A version with its minor number this much higher (1.0.0 and 2 make 1.2.0). */
const minorUp = (version: string, by: number) => {
  const [major = 0, minor = 0] = version.split(/[.-]/).map(Number);
  return `${major}.${minor + by}.0`;
};

interface FakePlatform {
  enabled: boolean;
  name: string;
  kind: 'co2' | 'keg' | 'other';
  dt: number;
  sck: number;
  offset: number;
  factor: number;
  container: number;
  capacity: number;
  density: number;
  low: number;
  pourMin: number;
  purgeMax: number;
  purgeGap: number;
  /** ml. */
  drinkMax: number;
  leakGph: number;
  /** What's in it now, g. */
  contents: number;
  [key: string]: unknown;
}

/** How long a round of its load cells' wandering takes. */
const WANDER_MS = 5 * 3_600_000;

const PINS = [
  [13, 12],
  [11, 10],
  [9, 8],
  [1, 2],
];

const platformDefaults = (index: number, enabled: boolean): FakePlatform => ({
  enabled,
  name: index === 0 ? 'CO2' : index === 1 ? 'Keg' : `Scale ${index + 1}`,
  kind: index === 1 ? 'keg' : 'co2',
  dt: PINS[index]![0]!,
  sck: PINS[index]![1]!,
  offset: 84_211,
  factor: 21.7,
  container: index === 1 ? 4200 : 6800,
  capacity: index === 1 ? 19_190 : 6350,
  density: 1.01,
  low: 15,
  pourMin: 40,
  purgeMax: 100,
  purgeGap: 60,
  drinkMax: 600,
  leakGph: 25,
  contents: index === 1 ? 15_000 : 5000 - index * 300,
});

export interface FakeScaleOptions {
  mac?: string;
  firmware?: string;
  /** Wi-Fi networks it can join, with their passwords. */
  networks?: Record<string, string>;
  /** Platforms turned on (default 1). */
  platforms?: number;
  /** How often it logs and reports, ms (a real one: its log interval, a minute). */
  logEveryMs?: number;
  /** Already on this network (and so not in setup mode), unclaimed. */
  onNetwork?: string;
  /** Someone at it says yes by themselves this long after an adoption starts waiting for it (null: only by press()). */
  autoPressMs?: number | null;
  /** How long it's unplugged for, in a pretend power cycle, ms. */
  powerOffMs?: number;
  /** It opens its setup hotspot for this long each time it starts, even on Wi-Fi, ms (the firmware's 2 minutes; 0: not). */
  startHotspotMs?: number;
  /** Its events have ids, the same in what it sends and in its log (the "event-id" feature; default true). */
  eventIds?: boolean;
  /** It keeps its own kegs and types (the "kegs" and "keg-types" features; default true). */
  kegs?: boolean;
  /** It says which pours were one drink (the "drinks" feature; default true). */
  drinks?: boolean;
  /** It works out what's left in a keg from what's been poured (the "left-by-pours" feature; default: if it keeps kegs). */
  leftByPours?: boolean;
  /** Its load cells wander: what a keg weighs goes up and down by this much over a few hours, g. */
  wanderG?: number;
  /** Its firmware's HTTP API level (3: it takes ?RBSCALE-HOTSPOT over USB). */
  api?: number;
  /** Its clock isn't set until the hub sets it. */
  noClock?: boolean;
  restartMs?: number;
  /** Its board (a pretend firmware model). */
  model?: string;
  /** The newer firmware it finds when it checks (null: none; default: the next minor version). */
  newer?: string | null;
  /** A pre-release it finds too with betas on (null: none; default: the minor version after that, -beta.1). */
  beta?: string | null;
  /** Its setup code (default BREWDAY234: the development server's pretend scales have it). */
  code?: string;
  /** Firmware with setup codes (default true): its hotspot has the code as its password, and a hub can prove it. */
  setupCode?: boolean;
  /** How long each tenth of a pretend download takes, ms. */
  updateStepMs?: number;
}

export class FakeScale extends EventEmitter {
  readonly mac: string;
  readonly id: string;
  readonly model: string;
  firmware: string;
  name = 'RogueBrew Scale';
  wifi = { ssid: '', pass: '' };
  token = '';
  hub = '';
  adminPass = '';
  link = { url: '', token: '' };
  relay = { enabled: false, url: '', token: '' };
  log = { enabled: true, interval: 60 };
  platforms: FakePlatform[];
  trial: { state: 'idle' | 'testing' | 'connected' | 'failed'; error: string; ip?: string; saved: boolean } = {
    state: 'idle',
    error: '',
    saved: false,
  };
  /** Restarting: nothing answers. */
  down = false;
  clockValid: boolean;
  /** Where its time came from, as the firmware says: NTP, or a hub ("browser"); a hub's never replaces NTP's. */
  clockSource: 'ntp' | 'browser' | 'none';
  /** The times hubs gave it (epoch s), for tests to check. */
  readonly timesSet: number[] = [];
  /** An adoption waiting for the button. */
  waiting: { body: Record<string, unknown>; until: number } | null = null;
  /** What it logged: per platform, [t s, g]. */
  readonly records: [number, number][][] = Array.from({ length: MAX_PLATFORMS }, () => []);
  /** Reports it sent, for tests to check. */
  readonly sent: { event: string; status: number }[] = [];
  /** Things that happened, for tests to check. */
  readonly events: string[] = [];
  port = 0;
  /** Settings changed since it last reported (its device.cfg goes up). */
  cfg = 1;
  /** Its own updates' settings: offered pre-releases too, and checking daily by itself. */
  update = { betas: false, check: true };
  updateState: UpdateState = 'idle';
  updatePercent: number | null = null;
  updateError = '';
  /** When it last checked (unix s, 0: never). */
  checkedAt = 0;
  /** The newer firmware it found. */
  available: { version: string; tag: string; beta: boolean; size: number; url: string } | null = null;
  /** Set it, and the next update fails with this. */
  updateFails: string | null = null;
  /** Where that update fails: as it starts downloading (no DNS, no such file), or installing. */
  updateFailsAt: 'start' | 'install' = 'install';
  /** The firmware it finds on "GitHub": a release, and a pre-release it's only offered with betas on. */
  readonly releases: { stable: string | null; beta: string | null };
  private server: http.Server | null = null;
  private timer: NodeJS.Timeout | null = null;
  private pressTimer: NodeJS.Timeout | null = null;
  /** Its setup hotspot was opened (over USB, or by power cycles) until then, ms. */
  private hotspotUntil = 0;
  /** Its firmware's HTTP API level (tests can make it an older one). */
  api: number;
  /** Its events have ids (tests can make it firmware from before they did). */
  eventIds: boolean;
  /** It keeps its own kegs (tests can make it firmware from before it did). */
  hasKegs: boolean;
  readonly kegs = new FakeKegs(this.kegHost());
  /** It says which pours were one drink (tests can make it firmware from before it did). */
  hasDrinks: boolean;
  leftByPours: boolean;
  /** How far its load cells are out just now, per platform, g: it says so much more than there is. */
  readonly drift = [0, 0, 0, 0];
  /** What part of what's there it reads, per platform: not 1 until it's calibrated right. */
  readonly senses = [1, 1, 1, 1];
  private readonly bornAt = Date.now();
  private readonly drinks = Array.from({ length: MAX_PLATFORMS }, (_, i) => this.drinksOn(i));
  /** Drinks since it started, per platform. */
  private readonly drinkCount = Array.from({ length: MAX_PLATFORMS }, () => 0);
  /** Its setup code: its hotspot's password, and what lets a hub take it over. */
  code: string;
  /** Firmware with setup codes (tests can make it older firmware: an open hotspot, and only BOOT to say yes). */
  setupCode: boolean;
  /** What a proof of the setup code is made with: one try, for 2 minutes (as the firmware's). */
  private nonce = '';
  private nonceAt = 0;
  /** Wrong setup codes in a row, and until when it won't look at another. */
  private codeMisses = 0;
  private codeWaitUntil = 0;
  /** The hub can't be reached: what it sends is lost, as once the scale has stopped trying. */
  linkCut = false;
  /** Its answers to this many changes get lost, though it makes them. */
  loseAnswers = 0;
  /** This many changes never get to it. */
  loseRequests = 0;
  /** Short of memory: what it answers these with ("GET /api/kegs") stops half way. */
  cutShort: RegExp | null = null;
  /** Short of memory: it does these ("POST /api/settings"), and can only answer 503. */
  noRoom: RegExp | null = null;
  /** What's been read from it (paths), and what it hangs up on instead of answering (paths with their query). */
  readonly reads: string[] = [];
  hangUpOn: RegExp | null = null;
  /** How far its clock is ahead of the right time, s. */
  clockAhead = 0;
  /** The events it kept in its log (/api/events), as the firmware keeps them. */
  readonly eventLog: { index: number; t: number; name: string; data: Record<string, unknown> }[] = [];
  private readonly opts: Required<
    Omit<
      FakeScaleOptions,
      | 'mac'
      | 'firmware'
      | 'onNetwork'
      | 'noClock'
      | 'model'
      | 'newer'
      | 'beta'
      | 'api'
      | 'eventIds'
      | 'kegs'
      | 'drinks'
      | 'leftByPours'
      | 'code'
      | 'setupCode'
    >
  >;

  constructor(opts: FakeScaleOptions = {}) {
    super();
    this.mac = (opts.mac ?? '02:42:48:00:00:03').toUpperCase();
    this.id = this.mac.replace(/:/g, '').toLowerCase();
    this.firmware = opts.firmware ?? '1.0.0';
    this.model = opts.model ?? 'esp32s3-supermini';
    this.releases = {
      stable: opts.newer === undefined ? minorUp(this.firmware, 1) : opts.newer,
      beta: opts.beta === undefined ? `${minorUp(this.firmware, 2)}-beta.1` : opts.beta,
    };
    this.clockValid = !opts.noClock;
    this.clockSource = opts.noClock ? 'none' : 'ntp';
    this.opts = {
      networks: opts.networks ?? {},
      platforms: opts.platforms ?? 1,
      logEveryMs: opts.logEveryMs ?? 60_000,
      autoPressMs: opts.autoPressMs === undefined ? null : opts.autoPressMs,
      powerOffMs: opts.powerOffMs ?? 3000,
      startHotspotMs: opts.startHotspotMs ?? 0,
      restartMs: opts.restartMs ?? 300,
      updateStepMs: opts.updateStepMs ?? 150,
      wanderG: opts.wanderG ?? 0,
    };
    this.api = opts.api ?? 3;
    this.eventIds = opts.eventIds ?? true;
    this.hasKegs = opts.kegs ?? true;
    this.hasDrinks = opts.drinks ?? true;
    this.leftByPours = opts.leftByPours ?? this.hasKegs;
    this.code = parseScaleCode(opts.code ?? '') ?? 'BREWDAY234';
    this.setupCode = opts.setupCode ?? true;
    this.platforms = Array.from({ length: MAX_PLATFORMS }, (_, i) => platformDefaults(i, i < this.opts.platforms));
    if (opts.onNetwork) {
      this.wifi = { ssid: opts.onNetwork, pass: this.opts.networks[opts.onNetwork] ?? '' };
    }
  }

  get address(): string {
    return `127.0.0.1:${this.port}`;
  }

  /** What people call its board, and its chip. */
  get board(): string {
    return pretendBoard(this.model).name;
  }

  get chip(): string {
    return pretendBoard(this.model).chip;
  }

  /** Updating itself (not just looking). */
  get updating(): boolean {
    return this.updateState === 'downloading' || this.updateState === 'installing' || this.updateState === 'restarting';
  }

  /** The newest firmware on offer that's newer than what it runs. */
  private newest(): FakeScale['available'] {
    let best: string | null = null;
    for (const v of [this.releases.stable, this.update.betas ? this.releases.beta : null]) {
      if (v && compareVersions(v, this.firmware) > 0 && (!best || compareVersions(v, best) > 0)) best = v;
    }
    if (!best) return null;
    const tag = `v${best}`;
    return {
      version: best,
      tag,
      beta: best.includes('-'),
      size: 1_300_000,
      url: `https://github.com/${SCALE_FIRMWARE_REPO}/releases/tag/${tag}`,
    };
  }

  /** Looks for newer firmware (a moment's pretend). False if it's busy. */
  checkForUpdate(): boolean {
    if (this.updateState !== 'idle') return false;
    this.updateState = 'checking';
    this.updateError = '';
    setTimeout(() => {
      this.available = this.newest();
      this.checkedAt = Math.floor(Date.now() / 1000);
      this.updateState = 'idle';
    }, 50).unref?.();
    return true;
  }

  /** Downloads and installs the newest firmware it knows of (looking first if it hasn't), then restarts on it. */
  installUpdate(): 'ok' | 'busy' | 'nothing' {
    if (this.updateState !== 'idle') return 'busy';
    if (!this.checkedAt) {
      this.available = this.newest();
      this.checkedAt = Math.floor(Date.now() / 1000);
    }
    const target = this.available;
    if (!target) return 'nothing';
    Object.assign(this, { updateState: 'downloading', updatePercent: 0, updateError: '' });
    this.events.push(`update to ${target.version}`);
    void (async () => {
      if (this.updateFails && this.updateFailsAt === 'start') {
        await sleep(1);
        Object.assign(this, { updateState: 'idle', updatePercent: null, updateError: this.updateFails, updateFails: null });
        return;
      }
      for (let p = 10; p <= 100; p += 10) {
        await sleep(this.opts.updateStepMs);
        this.updatePercent = p;
      }
      this.updateState = 'installing';
      await sleep(this.opts.updateStepMs);
      if (this.updateFails) {
        Object.assign(this, { updateState: 'idle', updatePercent: null, updateError: this.updateFails, updateFails: null });
        return;
      }
      Object.assign(this, { updateState: 'restarting', updatePercent: null });
      await sleep(this.opts.updateStepMs);
      this.firmware = target.version;
      this.available = null;
      this.updateState = 'idle';
      this.restart();
    })();
    return 'ok';
  }

  updateJson() {
    return {
      model: this.model,
      current: this.firmware,
      repo: SCALE_FIRMWARE_REPO,
      betas: this.update.betas,
      check: this.update.check,
      state: this.updateState,
      percent: this.updatePercent,
      error: this.updateError,
      checkedAt: this.checkedAt,
      available: this.available,
    };
  }

  get hostname(): string {
    return scaleHostname(this.id);
  }

  /** The hotspot it has open: until it's on a network (and while it tries one), or while it was asked to open it. */
  get hotspot(): string | null {
    if (this.down) return null;
    if (this.hotspotUntil > Date.now()) return scaleHotspot(this.id);
    return this.wifi.ssid && this.trial.state !== 'testing' ? null : scaleHotspot(this.id);
  }

  get online(): boolean {
    return !this.down && !!this.wifi.ssid;
  }

  async start(): Promise<void> {
    await this.listen();
    this.started();
    this.timer = setInterval(() => void this.tick(), this.opts.logEveryMs);
    this.timer.unref?.();
    // It has looked for newer firmware by the time it's up (and looks daily), as the firmware does.
    if (this.update.check) {
      this.available = this.newest();
      this.checkedAt = Math.floor(Date.now() / 1000);
    }
  }

  private async listen(): Promise<void> {
    this.server = http.createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    this.port = (this.server.address() as AddressInfo).port;
  }

  private async closeServer(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (!server) return;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    if (this.pressTimer) clearTimeout(this.pressTimer);
    this.timer = null;
    await this.closeServer();
  }

  /** Its BOOT button, pressed briefly: confirms an adoption that's waiting. */
  press(): boolean {
    if (!this.waiting || Date.now() > this.waiting.until) return false;
    this.claim(this.waiting.body);
    this.waiting = null;
    this.events.push('adopt: confirmed with the button');
    return true;
  }

  /**
   * Unplugged and plugged back in: it's gone for `offMs`, maybe coming back at another address. An adoption that was
   * waiting for BOOT is forgotten.
   */
  async powerCycle(offMs = this.opts.powerOffMs, opts: { newAddress?: boolean } = {}): Promise<void> {
    this.down = true;
    this.events.push('power off');
    if (opts.newAddress) await this.closeServer();
    await sleep(offMs);
    if (opts.newAddress) await this.listen();
    this.down = false;
    this.started();
    this.waiting = null;
    if (this.online) void this.report('online', undefined, { reason: 'power on' });
  }

  /** Its hotspot's password: its setup code (older firmware's hotspot is open). */
  get hotspotPassword(): string | null {
    return this.setupCode ? this.code : null;
  }

  /** What a proof of its setup code is to be made with now: a new one once it's been tried, or is 2 minutes old. */
  private currentNonce(): string {
    if (!this.nonce || Date.now() - this.nonceAt > 120_000) {
      this.nonce = randomBytes(16).toString('hex');
      this.nonceAt = Date.now();
    }
    return this.nonce;
  }

  /**
   * A request's proof of its setup code (`nonce`, `codeProof`), checked as the firmware does: none, good, or refused
   * (answered already: 409 a stale nonce, 403 a wrong code, 429 while it waits after wrong ones).
   */
  private codeProof(b: Record<string, unknown>, send: (status: number, body: unknown) => void): 'none' | 'good' | 'refused' {
    const proof = typeof b.codeProof === 'string' ? b.codeProof : '';
    if (!this.setupCode || !proof) return 'none';
    const now = Date.now();
    if (this.codeWaitUntil > now) {
      const s = Math.ceil((this.codeWaitUntil - now) / 1000);
      send(429, { ok: false, error: `too many wrong setup codes: try again in ${s} s`, retryIn: s });
      return 'refused';
    }
    if (!this.nonce || now - this.nonceAt > 120_000 || b.nonce !== this.nonce) {
      send(409, { ok: false, error: 'nonce: not the current one (adopt.nonce in /api/info)' });
      return 'refused';
    }
    const want = scaleCodeProof(this.code, this.id, this.nonce, typeof b.token === 'string' ? b.token : '');
    this.nonce = '';
    if (proof.toLowerCase() === want) {
      this.codeMisses = 0;
      return 'good';
    }
    this.codeMisses++;
    const wait = this.codeMisses < 3 ? 0 : Math.min(3600, 2 ** (this.codeMisses - 2));
    if (wait) this.codeWaitUntil = now + wait * 1000;
    this.events.push(`code: a wrong setup code (${this.codeMisses} in a row)`);
    send(403, { ok: false, error: "codeProof: that isn't this scale's setup code", ...(wait ? { retryIn: wait } : {}) });
    return 'refused';
  }

  /** Opens its setup hotspot for 15 minutes, even on Wi-Fi (?RBSCALE-HOTSPOT, or holding BOOT for 3 s). */
  openHotspot(): string {
    this.hotspotUntil = Date.now() + 15 * 60_000;
    this.events.push('hotspot opened');
    return scaleHotspot(this.id);
  }

  /** A factory reset (?RBSCALE-FACTORY-RESET <id>, or holding BOOT for 10 s): every setting and the log go. */
  factoryReset(): void {
    Object.assign(this, {
      name: 'RogueBrew Scale',
      wifi: { ssid: '', pass: '' },
      token: '',
      hub: '',
      adminPass: '',
      link: { url: '', token: '' },
      relay: { enabled: false, url: '', token: '' },
      waiting: null,
      hotspotUntil: 0,
    });
    this.platforms = Array.from({ length: MAX_PLATFORMS }, (_, i) => platformDefaults(i, i === 0));
    for (const r of this.records) r.length = 0;
    this.eventLog.length = 0;
    this.kegs.forget();
    this.events.push('factory reset');
    this.restart();
  }

  /** What it weighs now on a platform: the container and what's in it, as its load cells have it. */
  gross(index: number): number {
    if (this.lifted.has(index)) return 0;
    return Math.round((this.platforms[index]!.container + this.net(index)) * 10) / 10;
  }

  /** What that says is in the container. */
  private net(index: number): number {
    const { container, contents } = this.platforms[index]!;
    return (container + contents + this.drift[index]!) * this.senses[index]! - container;
  }

  /** What its kegs need of it. A keg up is an event of its own, that's not in the log but comes with the kegs. */
  private kegHost(): FakeKegHost {
    const scale = () => this;
    return {
      get platforms() {
        return scale().platforms;
      },
      get records() {
        return scale().records;
      },
      get clockValid() {
        return scale().clockValid;
      },
      get byPours() {
        return scale().leftByPours;
      },
      pouredSince: (index, from) => {
        const g = (...names: string[]) =>
          this.eventLog
            .filter((x) => x.index === index && x.t >= from && names.includes(x.name))
            .reduce((sum, x) => sum + Number(x.data.g) * this.ratioSince(index, x.t), 0);
        return { poured: g('pour', 'top_up'), purged: g('purge'), other: g('gone') };
      },
      ratio: (index, t) => this.ratioSince(index, t),
      setUp: (index, vessel) => {
        const p = this.platforms[index]!;
        const gross = p.container + p.contents;
        Object.assign(p, vessel, { contents: Math.round((gross - vessel.container) * 10) / 10 });
        this.cfg++;
      },
      gross: (index) => this.gross(index),
      isOff: (index) => this.lifted.has(index),
      finishPours: (index) => this.drinks[index]!.finish(Date.now()),
      now: () => this.clock(),
      emit: (event, index, at, data) =>
        void this.report(event, index, data, undefined, this.eventIds ? `${this.id}-${index}-${at}-${event}` : undefined),
    };
  }

  /** What to times what a platform logged at a time (s) by, for how it's been calibrated since. */
  private ratioSince(index: number, t: number): number {
    return this.eventLog.reduce((r, x) => (x.index === index && x.name === 'calibrate' && x.t > t ? r * Number(x.data.ratio ?? 1) : r), 1);
  }

  /** Platforms whose container has been lifted off (it weighs an empty platform, and says so). */
  readonly lifted = new Set<number>();

  /** Lifts the container off a platform (to change it, say), or puts it back. */
  lift(index: number, off = true): void {
    this.drinks[index]!.finish(Date.now());
    if (off) this.lifted.add(index);
    else {
      this.lifted.delete(index);
      this.kegs.seen(index);
    }
    this.noticed(off ? 'removed' : 'placed', index, off ? { before_g: this.platforms[index]!.contents } : { change_g: 0, off_seconds: 30 });
  }

  /**
   * Pours from a platform (a keg), over the 5 s before now unless told when: the contents go down, and it reports a pour.
   * A small one waits to see what follows: until settlePours(), if the test said when.
   */
  pour(index: number, grams: number, when: { start?: number; seconds?: number } = {}): void {
    const p = this.platforms[index]!;
    const before = p.contents;
    p.contents = Math.max(0, p.contents - grams);
    grams = Math.round(grams * this.senses[index]! * 10) / 10;
    const seconds = when.seconds ?? 5;
    const start = when.start ?? Date.now() - seconds * 1000;
    const pour: FakePour = { start, end: start + seconds * 1000, g: grams, before };
    if (!this.hasDrinks || p.kind !== 'keg') return this.noticed('pour', index, this.pourData(index, pour));
    const drinks = this.drinks[index]!;
    drinks.add(pour);
    if (drinks.due !== null && when.start === undefined)
      setTimeout(() => drinks.settle(Date.now()), Math.max(0, drinks.due - Date.now()) + 50).unref?.();
  }

  /**
   * Beer goes without being poured, or not so the scale could tell: a drop too small for one, or while it was off (`t`, s:
   * just before then). It's only in its log. Below 0: it hadn't gone, after all.
   */
  lose(index: number, grams: number, t = Math.floor(Date.now() / 1000)): void {
    this.platforms[index]!.contents -= grams;
    const g = Math.round(grams * this.senses[index]! * 10) / 10;
    this.kegs.gone(index, g);
    this.keep('gone', index, t, { g });
  }

  /** Beer is put in the keg that's on, long after it was kegged up. That's only in its log too. Below 0: it was less. */
  add(index: number, grams: number, t = Math.floor(Date.now() / 1000)): void {
    this.platforms[index]!.contents += grams;
    const g = Math.round(grams * this.senses[index]! * 10) / 10;
    this.kegs.added(index, g);
    this.keep('added', index, t, { g });
  }

  /** Something rested on the keg for a while, and is off again. That's only in its log, and nothing's gone. */
  rest(index: number, grams: number, seconds: number): void {
    this.keep('rested', index, Math.floor(Date.now() / 1000) - seconds, { g: grams, seconds });
  }

  /** Nothing more is poured from a platform for a while: what any small pours waiting were is known. */
  settlePours(index: number): void {
    const drinks = this.drinks[index]!;
    if (drinks.due !== null) drinks.settle(drinks.due + 1);
  }

  private pourData(index: number, p: FakePour): Record<string, unknown> {
    const { density } = this.platforms[index]!;
    return {
      g: p.g,
      ml: Math.round(p.g / density),
      started: Math.floor(p.start / 1000),
      seconds: (p.end - p.start) / 1000,
      before_g: p.before,
      after_g: Math.max(0, p.before - p.g),
    };
  }

  /** What a platform's pours turn out to be: sent, counted for the keg that's on, and a purge only kept in the log. */
  private drinksOn(index: number): FakeDrinks {
    return new FakeDrinks({
      rules: () => this.platforms[index]!,
      pour: (p, said, now) => {
        const { density } = this.platforms[index]!;
        if (said.another) this.drinkCount[index]!++;
        this.kegs.poured(index, p.g, Math.floor(p.start / 1000), said.another);
        const purged = said.purged > 0 ? { purged_g: said.purged, purged_ml: Math.round(said.purged / density) } : {};
        const drink = Math.floor(said.drink / 1000);
        this.noticed(
          'pour',
          index,
          { ...this.pourData(index, p), ...purged, ...(said.topUp ? { top_up: true } : {}), drink },
          Math.floor(now / 1000),
        );
      },
      purge: (p) => {
        this.kegs.purged(index, p.g);
        if (this.clockValid && this.log.enabled) this.keep('purge', index, Math.floor(p.start / 1000), this.pourData(index, p));
      },
    });
  }

  /**
   * An event about a platform: kept in its log (while it's logging and its clock is set), a pour at when it began, and
   * sent with the id it has there, as the firmware does.
   */
  private noticed(event: string, index: number, data: Record<string, unknown>, time?: number): void {
    let eventId: string | undefined;
    if (this.clockValid && this.log.enabled) {
      const name = event === 'pour' && data.top_up === true ? 'top_up' : event;
      const t = this.keep(name, index, typeof data.started === 'number' ? data.started : Math.floor(Date.now() / 1000), data);
      if (this.eventIds) eventId = `${this.id}-${index}-${t}-${name}`;
    }
    void this.report(event, index, data, time, eventId);
  }

  /** Keeps an event in its log. Two of the same never share a second. */
  private keep(name: string, index: number, t: number, data: Record<string, unknown>): number {
    while (this.eventLog.some((e) => e.index === index && e.name === name && e.t === t)) t++;
    this.eventLog.push({ index, t, name, data });
    return t;
  }

  /** Logs what every platform weighs now and reports it (as the firmware does every log interval). */
  async tick(): Promise<void> {
    if (!this.online || !this.clockValid || !this.log.enabled) return;
    const t = this.clock();
    const records: { index: number; t: number; g: number }[] = [];
    this.platforms.forEach((p, index) => {
      if (!p.enabled) return;
      // CO2 goes slowly; a keg stays put between pours.
      if (p.kind !== 'keg') p.contents = Math.max(0, p.contents - 0.05);
      else if (this.opts.wanderG) this.drift[index] = this.opts.wanderG * Math.sin(((Date.now() - this.bornAt) / WANDER_MS) * 2 * Math.PI);
      const g = this.gross(index);
      this.records[index]!.push([t, g]);
      records.push({ index, t, g });
    });
    await this.report('log', undefined, { interval: Math.round(this.opts.logEveryMs / 1000), records }, t);
  }

  private platformJson(index: number) {
    const p = this.platforms[index]!;
    const contents = this.net(index);
    return {
      index,
      id: `${this.id}-${index}`,
      name: p.name,
      kind: p.kind,
      ok: true,
      calibrated: p.factor !== 0,
      stable: true,
      removed: this.lifted.has(index),
      fault: false,
      gross_g: this.gross(index),
      contents_g: contents,
      container_g: p.container,
      capacity_g: p.capacity,
      percent: p.capacity ? Math.round((contents / p.capacity) * 1000) / 10 : null,
      low: p.capacity ? (contents / p.capacity) * 100 < p.low : false,
      empty: false,
      leak: false,
      loss_g_per_h: p.kind === 'keg' ? null : 3,
      ...(p.kind === 'keg' ? { volume_ml: Math.round(contents / p.density), density: p.density } : {}),
      ...(this.hasKegs ? { keg: this.kegs.brief(index) } : {}),
      day: {
        since: Math.floor(Date.now() / 1000) - 3600,
        used_g: 12,
        ...(p.kind === 'keg' && this.hasDrinks ? { pours: this.drinkCount[index] } : {}),
      },
    };
  }

  /** How many reports it has made: each has its number in its id, also when two go at once. */
  private reports = 0;

  /** Pushes something to the hub it reports to. */
  async report(event: string, scale: number | undefined, data: Record<string, unknown>, time?: number, eventId?: string): Promise<number> {
    if (!this.link.url || !this.online) return 0;
    if (this.linkCut) {
      this.sent.push({ event, status: 0 });
      return 0;
    }
    const url = new URL(this.link.url);
    const body = {
      schema: 1,
      event,
      id: `${this.id}-1-${++this.reports}`,
      ...(eventId ? { event_id: eventId } : {}),
      time: this.clockValid ? (time ?? this.clock()) : 0,
      device: {
        id: this.id,
        name: this.name,
        model: this.model,
        fw: this.firmware,
        api: this.api,
        hostname: this.hostname,
        mac: this.mac,
        ip: '127.0.0.1',
        rssi: -58,
        uptime_s: 100,
        hub: this.hub,
        cfg: this.cfg.toString(16).padStart(8, '0'),
        ...(this.hasKegs ? { kegs: this.kegs.rev } : {}),
        update: this.available?.version ?? null,
      },
      ...(scale !== undefined ? { scale } : {}),
      data,
      scales: this.platforms.flatMap((p, i) => (p.enabled ? [this.platformJson(i)] : [])),
    };
    try {
      const res = await request(url.host, url.pathname, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          // As the firmware's hub link sends them.
          'User-Agent': `RogueBrew-Scale/${this.firmware}`,
          'X-RBScale-Event': event,
          'X-RBScale-Id': body.id,
          Authorization: `Bearer ${this.link.token}`,
        },
        body: JSON.stringify(body),
      });
      this.sent.push({ event, status: res.status });
      if (res.status === 410) this.link = { url: '', token: '' };
      return res.status;
    } catch {
      this.sent.push({ event, status: 0 });
      return 0;
    }
  }

  /** Takes a hub's claim (what /api/setup and /api/adopt carry once it's to be saved). */
  private claim(b: Record<string, unknown>): void {
    this.token = String(b.token ?? '');
    this.hub = String(b.hub ?? '');
    if (typeof b.name === 'string' && b.name) this.name = b.name;
    const link = b.link as { url?: string; token?: string } | undefined;
    if (link?.url) this.link = { url: link.url, token: link.token ?? '' };
    const relay = b.relay as { enabled?: boolean; url?: string; token?: string } | undefined;
    // What it isn't sent stays as it was.
    if (relay) this.relay = { ...this.relay, ...relay };
    const settings = b.settings as Record<string, unknown> | undefined;
    if (settings) this.applySettings(settings);
    if (typeof b.time === 'number') this.setClock(b.time);
    this.cfg++;
  }

  /** The time it has, s. */
  private clock(): number {
    return Math.floor(Date.now() / 1000) + this.clockAhead;
  }

  /** A hub's time, taken as the firmware does: not over NTP's. */
  private setClock(epoch: number): boolean {
    if (epoch < 1_700_000_000 || (this.clockValid && this.clockSource === 'ntp')) return false;
    this.clockValid = true;
    this.clockSource = 'browser';
    this.clockAhead = epoch - Math.floor(Date.now() / 1000);
    this.timesSet.push(epoch);
    return true;
  }

  private applySettings(b: Record<string, unknown>): string | null {
    const names = [b, ...(Array.isArray(b.scales) ? (b.scales as Record<string, unknown>[]) : [])].map((x) => x.name);
    // It counts bytes.
    if (names.some((n) => typeof n === 'string' && Buffer.byteLength(n) > 31)) return 'name is too long';
    if (typeof b.name === 'string') this.name = b.name;
    const log = b.log as { enabled?: boolean; interval?: number } | undefined;
    if (log) this.log = { enabled: log.enabled ?? this.log.enabled, interval: log.interval ?? this.log.interval };
    const link = b.link as { url?: string; token?: string } | undefined;
    if (link) this.link = { url: link.url ?? this.link.url, token: link.token ?? this.link.token };
    const update = b.update as { betas?: boolean; check?: boolean } | undefined;
    if (update) this.update = { betas: update.betas ?? this.update.betas, check: update.check ?? this.update.check };
    const relay = b.relay as { enabled?: boolean; url?: string; token?: string } | undefined;
    if (relay)
      this.relay = {
        enabled: relay.enabled ?? this.relay.enabled,
        url: relay.url ?? this.relay.url,
        token: relay.token ?? this.relay.token,
      };
    if (Array.isArray(b.scales)) {
      for (const s of b.scales as Record<string, unknown>[]) {
        const i = typeof s.index === 'number' ? s.index : -1;
        if (i < 0 || i >= MAX_PLATFORMS) return 'scales: items need an index 0-3';
        if (s.kind !== undefined && !['co2', 'keg', 'other'].includes(String(s.kind))) return 'kind should be co2, keg or other';
        const p = this.platforms[i]!;
        const gross = p.container + p.contents;
        for (const k of [
          'enabled',
          'name',
          'kind',
          'dt',
          'sck',
          'container',
          'capacity',
          'density',
          'low',
          'pourMin',
          'purgeMax',
          'purgeGap',
          ...(this.hasDrinks ? (['drinkMax'] as const) : []),
          'leakGph',
        ] as const)
          if (s[k] !== undefined) (p as Record<string, unknown>)[k] = s[k];
        // It weighs what it weighed, whatever it's said to be.
        p.contents = Math.round((gross - p.container) * 10) / 10;
      }
    }
    this.kegs.settingsChanged();
    this.cfg++;
    return null;
  }

  settingsJson() {
    return {
      name: this.name,
      hostname: this.hostname,
      wifi: { ssid: this.wifi.ssid, passSet: !!this.wifi.pass },
      log: { ...this.log, retention: 0 },
      link: { url: this.link.url, tokenSet: !!this.link.token },
      relay: { enabled: this.relay.enabled, url: this.relay.url, tokenSet: !!this.relay.token },
      claim: { claimed: !!this.token, hub: this.hub },
      update: { ...this.update },
      scales: this.platforms.map((p, index) => {
        const { contents: _contents, drinkMax, ...rest } = p;
        return { index, ...rest, ...(this.hasDrinks ? { drinkMax } : {}), calibrated: p.factor !== 0 };
      }),
    };
  }

  infoJson(challenge: string | null) {
    const state = this.trial.state === 'testing' ? 'connecting' : this.wifi.ssid ? 'online' : 'setup';
    return {
      firmware: SCALE_FIRMWARE,
      version: this.firmware,
      api: this.api,
      model: this.model,
      board: this.board,
      chip: this.chip,
      id: this.id,
      mac: this.mac,
      hostname: this.hostname,
      name: this.name,
      hub: this.hub,
      claimed: !!this.token,
      auth: !!this.adminPass,
      state,
      updating: this.updating,
      update: this.available?.version ?? null,
      betas: this.update.betas,
      features: [
        'setup',
        'adopt',
        'button',
        'proof',
        'settings',
        'link',
        'relay',
        'history',
        'events',
        'scan',
        'log',
        'identify',
        'reboot',
        'reset',
        'update',
        'sim',
        'hooks',
        'serial-setup',
        ...(this.eventIds ? ['event-id'] : []),
        ...(this.setupCode ? ['setup-code'] : []),
        ...(this.hasKegs ? ['kegs', 'keg-types'] : []),
        ...(this.hasDrinks ? ['drinks'] : []),
        ...(this.leftByPours ? ['left-by-pours'] : []),
      ],
      ...(this.token && challenge && challenge.length >= 16 && challenge.length <= 64
        ? { proof: scaleProof(this.token, this.id, challenge) }
        : {}),
      wifi: {
        ssid: this.wifi.ssid,
        ...(this.wifi.ssid ? { ip: '127.0.0.1', rssi: -58 } : {}),
        channel: 1,
        hotspot: scaleHotspot(this.id),
        hotspotOn: this.hotspot !== null,
      },
      setup: { trial: this.trial.state, error: this.trial.error, ...(this.trial.ip ? { ip: this.trial.ip } : {}), saved: this.trial.saved },
      adopt: {
        waiting: !!this.waiting,
        expiresIn: this.waiting ? Math.max(0, Math.round((this.waiting.until - Date.now()) / 1000)) : 0,
        hub: this.waiting ? String(this.waiting.body.hub ?? '') : '',
        ...(this.api >= 3 ? { confirm: this.confirmWays() } : {}),
        ...(this.setupCode ? { nonce: this.currentNonce() } : {}),
      },
      link: { url: this.link.url, lastCode: this.sent.at(-1)?.status ?? 0, lastError: '', queued: 0 },
      relay: { enabled: this.relay.enabled, url: this.relay.url, heard: 0, sent: 0, dropped: 0, lastError: '' },
      clock: {
        valid: this.clockValid,
        source: this.clockValid ? this.clockSource : 'none',
        epoch: this.clockValid ? this.clock() : 0,
      },
      scales: this.platforms.flatMap((p, index) =>
        p.enabled ? [{ index, id: `${this.id}-${index}`, name: p.name, kind: p.kind, ok: true, calibrated: p.factor !== 0 }] : [],
      ),
      system: {
        uptime: 100,
        heap: 200_000,
        sketchSize: 1_300_000,
        freeSketch: 270_000,
        sketchMd5: 'fake',
        resetReason: 'power on',
        chip: this.chip
          .replace(/^esp32/, 'ESP32-')
          .toUpperCase()
          .replace(/-$/, ''),
        boot: 1,
      },
    };
  }

  /** How a hub's request to take it over can still go ahead: again with its setup code, or BOOT. */
  private confirmWays(): string[] {
    return this.setupCode ? ['code', 'button'] : ['button'];
  }

  /** Validates a setup body; null if it's fine, else what's wrong. */
  private setupProblem(b: Record<string, unknown>, wifi: boolean): string | null {
    const token = String(b.token ?? '');
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) return 'token: 16-64 letters, digits, - or _';
    if (wifi && (!b.ssid || String(b.ssid).length > 32)) return 'ssid: the network to join (1-32 characters)';
    if (Buffer.byteLength(String(b.hub ?? '')) > 63) return 'hub: up to 63 characters';
    if (Buffer.byteLength(String(b.name ?? '')) > 31) return 'name: up to 31 characters';
    return null;
  }

  /** Tries a network with a claim (POST /api/setup, or the same over USB); calls back when it's joined or failed. */
  startTrial(b: Record<string, unknown>, done?: (trial: FakeScale['trial']) => void): void {
    this.trial = { state: 'testing', error: '', saved: false };
    const ssid = String(b.ssid);
    const pass = String(b.password ?? '');
    setTimeout(() => {
      const want = this.opts.networks[ssid];
      if (want === undefined) this.trial = { state: 'failed', error: 'network not found (it must be 2.4 GHz)', saved: false };
      else if (want !== pass) this.trial = { state: 'failed', error: 'wrong password', saved: false };
      else {
        this.wifi = { ssid, pass };
        this.claim(b);
        this.trial = { state: 'connected', error: '', ip: '127.0.0.1', saved: true };
        this.events.push(`joined ${ssid}`);
        void this.report('online', undefined, { reason: 'provisioned', ip: '127.0.0.1' });
      }
      done?.(this.trial);
    }, 60);
  }

  private authorized(req: IncomingMessage): boolean {
    if (!this.token && !this.adminPass) return true;
    return !!this.token && req.headers.authorization === `Bearer ${this.token}`;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const send = (status: number, body: unknown, type = 'application/json') => {
      if (req.method === 'POST' && status < 300 && this.loseAnswers > 0) {
        this.loseAnswers--;
        req.socket.destroy();
        return;
      }
      if (this.noRoom?.test(`${req.method} ${req.url}`)) {
        status = 503;
        body = { ok: false, error: 'Not enough memory free just now: try again in a moment' };
      }
      res.writeHead(status, { 'Content-Type': type });
      const text = typeof body === 'string' ? body : JSON.stringify(body);
      res.end(this.cutShort?.test(`${req.method} ${req.url}`) ? text.slice(0, text.length / 2) : text);
    };
    if (this.down) {
      req.socket.destroy();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks);
    const url = new URL(req.url ?? '/', 'http://scale');
    const path = url.pathname;
    if (req.method === 'GET') this.reads.push(path);
    if (req.method === 'POST' && this.loseRequests > 0) {
      this.loseRequests--;
      req.socket.destroy();
      return;
    }
    if (this.hangUpOn?.test(req.url ?? '')) {
      req.socket.destroy();
      return;
    }
    let b: Record<string, unknown> = {};
    if (raw.length && (req.headers['content-type'] ?? '').includes('json')) {
      try {
        b = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
      } catch {
        return send(400, { ok: false, error: 'bad JSON' });
      }
    }
    const deny = () => send(401, { ok: false, error: 'This needs the key of the hub that set it up' });
    const get = req.method === 'GET';
    if (get && path === '/api/info') return send(200, this.infoJson(url.searchParams.get('challenge')));
    if (get && path === '/api/setup') {
      return send(200, {
        trial: this.trial.state,
        error: this.trial.error,
        ...(this.trial.ip ? { ip: this.trial.ip } : {}),
        saved: this.trial.saved,
        channel: 1,
      });
    }
    if (get && path === '/api/settings') return send(200, this.settingsJson());
    if (get && path === '/api/status') {
      return send(200, {
        time: {
          epoch: this.clockValid ? this.clock() : 0,
          valid: this.clockValid,
          source: this.clockValid ? this.clockSource : 'none',
        },
        scales: this.platforms.map((p, i) => ({
          i,
          enabled: p.enabled,
          present: true,
          calibrated: p.factor !== 0,
          gross: this.gross(i),
          net: this.net(i),
          pct: p.capacity ? (this.net(i) / p.capacity) * 100 : null,
          stable: true,
          op: null,
          ...(this.lastOp[i] ? { last: this.lastOp[i] } : {}),
        })),
      });
    }
    if (get && path === '/api/history') {
      const i = Number(url.searchParams.get('scale') ?? 0);
      const from = Number(url.searchParams.get('from') ?? 0);
      const to = Number(url.searchParams.get('to') ?? Infinity);
      return send(200, {
        bucket: Math.round(this.opts.logEveryMs / 1000),
        p: (this.records[i] ?? []).filter(([t]) => t >= from && t < to),
      });
    }
    if (get && path === '/api/events') {
      const i = Number(url.searchParams.get('scale') ?? 0);
      const from = Number(url.searchParams.get('from') ?? 0);
      const to = Number(url.searchParams.get('to') ?? Infinity);
      const id = (t: number, name: string) => (this.eventIds ? { event_id: `${this.id}-${i}-${t}-${name}` } : {});
      const logged = this.eventLog
        .filter((e) => e.index === i)
        .map((e) => ({
          t: e.t,
          event: e.name,
          ...id(e.t, e.name),
          ...Object.fromEntries((LOGGED_NUMBERS[e.name] ?? []).flatMap((k) => (typeof e.data[k] === 'number' ? [[k, e.data[k]]] : []))),
        }));
      // As the kegs are now, so changing or deleting one changes these.
      const kegs = (this.hasKegs ? this.kegs.list(i) : []).flatMap((k) => [
        { t: k.kegged, event: 'keg_up', ...id(k.kegged, 'keg_up'), keg: k.id, name: k.name },
        ...(k.ended === null ? [] : [{ t: k.ended, event: 'keg_empty', ...id(k.ended, 'keg_empty'), keg: k.id, name: k.name }]),
      ]);
      // In the order they were logged, which isn't always that of when they were, with the kegs' among them.
      const events: { t: number }[] = logged.filter((e) => e.t >= from && e.t < to);
      for (const k of kegs.filter((e) => e.t >= from && e.t < to).sort((a, b) => a.t - b.t)) {
        const next = events.findIndex((e) => e.t >= k.t);
        events.splice(next < 0 ? events.length : next, 0, k);
      }
      return send(200, { events });
    }
    if (get && this.hasKegs && path === '/api/kegs') {
      return send(200, {
        rev: this.kegs.rev,
        kegs: this.kegs.list(Number(url.searchParams.get('scale') ?? -1)).map((k) => this.kegs.json(k)),
      });
    }
    if (get && this.hasKegs && path === '/api/keg-types') return send(200, this.kegs.typeList());
    if (get && path === '/api/log') return this.authorized(req) ? send(200, this.events.join('\n'), 'text/plain') : deny();
    if (get && path === '/api/update') return this.authorized(req) ? send(200, this.updateJson()) : deny();
    if (req.method !== 'POST') return send(404, { ok: false, error: 'No such API' });

    if (path === '/api/setup') {
      // The key, the admin password, neither set, or a proof of the setup code (a new hub on its hotspot).
      if (!this.authorized(req)) {
        const c = this.codeProof(b, send);
        if (c === 'refused') return;
        if (c === 'none') return deny();
        this.events.push('setup: with the setup code');
      }
      if (this.trial.state === 'testing') return send(409, { ok: false, error: 'already trying a network' });
      const problem = this.setupProblem(b, true);
      if (problem) return send(400, { ok: false, error: problem });
      this.startTrial(b);
      return send(202, { ok: true, trial: 'testing', channel: Number(b.channel ?? 0), id: this.id });
    }
    if (path === '/api/setup/finish') {
      if (!this.authorized(req)) return deny();
      if (!this.trial.saved) return send(409, { ok: false, error: 'not joined a network yet' });
      return send(200, { ok: true });
    }
    if (path === '/api/adopt') {
      const problem = this.setupProblem(b, false);
      if (problem) return send(400, { ok: false, error: problem });
      // The key, the admin password, neither set, or a proof of the setup code: at once, whoever had it before.
      const c = this.authorized(req) ? 'none' : this.codeProof(b, send);
      if (c === 'refused') return;
      if (this.authorized(req) || c === 'good') {
        this.claim(b);
        this.events.push(c === 'good' ? 'adopt: with the setup code' : `adopted by ${this.hub}`);
        return send(200, { ok: true, id: this.id });
      }
      this.waiting = { body: b, until: Date.now() + 120_000 };
      if (this.opts.autoPressMs !== null) {
        if (this.pressTimer) clearTimeout(this.pressTimer);
        this.pressTimer = setTimeout(() => this.press(), this.opts.autoPressMs);
        this.pressTimer.unref?.();
      }
      return send(202, { ok: true, waiting: 'button', ...(this.api >= 3 ? { confirm: this.confirmWays() } : {}), expiresIn: 120 });
    }
    if (!this.authorized(req)) return deny();
    if (path === '/api/release') {
      this.token = '';
      this.hub = '';
      this.link = { url: '', token: '' };
      this.relay = { enabled: false, url: '', token: '' };
      this.events.push('released');
      return send(200, { ok: true });
    }
    if (path === '/api/settings') {
      const problem = this.applySettings(b);
      if (problem) return send(400, { ok: false, error: problem });
      return send(200, { ok: true, settings: this.settingsJson() });
    }
    if (this.hasKegs) {
      const calls: Record<string, () => unknown> = {
        '/api/kegs': () => this.kegs.start(b),
        '/api/kegs/change': () => this.kegs.change(b),
        '/api/kegs/end': () => this.kegs.end(b),
        '/api/kegs/delete': () => this.kegs.delete(b),
        '/api/keg-types': () => this.kegs.saveType(b),
        '/api/keg-types/delete': () => this.kegs.deleteType(b),
      };
      const call = calls[path];
      if (call) {
        const { status, body } = this.kegs.answer(call);
        if (status === 200 && path.startsWith('/api/keg-types')) this.cfg++;
        return send(status, body);
      }
    }
    if (path === '/api/scale') {
      const i = Number(b.i ?? -1);
      const p = this.platforms[i];
      if (!p?.enabled) return send(409, { ok: false, error: "That scale isn't turned on" });
      const op = String(b.op);
      let ratio = 1;
      if (op === 'tare') p.offset += 1;
      else if (op === 'calibrate') {
        if (!(Number(b.mass) > 0)) return send(409, { ok: false, error: "Enter the weight that's on the platform" });
        p.factor = 21.7;
        ratio = 1 / this.senses[i]!;
        this.senses[i] = 1;
        this.kegs.calibrated(i, ratio);
      } else if (op === 'empty') {
        p.container = this.gross(i) - this.net(i);
        p.contents = 0;
      } else if (op === 'full') p.capacity = this.net(i);
      else if (op !== 'cancel') return send(400, { ok: false, error: 'op should be tare, calibrate, empty, full or cancel' });
      this.lastOp[i] = { ok: true, msg: op, ago: 0, id: Date.now() };
      this.kegs.settingsChanged();
      // Kept in its log too, though never sent.
      if ((op === 'tare' || op === 'calibrate') && this.clockValid && this.log.enabled) {
        this.eventLog.push({
          index: i,
          t: Math.floor(Date.now() / 1000),
          name: op,
          data: op === 'calibrate' ? { mass_g: Number(b.mass), ...(ratio === 1 ? {} : { ratio }) } : {},
        });
      }
      this.cfg++;
      this.events.push(`op ${op} ${i}`);
      return send(200, { ok: true });
    }
    if (path === '/api/time') {
      const set = typeof b.epoch === 'number' && this.setClock(b.epoch);
      return send(200, { ok: true, set, source: this.clockValid ? this.clockSource : 'none' });
    }
    if (path === '/api/identify') {
      this.events.push('identify');
      return send(200, { ok: true });
    }
    if (path === '/api/reboot' || path === '/api/reset') {
      if (path === '/api/reset') {
        this.token = '';
        this.hub = '';
        this.link = { url: '', token: '' };
        if (!b.keepWifi) this.wifi = { ssid: '', pass: '' };
      }
      this.events.push(path === '/api/reset' ? 'reset' : 'reboot');
      send(200, { ok: true });
      this.restart();
      return;
    }
    if (path === '/api/update') {
      if (b.action === 'check') {
        return this.checkForUpdate() ? send(202, { ok: true }) : send(409, { ok: false, error: `Busy (${this.updateState})` });
      }
      if (b.action === 'install') {
        const r = this.installUpdate();
        if (r === 'busy') return send(409, { ok: false, error: `Busy (${this.updateState})` });
        if (r === 'nothing') return send(404, { ok: false, error: 'No newer firmware' });
        return send(202, { ok: true });
      }
      return send(400, { ok: false, error: 'action should be check or install' });
    }
    return send(404, { ok: false, error: 'No such API' });
  }

  private readonly lastOp: Record<number, { ok: boolean; msg: string; ago: number; id: number }> = {};

  private restart(): void {
    this.down = true;
    setTimeout(() => {
      this.down = false;
      this.started();
      if (this.online) void this.report('online', undefined, { reason: 'boot' });
    }, this.opts.restartMs).unref?.();
  }

  private started(): void {
    if (this.opts.startHotspotMs) this.hotspotUntil = Math.max(this.hotspotUntil, Date.now() + this.opts.startHotspotMs);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A new setup code, as a board makes at its first start. */
const randomScaleCode = (): string =>
  Array.from({ length: SCALE_CODE_LENGTH }, () => SCALE_CODE_CHARS[randomInt(SCALE_CODE_CHARS.length)]).join('');

/** The numbers the firmware keeps with each kind of event in its log (/api/events). */
const LOGGED_NUMBERS: Record<string, string[]> = {
  pour: ['g', 'seconds', 'drink'],
  top_up: ['g', 'seconds', 'drink'],
  purge: ['g', 'seconds'],
  refill: ['added_g', 'after_g'],
  removed: ['before_g'],
  placed: ['change_g', 'off_seconds'],
  low: ['percent', 'threshold'],
  low_cleared: ['percent'],
  empty: ['percent'],
  leak: ['rate_g_per_h', 'lost_g'],
  leak_cleared: ['rate_g_per_h'],
  calibrate: ['mass_g', 'ratio'],
  gone: ['g'],
  added: ['g'],
  rested: ['g', 'seconds'],
  fault_cleared: ['seconds'],
};

/**
 * A pretend board plugged into the hub (tests, the end-to-end tests and the development server; an ESP32-S3 unless
 * `chip` says otherwise): writing the scale firmware to it makes it a FakeScale, which answers "?RBSCALE" over the
 * pretend USB and takes a set-up line.
 */
export class MockScaleUsb implements ScaleUsb {
  static readonly PORT = '/dev/ttyACM0';
  readonly name = 'mock';
  plugged = true;
  readonly writes: string[] = [];
  /** The ports each "?RBSCALE" went to. */
  readonly asked: string[][] = [];
  scale: FakeScale | null = null;

  constructor(
    private readonly add: (scale: FakeScale) => Promise<void>,
    private readonly opts: {
      networks?: Record<string, string>;
      mac?: string;
      chip?: string;
      logEveryMs?: number;
      /** Other serial ports the hub has (that nothing answers on). */
      otherPorts?: UsbPort[];
    } = {},
  ) {}

  private get mac(): string {
    return (this.opts.mac ?? '02:42:48:00:00:33').toLowerCase();
  }

  get chip(): string {
    return this.opts.chip ?? 'esp32s3';
  }

  async status(): Promise<UsbStatus> {
    return { canSetUp: true, reason: null, esptool: '5.0.0', ports: await this.ports() };
  }

  async ports(): Promise<UsbPort[]> {
    const others = this.opts.otherPorts ?? [];
    return this.plugged
      ? [
          { path: MockScaleUsb.PORT, name: 'Espressif USB JTAG/serial debug unit (pretend)', vid: '303a', pid: '1001', likely: true },
          ...others,
        ]
      : others;
  }

  private check(port: string): void {
    if (!this.plugged || port !== MockScaleUsb.PORT)
      throw new UsbError('no-board', 'Failed to connect to ESP32-S3: No serial data received.');
  }

  async identify(port: string): Promise<UsbBoard> {
    this.check(port);
    const chip = this.chip;
    const description =
      chip === 'esp32s3'
        ? 'ESP32-S3 (QFN56) (revision v0.2)'
        : chip === 'esp32c3'
          ? 'ESP32-C3 (QFN32) (revision v0.4)'
          : chip.toUpperCase();
    return { chip, description, mac: this.mac, flashMb: 4 };
  }

  async write(port: string, regions: FlashRegion[], onProgress: (percent: number) => void, opts: { chip: string }): Promise<void> {
    this.check(port);
    if (opts.chip !== this.chip) throw new UsbError('failed', `Wrong chip: this is an ${this.chip}`);
    const image = regions.find((r) => r.at === SCALE_APP_AT)?.data;
    if (image && (image[12]! | (image[13]! << 8)) !== CHIP_IDS[this.chip])
      throw new UsbError('failed', `That firmware isn't for the ${this.chip}`);
    for (const p of [0, 50, 100]) {
      onProgress(p);
      await sleep(5);
    }
    this.writes.push(regions.map((r) => r.name).join(', '));
    const app = regions.find((r) => r.at === SCALE_APP_AT);
    const marker = app ? scaleImageMarker(app.data) : null;
    // Writing over NVS (0x9000-0xE000) loses its setup code: it makes a new one when it starts.
    const nvsGone = regions.some((r) => r.at <= 0x9000 && r.at + r.data.length >= 0xe000);
    if (!this.scale) {
      this.scale = new FakeScale({
        mac: this.mac,
        networks: this.opts.networks,
        logEveryMs: this.opts.logEveryMs,
        firmware: marker?.version,
        model: marker?.model,
        code: randomScaleCode(),
      });
      await this.add(this.scale);
    } else {
      if (marker) this.scale.firmware = marker.version;
      if (nvsGone) this.scale.code = randomScaleCode();
    }
  }

  /** Plugs a scale that runs its firmware already (another hub's, say) into the pretend port. */
  plug(scale: FakeScale): void {
    this.scale = scale;
    this.plugged = true;
  }

  async ask(ports: string[], query: string): Promise<Map<string, string>> {
    this.asked.push([...ports]);
    const s = this.scale;
    if (!this.plugged || !s || query !== '?RBSCALE' || !ports.includes(MockScaleUsb.PORT)) return new Map();
    const id = {
      id: s.id,
      model: s.model,
      fw: s.firmware,
      api: s.api,
      name: s.name,
      hostname: s.hostname,
      hotspot: scaleHotspot(s.id),
      hub: s.hub,
      claimed: !!s.token,
      state: s.online ? 'online' : 'setup',
      ...(s.online ? { ip: '127.0.0.1' } : {}),
      ...(s.setupCode ? { code: s.code } : {}),
    };
    return new Map([[MockScaleUsb.PORT, JSON.stringify(id)]]);
  }

  async exchange(port: string, line: string, ms: number, onLine: (line: string) => boolean): Promise<boolean> {
    this.check(port);
    const s = this.scale;
    if (!s) return true;
    if (s.setupCode && line.startsWith('?RBSCALE-SET-CODE ')) {
      const code = parseScaleCode(line.slice('?RBSCALE-SET-CODE '.length));
      if (code) s.code = code;
      onLine(`RBSCALE-SET-CODE ${JSON.stringify(code ? { ok: true, code } : { ok: false, error: "that isn't a setup code" })}`);
      return true;
    }
    if (s.api >= 3 && line === '?RBSCALE-HOTSPOT') {
      onLine(`RBSCALE-HOTSPOT ${JSON.stringify({ ok: true, ssid: s.openHotspot(), minutes: 15 })}`);
      return true;
    }
    if (s.api >= 3 && line.startsWith('?RBSCALE-FACTORY-RESET')) {
      if (line.slice('?RBSCALE-FACTORY-RESET'.length).trim() !== s.id) {
        onLine('RBSCALE-FACTORY-RESET {"ok":false,"error":"give its id, as ?RBSCALE has it"}');
        return true;
      }
      onLine('RBSCALE-FACTORY-RESET {"ok":true}');
      s.factoryReset();
      return true;
    }
    if (!line.startsWith('?RBSCALE-SETUP ')) return true;
    let b: Record<string, unknown>;
    try {
      b = JSON.parse(line.slice('?RBSCALE-SETUP '.length)) as Record<string, unknown>;
    } catch {
      onLine('RBSCALE-SETUP {"ok":false,"error":"bad JSON"}');
      return true;
    }
    if (onLine('RBSCALE-SETUP {"ok":true,"trial":"testing"}')) return true;
    const trial = await new Promise<FakeScale['trial']>((resolve) => {
      s.startTrial(b, resolve);
      setTimeout(() => resolve(s.trial), ms).unref?.();
    });
    onLine(
      trial.state === 'connected'
        ? `RBSCALE-SETUP ${JSON.stringify({ trial: 'connected', ip: s.address, saved: true })}`
        : `RBSCALE-SETUP ${JSON.stringify({ trial: 'failed', error: trial.error })}`,
    );
    return true;
  }
}

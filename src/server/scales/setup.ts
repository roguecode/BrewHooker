import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  parseScaleCode,
  SCALE_FIRMWARE,
  scaleHostname,
  type ScaleSetupError,
  type ScaleSetupInput,
  type ScaleSetupProgress,
  type ScaleSetupStep,
  type ScaleUsbId,
  type WifiNetwork,
} from '@rapthooker/shared';
import type { Logger } from '../log.js';
import { UsbError, type FlashRegion, type UsbBoard } from '../screens/usb/types.js';
import type { HotspotLink, WifiController } from '../screens/wifi/types.js';
import { retryInOf, ScaleClient, ScaleRequestError, type ScaleClaim, type ScaleInfo } from './client.js';
import type { ScaleBoardFirmware, ScaleFirmwareImage } from './firmware.js';
import type { ScaleFirmwareSource } from './firmware-source.js';
import { whoisScales, type ScaleUsb } from './usb.js';

/** What a scale is called until it's given a name. */
export const SCALE_NAME = 'RogueBrew Scale';

/** What the set-ups need from the rest of the hub (ScaleService). */
export interface ScaleSetupDeps {
  wifi: WifiController;
  usb: ScaleUsb;
  /** Where the firmware for a board set up over USB comes from (GitHub's releases, as a rule). */
  firmware: ScaleFirmwareSource;
  /**
   * What to hand a scale: its key (the one the hub has for it already, or a new one), where to report, the relay and
   * its settings. Worked out before the hub leaves its network. `fresh`: new keys even for a scale the hub has, when it
   * hasn't proved it's that scale. `kept`: it still has the settings it had (it's some hub's, so it wasn't reset).
   */
  claim: (boardId: string, name: string, has?: { fresh?: boolean; kept?: boolean }) => ScaleClaim;
  /** The key the hub has for a scale it knows, if any. */
  tokenOf: (boardId: string) => string | null;
  /** The setup code the hub has for a scale it knows, if any. */
  codeOf: (boardId: string) => string | null;
  /** The setup code the hub has for the scale with this hotspot, if any. */
  codeForHotspot: (ssid: string) => string | null;
  /** Whether the hub's last look saw this hotspot with a password (null: it didn't see it). */
  hotspotSecure: (ssid: string) => boolean | null;
  /** Looks for a scale on the network by its mDNS name; its address or null. */
  lookup: (hostname: string) => Promise<string | null>;
  /** Saves the scale once it's on the network with the hub's key; returns its id. `code`: its setup code, if known right. */
  save: (scale: { info: ScaleInfo; claim: ScaleClaim; ip: string | null; code: string | null }) => string;
  /** Resolves once the hub has read a saved scale's settings and kegs, or it's taking too long (it's done later then). */
  ready: (id: string) => Promise<void>;
  log: Logger;
  now?: () => number;
  /** Shortens the waits (tests). */
  fast?: boolean;
}

export class ScaleSetupFailure extends Error {
  constructor(
    readonly code: ScaleSetupError,
    readonly detail: string | null = null,
    /** The boards it could be (choose-board). */
    readonly boards: { model: string; name: string }[] | null = null,
    /** A wrong setup code: seconds before the scale looks at another. */
    readonly retryIn: number | null = null,
  ) {
    super(detail ?? code);
  }
}

/** What a scale's refusal of a proof of its setup code means, or null if it's something else. */
function codeFailure(err: unknown): ScaleSetupFailure | null {
  const status = (err as { status?: number | null } | null)?.status;
  if (status === 403 && /code/i.test((err as Error).message)) return new ScaleSetupFailure('wrong-code', null, null, retryInOf(err));
  if (status === 429) return new ScaleSetupFailure('code-wait', null, null, retryInOf(err));
  return null;
}

/** The setup code typed in (or its label's QR code), if it's one. */
const typedCode = (text: string | undefined): string | null => (text ? parseScaleCode(text) : null);

/** What a scale's failed try at a network (its "error") means. */
export function scaleTrialError(error: string): ScaleSetupError {
  if (/password/i.test(error)) return 'wrong-password';
  if (/not found/i.test(error)) return 'network-not-found';
  if (/address|dhcp/i.test(error)) return 'no-address';
  return 'wifi-failed';
}

/** The name a scale was given, or '' if it only has the one every scale starts with (after a factory reset, say). */
const ownName = (name: string | undefined): string => (name && name !== SCALE_NAME ? name : '');

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** How long the hub waits for someone to press BOOT on a scale it's taking over: the scale's 2 minutes, and a little. */
const ADOPT_WAIT_MS = 125_000;

/** Where a scale keeps its setup code: its NVS partition, which flashing leaves alone (outsideNvs). */
export const SCALE_NVS = { from: 0x9000, to: 0xe000 } as const;

/** Flash regions with the scale's NVS cut out of them, so its setup code survives (a release's boot image covers it). */
export function outsideNvs(regions: FlashRegion[]): FlashRegion[] {
  return regions.flatMap((r) => {
    const end = r.at + r.data.length;
    if (end <= SCALE_NVS.from || r.at >= SCALE_NVS.to) return [r];
    const parts: FlashRegion[] = [];
    if (r.at < SCALE_NVS.from) parts.push({ ...r, data: r.data.subarray(0, SCALE_NVS.from - r.at) });
    if (end > SCALE_NVS.to)
      parts.push({ ...r, at: SCALE_NVS.to, data: r.data.subarray(SCALE_NVS.to - r.at), name: `${r.name} (after NVS)` });
    return parts;
  });
}

/**
 * A scale being set up. Emits 'progress' (ScaleSetupProgress) at every step; `run` never throws: a failure ends it with
 * `state: 'failed'` and why.
 */
abstract class ScaleJob extends EventEmitter {
  readonly progress: ScaleSetupProgress;
  protected readonly now: () => number;

  constructor(
    via: ScaleSetupProgress['via'],
    target: string,
    first: ScaleSetupStep,
    protected readonly deps: ScaleSetupDeps,
  ) {
    super();
    this.now = deps.now ?? Date.now;
    const at = this.now();
    this.progress = {
      id: randomBytes(6).toString('hex'),
      via,
      target,
      step: first,
      state: 'running',
      error: null,
      detail: null,
      boardId: null,
      hubBack: true,
      startedAt: at,
      updatedAt: at,
      steps: [{ step: first, at }],
      percent: null,
      boards: null,
      confirm: null,
      skipped: [],
      retryIn: null,
      code: null,
    };
  }

  snapshot(): ScaleSetupProgress {
    return { ...this.progress, steps: this.progress.steps.map((s) => ({ ...s })) };
  }

  protected step(step: ScaleSetupStep): void {
    const at = this.now();
    Object.assign(this.progress, { step, updatedAt: at, percent: null, detail: null });
    this.progress.steps.push({ step, at });
    this.deps.log.info({ step, via: this.progress.via, target: this.progress.target }, 'scale set-up');
    this.emit('progress', this.snapshot());
  }

  /** Says something about the current step (a press of a button it's waiting for, say) without moving on. */
  protected note(detail: string | null): void {
    if (this.progress.detail === detail) return;
    Object.assign(this.progress, { detail, updatedAt: this.now() });
    this.emit('progress', this.snapshot());
  }

  protected wait(ms: number): Promise<void> {
    return sleep(this.deps.fast ? Math.min(ms, 20) : ms);
  }

  /** How long to give something, shortened for tests. */
  protected ms(ms: number): number {
    return this.deps.fast ? Math.min(ms, 3000) : ms;
  }

  protected abstract go(): Promise<void>;

  /** Tidies up whatever happened (the hub back on its network). */
  protected async cleanup(): Promise<void> {}

  /** Saves the scale, and has the hub know how it's set up before it's called done. */
  protected async save(scale: Parameters<ScaleSetupDeps['save']>[0]): Promise<void> {
    const id = this.deps.save(scale);
    await this.deps.ready(id);
    this.progress.boardId = id;
  }

  async run(): Promise<ScaleSetupProgress> {
    try {
      await this.go();
      this.progress.state = 'done';
      this.step('done');
    } catch (err) {
      const e = err instanceof ScaleSetupFailure ? err : new ScaleSetupFailure('failed', (err as Error).message);
      this.deps.log.warn({ error: e.code, detail: e.detail, step: this.progress.step, via: this.progress.via }, 'scale set-up failed');
      Object.assign(this.progress, {
        state: 'failed',
        error: e.code,
        detail: e.detail,
        boards: e.boards,
        retryIn: e.retryIn,
        updatedAt: this.now(),
        percent: null,
      });
    } finally {
      await this.cleanup();
      this.emit('progress', this.snapshot());
    }
    return this.snapshot();
  }

  /** The scale on the hub's network with the hub's key: where it said it was, else by its mDNS name. */
  protected async find(
    id: string,
    hostname: string,
    token: string,
    ip: string | null,
    ms: number,
  ): Promise<{ host: string; info: ScaleInfo }> {
    const until = this.now() + this.ms(ms);
    while (this.now() < until) {
      for (const host of [ip, await this.deps.lookup(hostname).catch(() => null)]) {
        if (!host) continue;
        const info = await new ScaleClient(host, token).prove(id, 4000).catch(() => null);
        if (info) return { host, info };
      }
      await this.wait(2000);
    }
    throw new ScaleSetupFailure('not-found', ip);
  }

  /** The password for the network the scale is to join: typed in, or the hub's own when it's the hub's network. */
  protected async password(ssid: string, typed: string): Promise<string> {
    if (typed) return typed;
    const status = await this.deps.wifi.status().catch(() => null);
    const known = status && ssid === status.ssid ? await this.deps.wifi.password(ssid).catch(() => null) : null;
    if (!known) throw new ScaleSetupFailure('no-password');
    return known;
  }

  /** The 2.4 GHz channel of the network the scale is to join, if the hub can see it (0: the scale finds it). */
  protected async channel(ssid: string): Promise<number> {
    const status = await this.deps.wifi.status().catch(() => null);
    if (status && ssid === status.ssid && status.band === 2.4 && status.channel) return status.channel;
    const nets = await this.deps.wifi.scan().catch((): WifiNetwork[] => []);
    return nets.filter((n) => n.ssid === ssid && n.band === 2.4).sort((a, b) => b.signal - a.signal)[0]?.channel ?? 0;
  }
}

/**
 * Sets a scale up from its hotspot (RogueBrew-Scale-XXXXXX): has it join the hub's network (trying it while the hotspot
 * stays up, so a wrong password is reported, not guessed) with the hub's key, then finds it there and saves it. The hub
 * leaves its own Wi-Fi for this when it has no other connection, so getting back on it is in a `finally`.
 */
export class HotspotScaleSetup extends ScaleJob {
  private link: HotspotLink | null = null;
  /** A join was tried: the hub may have left its network, even if the join then failed. */
  private left = false;

  constructor(
    private readonly input: Extract<ScaleSetupInput, { via: 'wifi' }>,
    deps: ScaleSetupDeps,
  ) {
    super('wifi', input.hotspot, 'hotspot', deps);
  }

  private client(token: string | null = null): ScaleClient {
    return new ScaleClient(this.link!.screen, token, this.link!.address ?? undefined);
  }

  private async join(ms: number, error: ScaleSetupError, password?: string): Promise<void> {
    this.left = true;
    try {
      this.link = await this.deps.wifi.join(this.input.hotspot, this.ms(ms), password);
    } catch (err) {
      throw new ScaleSetupFailure(error, (err as Error).message);
    }
  }

  protected async go(): Promise<void> {
    const { wifi } = this.deps;
    const input = this.input;
    const status = await wifi.status();
    if (!status.canSetUp) throw new ScaleSetupFailure('no-wifi-control', status.reason);
    // Its setup code: typed in, or the hub's from setting it up before. It's the hotspot's password, where it has one
    // (older firmware's hotspot is open).
    const code = typedCode(input.code) ?? this.deps.codeForHotspot(input.hotspot);
    const seen =
      this.deps.hotspotSecure(input.hotspot) ??
      (await wifi.scan({ cached: true }).catch((): WifiNetwork[] => [])).find((n) => n.ssid === input.hotspot)?.secure ??
      null;
    const secure = seen ?? !!code;
    if (secure && !code) throw new ScaleSetupFailure('need-code');
    const password = await this.password(input.ssid, input.password);
    const channel = await this.channel(input.ssid);

    const key = secure ? (code ?? undefined) : undefined;
    await this.join(45_000, 'hotspot-failed', key);
    this.step('identify');
    const info = await this.client()
      .info()
      .catch((err: Error) => {
        throw new ScaleSetupFailure('unreachable', err.message);
      });
    if (info.firmware !== SCALE_FIRMWARE) throw new ScaleSetupFailure('not-a-scale', info.firmware);
    const known = this.deps.tokenOf(info.id);
    // The keys the hub has for this scale only go to one that proves it has them (it could be a fake hotspot). Any
    // other gets new keys, and one that has a hub or a password needs its setup code.
    const proved = known
      ? await this.client(known)
          .look(info.id)
          .then(
            (l) => l.proved,
            () => false,
          )
      : false;
    if (!proved && (info.claimed || info.auth === true) && !code) throw new ScaleSetupFailure('need-code', info.hub || null);

    this.step('wifi');
    const claim = this.deps.claim(info.id, input.name || ownName(info.name), { fresh: !proved, kept: proved || info.claimed });
    let lost: string | null = null;
    await this.client(proved ? known : null)
      .setup({ ...claim, ssid: input.ssid, password, channel }, proved ? undefined : (code ?? undefined))
      .catch((err: Error & { status?: number | null }) => {
        // Only its answer got lost: how the trial goes says whether it took it.
        if (err instanceof ScaleRequestError && err.status === null && err.sent) {
          lost = err.message;
          return;
        }
        throw codeFailure(err) ?? new ScaleSetupFailure(err.status === 401 ? 'need-code' : 'unreachable', err.message);
      });
    let ip: string | null = null;
    let away = false;
    let idle = 0;
    const until = this.now() + this.ms(80_000);
    for (;;) {
      await this.wait(1500);
      const s = await this.client()
        .setupStatus()
        .catch(() => null);
      if (!s) {
        // The hotspot moved to the network's channel: join it again.
        this.link = await wifi.join(input.hotspot, this.ms(20_000), key).catch(() => this.link);
      } else if (s.trial === 'connected' && s.saved) {
        ip = s.ip ?? null;
        break;
      } else if (s.trial === 'failed') {
        throw new ScaleSetupFailure(scaleTrialError(s.error), s.error);
      } else if (lost !== null && s.trial === 'idle' && ++idle >= 3) {
        // It wasn't the answer that got lost: it never had the request.
        throw new ScaleSetupFailure('unreachable', lost);
      }
      if (this.now() > until) {
        // Its hotspot closes soon after it joins: gone for good, it's likely on the network.
        away = !s;
        if (away) break;
        throw new ScaleSetupFailure('wifi-failed', 'The scale took too long to join the network');
      }
    }
    await this.client(claim.token)
      .finish()
      .catch((err: Error) => this.deps.log.warn({ err: err.message }, 'scale set-up: finish not acknowledged'));

    this.step('back');
    await this.leave();
    this.step('find');
    const found = await this.find(info.id, info.hostname || scaleHostname(info.id), claim.token, ip, 90_000).catch((err: Error) => {
      throw away ? new ScaleSetupFailure('wifi-failed', 'The scale took too long to join the network') : err;
    });
    // The code is kept once it's known to be right: it got the hub on the hotspot, or the scale checked it.
    const checked = secure || (!proved && (info.claimed || info.auth === true));
    await this.save({ info: found.info, claim, ip: found.host, code: code && checked ? code : null });
  }

  protected override async cleanup(): Promise<void> {
    await this.leave();
  }

  /** Back on the hub's own network, whatever happened (a join that timed out may still have taken the hub off it). */
  private async leave(): Promise<void> {
    if (!this.link && !this.left) return;
    this.link = null;
    this.left = false;
    try {
      this.progress.hubBack = await this.deps.wifi.restore();
    } catch (err) {
      this.progress.hubBack = false;
      this.deps.log.error({ err: (err as Error).message }, 'scale set-up: could not get back on the network');
    }
  }
}

/**
 * Takes over a scale that's on the hub's network already (set up from its own page, or by another hub): hands it the
 * hub's key. One with no key and no password takes it there and then, and so does any with its setup code (the hub's
 * from setting it up before, if none is given). Otherwise someone at the scale has to press BOOT, which proves they have
 * it in their hands, and the hub waits to see it prove it has the key.
 */
export class LanScaleAdopt extends ScaleJob {
  constructor(
    private readonly input: Extract<ScaleSetupInput, { via: 'lan' }>,
    deps: ScaleSetupDeps,
  ) {
    super('lan', input.address, 'identify', deps);
  }

  protected async go(): Promise<void> {
    const info = await new ScaleClient(this.input.address).info().catch((err: Error) => {
      throw new ScaleSetupFailure('unreachable', err.message);
    });
    if (info.firmware !== SCALE_FIRMWARE) throw new ScaleSetupFailure('not-a-scale', info.firmware);
    const known = this.deps.tokenOf(info.id);
    // The keys the hub has for this scale only go to one that proves it has them: anything can be at an address.
    const proved = known
      ? await new ScaleClient(this.input.address, known).look(info.id).then(
          (l) => l.proved,
          () => false,
        )
      : false;
    const claim = this.deps.claim(info.id, this.input.name || ownName(info.name), { fresh: !proved, kept: proved || info.claimed });
    const typed = typedCode(this.input.code);
    let code = proved ? null : (typed ?? this.deps.codeOf(info.id));
    // A key it has makes the request its own, and so does its setup code: the scale then takes it at once.
    const adopt = (c: string | null) =>
      new ScaleClient(this.input.address, proved ? known : claim.token)
        .adopt(claim, c ?? undefined)
        .catch(async (err: Error & { status?: number | null }) => {
          // Only its answer got lost: it has the key.
          const look = err.status == null ? await new ScaleClient(this.input.address, claim.token).look(info.id).catch(() => null) : null;
          if (look?.proved) return { done: true, confirm: [] };
          throw codeFailure(err) ?? new ScaleSetupFailure(err.status === 401 ? 'claimed' : 'unreachable', err.message);
        });
    const asked = await adopt(code).catch((err: unknown) => {
      // The code the hub kept isn't the scale's any more: someone at it can still say yes.
      if (!code || typed || !(err instanceof ScaleSetupFailure) || (err.code !== 'wrong-code' && err.code !== 'code-wait')) throw err;
      code = null;
      return adopt(null);
    });
    if (!asked.done) {
      this.progress.confirm = asked.confirm;
      this.step('button');
      await this.waitForYes(info, claim.token);
    }
    const found = await new ScaleClient(this.input.address, claim.token).prove(info.id).catch(() => null);
    // The scale only checks the code if it had a hub or a password: it's kept once it's known to be right.
    const checked = asked.done && (info.claimed || info.auth === true);
    await this.save({ info: found ?? info, claim, ip: this.input.address, code: code && checked ? code : null });
  }

  /** Waits for someone to press BOOT on the scale: then it proves it has the hub's key. */
  private async waitForYes(info: ScaleInfo, token: string): Promise<void> {
    const until = this.now() + this.ms(ADOPT_WAIT_MS);
    for (;;) {
      await this.wait(2000);
      const look = await new ScaleClient(this.input.address, token).look(info.id, 4000).catch(() => null);
      if (look?.proved) return;
      if (this.now() > until) throw new ScaleSetupFailure('button-timeout');
    }
  }
}

/** What a scale prints on its USB about a set-up over it (lines "RBSCALE-SETUP {json}"). */
interface SerialSetup {
  ok?: boolean;
  trial?: 'testing' | 'connected' | 'failed';
  error?: string;
  ip?: string;
  saved?: boolean;
}

/**
 * Sets up a board plugged into the hub's USB. One that runs the scale's firmware already (and updates itself) is only
 * given the Wi-Fi and the hub's key over the USB. Otherwise it works out which board it is (what it says it is, if it's
 * a scale already, else by its chip), gets the firmware for it (from the firmware's releases on GitHub, or the copy the
 * hub kept), writes the boot loader, partition table and firmware (its settings and readings log are left alone, so one
 * set up again keeps its calibration) and waits for it to start first. Then it watches it join, finds it on the network
 * and saves it. The hub never leaves its own network.
 */
export class UsbScaleSetup extends ScaleJob {
  constructor(
    private readonly input: Extract<ScaleSetupInput, { via: 'usb' }>,
    deps: ScaleSetupDeps,
  ) {
    super('usb', input.port, 'identify', deps);
  }

  /** The port it's using, while it runs. */
  get port(): string | null {
    return this.progress.state === 'running' ? this.input.port : null;
  }

  private async usb<T>(what: () => Promise<T>): Promise<T> {
    try {
      return await what();
    } catch (err) {
      if (err instanceof UsbError) {
        throw new ScaleSetupFailure(
          err.code === 'busy' ? 'usb-busy' : err.code === 'denied' ? 'no-usb' : 'usb-failed',
          err.code === 'denied' ? 'not-allowed' : err.message,
        );
      }
      throw new ScaleSetupFailure('usb-failed', (err as Error).message);
    }
  }

  protected async go(): Promise<void> {
    const { usb, firmware } = this.deps;
    const input = this.input;
    const status = await usb.status();
    if (!status.canSetUp) throw new ScaleSetupFailure('no-usb', status.reason);
    // A scale already says which board it is and what it runs: asked before esptool, which restarts it.
    const answer = (await whoisScales(usb, [input.port]).catch(() => new Map<string, ScaleUsbId>())).get(input.port) ?? null;
    // One whose firmware updates itself (API level 2 on) only needs the Wi-Fi and the hub's key, which go over the USB
    // without a key of their own: so a scale another hub has can be set up too, and without the firmware's releases.
    const flash = !answer || (answer.api ?? 1) < 2;
    // What's been released lately (or the copy the hub kept, without the internet), before anything touches the board.
    const release = flash ? await firmware.refresh(true) : null;
    if (flash && !release?.boards.length) throw new ScaleSetupFailure('no-firmware', firmware.problem());
    const password = await this.password(input.ssid, input.password);
    const channel = await this.channel(input.ssid);

    let id: string;
    let port = input.port;
    if (flash) {
      ({ id, port } = await this.flash(release!.boards, answer?.model || null, answer?.code ?? null));
    } else {
      id = answer!.id;
      this.progress.skipped = ['download', 'install', 'restart'];
      this.progress.code = answer!.code;
      this.deps.log.info({ port, id, firmware: answer!.firmware, claimed: answer!.claimed }, 'scale on USB runs its firmware already');
    }

    this.step('wifi');
    // No name given: the one it has (a scale set up before keeps it), else the hub's for it, else SCALE_NAME (claim()).
    const claim = this.deps.claim(id, input.name || ownName(answer?.name), { kept: answer?.claimed });
    const seen: SerialSetup = {};
    const line = `?RBSCALE-SETUP ${JSON.stringify({ ...claim, ssid: input.ssid, password, channel })}`;
    const talked = await this.usb(() =>
      usb.exchange(port, line, this.ms(90_000), (text) => {
        const i = text.indexOf('RBSCALE-SETUP ');
        if (i < 0) return false;
        try {
          Object.assign(seen, JSON.parse(text.slice(i + 'RBSCALE-SETUP '.length)) as SerialSetup);
        } catch {
          return false;
        }
        return seen.ok === false || seen.trial === 'failed' || (seen.trial === 'connected' && seen.saved === true);
      }),
    );
    if (!talked) throw new ScaleSetupFailure('usb-failed', "The hub couldn't talk to the scale over USB");
    if (seen.ok === false) throw new ScaleSetupFailure('failed', seen.error ?? null);
    if (seen.trial === 'failed') throw new ScaleSetupFailure(scaleTrialError(seen.error ?? ''), seen.error ?? null);
    if (seen.trial !== 'connected') throw new ScaleSetupFailure('wifi-failed', 'The scale took too long to join the network');

    this.step('find');
    const found = await this.find(id, scaleHostname(id), claim.token, seen.ip ?? null, 90_000);
    await this.save({ info: found.info, claim, ip: found.host, code: this.progress.code });
  }

  /** Puts the firmware on the board, and waits for it to start it: its id, and the port it's on then. */
  private async flash(boards: ScaleBoardFirmware[], said: string | null, code: string | null): Promise<{ id: string; port: string }> {
    const { usb, firmware } = this.deps;
    const input = this.input;
    const board = await this.usb(() => usb.identify(input.port));
    this.deps.log.info({ port: input.port, chip: board.description, mac: board.mac, flashMb: board.flashMb, said }, 'board on USB');
    const target = this.pick(boards, board, said);
    if (board.flashMb !== null && board.flashMb < target.flashMb)
      throw new ScaleSetupFailure('wrong-board', `${board.description}, ${board.flashMb} MB flash (${target.name}: ${target.flashMb} MB)`);
    const id = board.mac.replace(/:/g, '');
    // It may just not have answered: the hub knows the code of one it has.
    code ??= this.deps.codeOf(id);

    this.step('download');
    const fw: ScaleFirmwareImage = await firmware.get(target.model).catch((err: Error) => {
      throw new ScaleSetupFailure('no-firmware', err.message);
    });

    this.step('install');
    this.progress.percent = 0;
    const whole = [
      { at: fw.board.boot.at, data: fw.boot, name: 'boot' },
      { at: fw.board.appAt, data: fw.data, name: `firmware ${fw.board.model} ${fw.board.version}` },
    ];
    // The boot image covers NVS, where a scale keeps its setup code: one that has a code keeps it (its label's right).
    const regions = code ? outsideNvs(whole) : whole;
    await this.usb(() =>
      usb.write(
        input.port,
        regions,
        (percent) => {
          this.progress.percent = percent;
          this.progress.updatedAt = this.now();
          this.emit('progress', this.snapshot());
        },
        { chip: fw.board.chip, after: 'hard_reset' },
      ),
    );

    // Its USB goes away while it restarts and comes back, maybe as another port. A board that was put in its boot loader
    // by holding BOOT stays there until it's reset by hand.
    this.step('restart');
    const back = await this.comesBack(id);
    this.progress.code = back.who.code;
    // It lost the code it had all the same: it's given it back.
    if (code && back.who.code !== code) this.progress.code = (await this.setCode(back.port, code)) ? code : back.who.code;
    return { id, port: back.port };
  }

  /** Has the scale keep this setup code (?RBSCALE-SET-CODE): true once it says it has. */
  private async setCode(port: string, code: string): Promise<boolean> {
    let ok = false;
    await this.usb(() =>
      this.deps.usb.exchange(port, `?RBSCALE-SET-CODE ${code}`, this.ms(10_000), (text) => {
        const i = text.indexOf('RBSCALE-SET-CODE ');
        if (i < 0) return false;
        try {
          ok = (JSON.parse(text.slice(i + 'RBSCALE-SET-CODE '.length)) as { ok?: boolean }).ok === true;
        } catch {}
        return true;
      }),
    ).catch(() => false);
    this.deps.log.info({ port, ok }, ok ? 'scale on USB: put its setup code back' : "scale on USB: couldn't put its setup code back");
    return ok;
  }

  /**
   * The firmware for this board: the one picked (from a choose-board), what it said it is, or the only one for its chip.
   * Several for its chip, and nothing to tell them apart: it's for the owner to choose.
   */
  private pick(boards: ScaleBoardFirmware[], board: UsbBoard, said: string | null): ScaleBoardFirmware {
    const forChip = boards.filter((b) => b.chip === board.chip);
    const names = (list: ScaleBoardFirmware[]) => list.map((b) => `${b.name} (${b.model})`).join(', ');
    if (this.input.model) {
      const picked = forChip.find((b) => b.model === this.input.model);
      if (!picked) throw new ScaleSetupFailure('wrong-board', `${board.description}: not a ${this.input.model}`);
      return picked;
    }
    const known = said ? forChip.find((b) => b.model === said) : undefined;
    if (known) return known;
    if (forChip.length === 1) return forChip[0]!;
    if (!forChip.length) throw new ScaleSetupFailure('wrong-board', `${board.description} (the firmware is for: ${names(boards)})`);
    throw new ScaleSetupFailure(
      'choose-board',
      names(forChip),
      forChip.map((b) => ({ model: b.model, name: b.name })),
    );
  }

  /** The port the board answers on once it has started its new firmware, and what it says it is there. */
  private async comesBack(id: string): Promise<{ port: string; who: ScaleUsbId }> {
    const { usb } = this.deps;
    const start = this.now();
    const until = start + this.ms(150_000);
    await this.wait(3000);
    while (this.now() < until) {
      // Only ports that look like a board's: anything else on a serial port isn't sent "?RBSCALE" every 2 s.
      const ports = (await usb.status().catch(() => null))?.ports ?? [];
      const answered = await whoisScales(
        usb,
        ports.filter((p) => p.likely).map((p) => p.path),
      ).catch(() => new Map<string, ScaleUsbId>());
      for (const [port, who] of answered) if (who.id === id) return { port, who };
      // Still not back: it's likely waiting in its boot loader for a reset.
      if (this.now() - start > this.ms(20_000)) this.note('press-reset');
      await this.wait(2000);
    }
    throw new ScaleSetupFailure('no-restart');
  }
}

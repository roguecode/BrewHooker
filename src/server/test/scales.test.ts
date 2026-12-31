import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildContext,
  MAX_PLATFORMS,
  parseScaleCode,
  scaleDeviceId,
  scaleHostname,
  scaleHotspot,
  type AlertRuleInput,
  type History,
  type Keg,
  type KegType,
  type ScaleBoard,
  type ScaleSetupProgress,
  type UsbPort,
} from '@rapthooker/shared';
import { parseConfig } from '../config.js';
import { ClockGuard } from '../clock.js';
import { KegService } from '../kegs.js';
import { PillService } from '../pills.js';
import { BrewService } from '../brews.js';
import { WebhookService } from '../webhooks.js';
import { AlertService } from '../alerts.js';
import { Maintenance } from '../maintenance.js';
import { buildServer, Settings } from '../server.js';
import { CompositeScanner } from '../ble/composite.js';
import { RAPT_COMPANY_ID } from '../ble/rapt.js';
import { RelayHub } from '../ble/relays.js';
import { UnavailableScanner } from '../ble/scanner.js';
import type { PushService } from '../push.js';
import { MqttService, statePayload } from '../mqtt.js';
import { ChannelService } from '../channels.js';
import { UpdateService } from '../updates.js';
import { SystemService } from '../system.js';
import { TokenService } from '../tokens.js';
import { LogBuffer } from '../logbuffer.js';
import { MockWifi } from '../screens/simulator.js';
import { md5 } from '../screens/firmware.js';
import {
  parseFirmwareJson,
  scaleBootProblems,
  scaleFirmwareProblems,
  scaleImageProblems,
  sha256,
  type ScaleBoardFirmware,
} from '../scales/firmware.js';
import {
  GitHubScaleFirmware,
  NoScaleFirmware,
  pickScaleRelease,
  SCALE_RELEASES_API,
  ScaleFirmwareError,
  type GitHubRelease,
  type ScaleFirmwareSource,
} from '../scales/firmware-source.js';
import { ScaleClient, scaleCodeProof } from '../scales/client.js';
import { platformFromSettings, ScaleService } from '../scales/service.js';
import {
  FakeScale,
  fakeScaleBoot,
  fakeScaleImage,
  fakeScaleManifest,
  MockScaleFirmware,
  MockScaleUsb,
  PRETEND_BOARDS,
} from '../scales/simulator.js';
import { CAPTURED, silent, tempStore, testIspindel, testScreens } from './helpers.js';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const owner = { 'tailscale-user-login': 'me@example.com' };
const NETWORKS = { Brewery: 'hops-and-barley' };

async function hub(
  opts: {
    fakes?: FakeScale[];
    clockTrusted?: () => boolean;
    firmware?: ScaleFirmwareSource;
    chip?: string;
    otherPorts?: UsbPort[];
    now?: () => number;
    /** How long a look on the network takes, ms. */
    browseMs?: number;
    /** How long looking a name up takes, ms. */
    lookupMs?: number;
    wifi?: MockWifi;
  } = {},
) {
  const t = tempStore();
  const config = parseConfig({ dataDir: t.dir, webDir: `${t.dir}/no-web` }, t.dir, t.dir);
  const clock = new ClockGuard({ syncFile: null, maxWaitMs: 0 });
  const pills = new PillService(t.store, clock, silent);
  const brews = new BrewService(t.store, pills, silent);
  pills.brewOf = (id) => brews.activeFor(id);
  const webhooks = new WebhookService(
    t.store,
    { pills, brews, clockTrusted: () => true, version: 't', fetch: (async () => new Response('ok')) as typeof fetch },
    silent,
  );
  const push = {
    publicKey: 'k',
    send: async () => undefined,
    subscribe: () => undefined,
    unsubscribe: () => undefined,
  } as unknown as PushService;
  const settings = new Settings(t.store);
  const alerts = new AlertService(t.store, { pills, brews, units: () => settings.units() }, push, silent);
  const tokens = new TokenService(t.store);
  const fakes: FakeScale[] = [...(opts.fakes ?? [])];
  for (const f of fakes) await f.start();
  const wifi = opts.wifi ?? new MockWifi(() => fakes);
  const usb = new MockScaleUsb(
    async (fake) => {
      await fake.start();
      fakes.push(fake);
    },
    { networks: NETWORKS, logEveryMs: 3_600_000, chip: opts.chip, otherPorts: opts.otherPorts },
  );
  let port = 0;
  // Another one can be made on the same data: the hub started again.
  const service = () =>
    new ScaleService({
      store: t.store,
      pills,
      tokens,
      settings,
      wifi,
      usb,
      firmware: opts.firmware ?? new MockScaleFirmware('1.0.0'),
      addresses: async () => [{ kind: 'lan', url: `http://127.0.0.1:${port}` }],
      lookup: async (hostname) => {
        if (opts.lookupMs) await new Promise((r) => setTimeout(r, opts.lookupMs));
        return fakes.find((f) => f.hostname === hostname && f.online)?.address ?? null;
      },
      browse: async () => {
        if (opts.browseMs) await new Promise((r) => setTimeout(r, opts.browseMs));
        return fakes
          .filter((f) => f.online)
          .map((f) => ({
            id: f.id,
            model: f.model,
            firmware: f.firmware,
            api: f.api,
            ip: f.address,
            hostname: f.hostname,
            claimed: !!f.token,
            hub: f.hub,
          }));
      },
      log: silent,
      fast: true,
      clockTrusted: opts.clockTrusted,
      now: opts.now,
      rawRetentionDays: config.rawRetentionDays,
    });
  const scales = service();
  scales.load();
  const app = await buildServer({
    config,
    store: t.store,
    pills,
    brews,
    webhooks,
    alerts,
    push,
    maintenance: new Maintenance(t.store, silent, { backupDir: '', backupTime: '03:00', keep: 1, rawRetentionDays: 0 }),
    scanner: new CompositeScanner(new UnavailableScanner('test'), new RelayHub(silent)),
    clock,
    settings,
    mqtt: new MqttService({ pills, brews, settings, version: 't' }, silent),
    channels: new ChannelService(t.store, silent),
    updates: new UpdateService('t', settings, silent),
    system: new SystemService(config, t.store, silent),
    tokens,
    screens: testScreens(t.store, settings),
    ispindel: testIspindel(t.store, tokens, pills),
    scales,
    logs: new LogBuffer(),
    version: 't',
    startedAt: Date.now(),
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  port = (app.server.address() as AddressInfo).port;
  cleanups.push(async () => {
    scales.stop();
    for (const f of fakes) await f.stop();
    await app.close();
    t.cleanup();
  });
  return { app, pills, scales, alerts, tokens, store: t.store, wifi, usb, fakes, service };
}

/** Waits for the set-up running to end, and returns how. */
async function finished(scales: ScaleService): Promise<ScaleSetupProgress> {
  for (let i = 0; i < 500; i++) {
    const p = scales.setupProgress();
    if (p && p.state !== 'running') return p;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('the set-up never ended');
}

const until = async (what: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
};

/** A pretend GitHub with the scale firmware's releases: it answers for the list of releases and their files. */
function fakeGitHub(releases: { tag: string; prerelease?: boolean; draft?: boolean; files: Record<string, Buffer | string> }[]) {
  const calls: string[] = [];
  let offline = false;
  const fetchFn = (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    if (offline) throw new TypeError('fetch failed');
    if (url === SCALE_RELEASES_API) {
      return Response.json(
        releases.map((r) => ({
          tag_name: r.tag,
          draft: r.draft ?? false,
          prerelease: r.prerelease ?? false,
          html_url: `https://github.test/releases/tag/${r.tag}`,
          assets: Object.keys(r.files).map((name) => ({ name, browser_download_url: `https://github.test/download/${r.tag}/${name}` })),
        })),
      );
    }
    const m = /^https:\/\/github\.test\/download\/([^/]+)\/(.+)$/.exec(url);
    const file = m ? releases.find((r) => r.tag === m[1])?.files[m[2]!] : undefined;
    if (file === undefined) return new Response('Not Found', { status: 404 });
    return new Response(typeof file === 'string' ? file : new Uint8Array(file));
  }) as typeof fetch;
  return { fetch: fetchFn, calls, setOffline: (v: boolean) => (offline = v) };
}

/** A release's files as the firmware's release workflow makes them: firmware.json, and each board's three files. */
function releaseFiles(
  version: string,
  boards = PRETEND_BOARDS,
  change: (m: ScaleBoardFirmware) => ScaleBoardFirmware = (m) => m,
): Record<string, Buffer | string> {
  const files: Record<string, Buffer | string> = {};
  const manifests = boards.map((b) => {
    const data = fakeScaleImage(version, b.model);
    const boot = fakeScaleBoot();
    const m = change(fakeScaleManifest(b, version, data, boot));
    files[`${b.model}.bin`] = data;
    files[`${b.model}.boot.bin`] = boot;
    files[`${b.model}.json`] = JSON.stringify(m);
    return m;
  });
  files['firmware.json'] = JSON.stringify({ version, api: 2, boards: manifests });
  return files;
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'rh-scale-fw-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const usbSetup = { via: 'usb' as const, port: MockScaleUsb.PORT, ssid: 'Brewery', password: '', name: '' };

describe('RogueBrew Scales', () => {
  it('checks firmware the way the scale does, for the chip its board has', async () => {
    expect(scaleImageProblems(fakeScaleImage('1.0.0'), 9)).toEqual([]);
    expect(scaleBootProblems(fakeScaleBoot())).toEqual([]);
    const other = fakeScaleImage('1.0.0');
    other[12] = 0;
    expect(scaleImageProblems(other, 9)).toEqual(['not for the ESP32-S3']);
    // The RogueBrew Scale board's is for its ESP32-C3, and only that.
    const c3 = fakeScaleImage('1.0.0', 'rbscale-a');
    expect(scaleImageProblems(c3, 5)).toEqual([]);
    expect(scaleImageProblems(c3, 9)).toEqual(['not for the ESP32-S3']);
    // Pretend firmware (mock mode) passes everything real firmware has to.
    const pretend = new MockScaleFirmware('2.0.0');
    expect(pretend.latest().boards.map((b) => [b.model, b.chip, b.chipId])).toEqual([
      ['esp32s3-supermini', 'esp32s3', 9],
      ['rbscale-a', 'esp32c3', 5],
    ]);
    for (const b of pretend.latest().boards) {
      const fw = await pretend.get(b.model);
      expect(scaleFirmwareProblems(fw.board, fw.data, fw.boot)).toEqual([]);
    }
    // An image that isn't the one its manifest says, though it's fine otherwise.
    const m = fakeScaleManifest(PRETEND_BOARDS[1]!, '2.0.0');
    const s3 = fakeScaleImage('2.0.0', 'esp32s3-supermini');
    expect(scaleFirmwareProblems({ ...m, size: s3.length, md5: md5(s3), sha256: sha256(s3) }, s3, fakeScaleBoot())).toEqual([
      'rbscale-a.bin: not for the ESP32-C3',
    ]);
    // Manifests for another flash layout, or with a chip id that isn't their chip's, aren't used.
    expect(
      parseFirmwareJson({ version: '2.0.0', api: 2, boards: [m, { ...m, model: 'x', appAt: 0x20000 }, { ...m, model: 'y', chipId: 9 }] })
        ?.boards,
    ).toEqual([m]);
  });

  it('takes over one on the network that nobody has, adds its platforms and records what it logs', async () => {
    const fake = new FakeScale({ onNetwork: 'Brewery', networks: NETWORKS, platforms: 2, logEveryMs: 3_600_000 });
    const { app, pills, scales, tokens } = await hub({ fakes: [fake] });

    const started = await app.inject({
      method: 'POST',
      url: '/api/scales/setup',
      headers: owner,
      payload: { via: 'lan', address: fake.address, name: 'Keezer' },
    });
    expect(started.statusCode).toBe(200);
    const done = await finished(scales);
    expect(done).toMatchObject({ state: 'done', boardId: fake.id, via: 'lan' });
    expect(done.steps.map((s) => s.step)).toEqual(['identify', 'done']);

    // It has the hub's key, where to report and relay to, and a relay token of its own.
    expect(fake.token).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
    expect(fake.link.url).toMatch(/\/api\/scales\/report$/);
    expect(fake.relay).toMatchObject({ enabled: false, url: expect.stringMatching(/\/api\/relay$/) as string });
    expect(tokens.list()).toEqual([expect.objectContaining({ name: 'RogueBrew Scale Keezer', scope: 'relay' })]);

    const co2 = scaleDeviceId(fake.id, 0);
    const keg = scaleDeviceId(fake.id, 1);
    await until(() => pills.get(co2)?.scale?.emptyG === 6800 && pills.get(keg)?.scale?.emptyG === 4200);
    expect(pills.get(co2)).toMatchObject({ kind: 'scale', name: 'CO2', scale: { container: 'co2', emptyG: 6800, capacityG: 6350 } });
    expect(pills.get(keg)).toMatchObject({ kind: 'scale', name: 'Keg', scale: { container: 'keg', emptyG: 4200, density: 1.01 } });

    await fake.tick();
    await until(() => pills.get(keg)?.live.latest !== null);
    expect(fake.sent.at(-1)).toEqual({ event: 'log', status: 200 });
    const latest = pills.get(keg)!.live.latest!;
    expect(latest).toMatchObject({ weight: 19_200, contents: 15_000, temperature: null, gravity: null });
    expect(latest.fill).toBeCloseTo(78.2, 1);
    expect(latest.volume).toBeCloseTo(14.851, 3);
    expect(pills.get(keg)!.scaleLive).toMatchObject({ ok: true, removed: false });
    expect(scales.get(fake.id)).toMatchObject({
      state: 'online',
      firmware: '1.0.0',
      platforms: [{ enabled: true, pillId: co2 }, { enabled: true, pillId: keg }, { enabled: false }, { enabled: false }],
    });
    expect(scales.get(fake.id)!.platforms).toHaveLength(MAX_PLATFORMS);
  });

  it('waits for the button of one another hub has, and takes it over once it is pressed', async () => {
    const fake = new FakeScale({ onNetwork: 'Brewery', networks: NETWORKS, logEveryMs: 3_600_000, autoPressMs: null });
    fake.token = 'another-hubs-key-0123456789';
    fake.hub = 'Shed';
    const { scales } = await hub({ fakes: [fake] });
    await scales.startSetup({ via: 'lan', address: fake.address, name: '' });
    await until(() => scales.setupProgress()?.step === 'button');
    expect(scales.setupProgress()!.confirm).toEqual(['code', 'button']);
    expect(fake.waiting).not.toBeNull();
    expect(fake.press()).toBe(true);
    const done = await finished(scales);
    expect(done).toMatchObject({ state: 'done', boardId: fake.id });
    expect(done.steps.map((s) => s.step)).toEqual(['identify', 'button', 'done']);
    expect(fake.token).not.toBe('another-hubs-key-0123456789');
  });

  it("takes over another hub's scale at once with its setup code, and later without being given it", async () => {
    const fake = new FakeScale({ onNetwork: 'Brewery', networks: NETWORKS, logEveryMs: 3_600_000, autoPressMs: null, code: 'K7MPX2QRTA' });
    fake.token = 'another-hubs-key-0123456789';
    fake.hub = 'Shed';
    const { scales } = await hub({ fakes: [fake] });
    // As typed: any case, with spaces or dashes.
    await scales.startSetup({ via: 'lan', address: fake.address, name: '', code: 'k7mp-x2qr ta' });
    const done = await finished(scales);
    expect(done).toMatchObject({ state: 'done', boardId: fake.id });
    expect(done.steps.map((s) => s.step)).toEqual(['identify', 'done']);
    expect(fake.events).toContain('adopt: with the setup code');
    expect(fake.token).not.toBe('another-hubs-key-0123456789');
    scales.forget(done.id);

    // Another hub takes it, and this one takes it back with the code it kept.
    fake.token = 'another-hubs-key-0123456789';
    await scales.startSetup({ via: 'lan', address: fake.address, name: '' });
    expect(await finished(scales)).toMatchObject({ state: 'done', boardId: fake.id });
    expect(fake.events.filter((e) => e === 'adopt: with the setup code')).toHaveLength(2);
  });

  it('says a wrong setup code is wrong, and how long the scale waits after a few', async () => {
    const fake = new FakeScale({ onNetwork: 'Brewery', networks: NETWORKS, logEveryMs: 3_600_000, autoPressMs: null });
    fake.token = 'another-hubs-key-0123456789';
    const { scales } = await hub({ fakes: [fake] });
    const tryCode = async () => {
      await scales.startSetup({ via: 'lan', address: fake.address, name: '', code: 'AAAAAAAAAA' });
      const p = await finished(scales);
      scales.forget(p.id);
      return { error: p.error, retryIn: p.retryIn };
    };
    expect(await tryCode()).toEqual({ error: 'wrong-code', retryIn: null });
    expect(await tryCode()).toEqual({ error: 'wrong-code', retryIn: null });
    expect(await tryCode()).toEqual({ error: 'wrong-code', retryIn: 2 });
    expect(await tryCode()).toEqual({ error: 'code-wait', retryIn: 2 });
    expect(fake.token).toBe('another-hubs-key-0123456789');
    expect(scales.list()).toEqual([]);
  });

  it("works out a setup code's proof as the firmware does", () => {
    // Worked out separately, with Python's hashlib and hmac, from the firmware's docs/api.md.
    expect(scaleCodeProof('k7mpx2qrta', '3c84279a1b2c', '00112233445566778899aabbccddeeff', 'the-hubs-new-key-0123')).toBe(
      'ccf7a62ebb669a1fbad9812b53dde96dfb270d3022c690e2b68b0d42b5514740',
    );
    expect(parseScaleCode('WIFI:T:WPA;S:RogueBrew-Scale-9A1B2C;P:K7MPX2QRTA;;')).toBe('K7MPX2QRTA');
    expect(parseScaleCode('k7mp x2qr-ta')).toBe('K7MPX2QRTA');
    // Too short, or with a look-alike (0, O, 1, I, L) it never has.
    expect(parseScaleCode('K7MPX2QRT')).toBeNull();
    expect(parseScaleCode('K7MPX2QRT0')).toBeNull();
  });

  it('only asks for BOOT on firmware that can only be told yes that way', async () => {
    const fake = new FakeScale({ onNetwork: 'Brewery', networks: NETWORKS, logEveryMs: 3_600_000, autoPressMs: 50, api: 2 });
    fake.token = 'another-hubs-key-0123456789';
    const { scales } = await hub({ fakes: [fake] });
    await scales.startSetup({ via: 'lan', address: fake.address, name: '' });
    await until(() => scales.setupProgress()?.step === 'button');
    expect(scales.setupProgress()!.confirm).toEqual(['button']);
    expect(await finished(scales)).toMatchObject({ state: 'done', boardId: fake.id });
  });

  it("gives up on the button after a while, and leaves the other hub's scale alone", async () => {
    const fake = new FakeScale({ onNetwork: 'Brewery', networks: NETWORKS, logEveryMs: 3_600_000, autoPressMs: null });
    fake.token = 'another-hubs-key-0123456789';
    const { scales } = await hub({ fakes: [fake] });
    await scales.startSetup({ via: 'lan', address: fake.address, name: '' });
    expect(await finished(scales)).toMatchObject({ state: 'failed', error: 'button-timeout' });
    expect(fake.token).toBe('another-hubs-key-0123456789');
    expect(scales.list()).toEqual([]);
  });

  it('sets one up from its hotspot with the Wi-Fi the hub is on', async () => {
    const fake = new FakeScale({ networks: NETWORKS, logEveryMs: 3_600_000 });
    const { scales, wifi, pills } = await hub({ fakes: [fake] });
    expect(fake.hotspot).toBe(scaleHotspot(fake.id));
    await scales.startSetup({ via: 'wifi', hotspot: fake.hotspot!, ssid: 'Brewery', password: '', name: 'Garage', code: fake.code });
    const done = await finished(scales);
    expect(done).toMatchObject({ state: 'done', boardId: fake.id, hubBack: true });
    expect(done.steps.map((s) => s.step)).toEqual(['hotspot', 'identify', 'wifi', 'back', 'find', 'done']);
    expect(wifi.current).toBe('Brewery');
    expect(fake.wifi).toEqual({ ssid: 'Brewery', pass: 'hops-and-barley' });
    // One platform: the device takes the name it was given.
    expect(pills.get(scaleDeviceId(fake.id, 0))).toMatchObject({ name: 'Garage', kind: 'scale' });
  });

  it('says a wrong password is wrong, and keeps nothing', async () => {
    const fake = new FakeScale({ networks: NETWORKS, logEveryMs: 3_600_000 });
    const { scales, tokens } = await hub({ fakes: [fake] });
    await scales.startSetup({ via: 'wifi', hotspot: fake.hotspot!, ssid: 'Brewery', password: 'not-it-at-all', name: '', code: fake.code });
    expect(await finished(scales)).toMatchObject({ state: 'failed', error: 'wrong-password', hubBack: true });
    expect(scales.list()).toEqual([]);
    // The relay token made for it went again.
    expect(tokens.list()).toEqual([]);
  });

  it("needs a scale's setup code for its hotspot, takes another hub's over with it, and keeps it for next time", async () => {
    const fake = new FakeScale({ networks: NETWORKS, logEveryMs: 3_600_000, code: 'K7MPX2QRTA' });
    fake.token = 'another-hubs-key-0123456789';
    fake.hub = 'Shed';
    let later = 0;
    const { scales, wifi } = await hub({ fakes: [fake], now: () => Date.now() + later });
    await scales.scan(true);
    expect(scales.hotspots()).toMatchObject([{ ssid: fake.hotspot, secure: true, codeKnown: false }]);
    // Its hotspot's password is the code.
    await scales.startSetup({ via: 'wifi', hotspot: fake.hotspot!, ssid: 'Brewery', password: '', name: '' });
    expect(await finished(scales)).toMatchObject({ state: 'failed', error: 'need-code' });
    expect(wifi.joins).toEqual([]);
    scales.forget(scales.setupProgress()!.id);

    await scales.startSetup({ via: 'wifi', hotspot: fake.hotspot!, ssid: 'Brewery', password: '', name: '', code: 'K7MPX2QRTA' });
    expect(await finished(scales)).toMatchObject({ state: 'done', boardId: fake.id });
    expect(fake.events).toContain('setup: with the setup code');
    expect(fake.token).not.toBe('another-hubs-key-0123456789');
    scales.forget(scales.setupProgress()!.id);

    // Off its Wi-Fi a while later (a new router, say): the hub sets it up from its hotspot with the code it kept.
    fake.wifi = { ssid: '', pass: '' };
    later = 16 * 60_000;
    await scales.scan(true);
    expect(scales.hotspots()).toMatchObject([{ ssid: fake.hotspot, codeKnown: true }]);
    await scales.startSetup({ via: 'wifi', hotspot: fake.hotspot!, ssid: 'Brewery', password: '', name: '' });
    expect(await finished(scales)).toMatchObject({ state: 'done', boardId: fake.id });
  });

  it("sets one up over the hub's USB: firmware, then the Wi-Fi over the USB", async () => {
    const { scales, usb, fakes } = await hub();
    await scales.startSetup({ via: 'usb', port: MockScaleUsb.PORT, ssid: 'Brewery', password: '', name: 'Cellar' });
    const done = await finished(scales);
    expect(done).toMatchObject({ state: 'done', via: 'usb' });
    expect(done.steps.map((s) => s.step)).toEqual(['identify', 'download', 'install', 'restart', 'wifi', 'find', 'done']);
    expect(usb.writes).toEqual(['boot, firmware esp32s3-supermini 1.0.0']);
    expect(fakes).toHaveLength(1);
    expect(fakes[0]!.token).toBeTruthy();
    // The setup code it made when it first started, for its label.
    expect(done.code).toBe(fakes[0]!.code);
    expect(scales.get(fakes[0]!.id)).toMatchObject({ name: 'Cellar', model: 'esp32s3-supermini', firmware: '1.0.0' });
  });

  it('keeps the name of a scale set up over USB again without one, and only asks ports that look like a board', async () => {
    const serial: UsbPort = { path: '/dev/ttyAMA0', name: 'Serial port (a modem, say)', vid: null, pid: null, likely: false };
    const { scales, usb, fakes } = await hub({ otherPorts: [serial] });
    const input = { via: 'usb' as const, port: MockScaleUsb.PORT, ssid: 'Brewery', password: '', name: 'Cellar' };
    await scales.startSetup(input);
    expect(await finished(scales)).toMatchObject({ state: 'done' });
    scales.forget(scales.setupProgress()!.id);
    await scales.startSetup({ ...input, name: '' });
    expect(await finished(scales)).toMatchObject({ state: 'done' });
    // The second time it ran the firmware already: it wasn't flashed again.
    expect(usb.writes).toHaveLength(1);
    expect(scales.get(fakes[0]!.id)).toMatchObject({ name: 'Cellar' });
    expect(fakes[0]!.name).toBe('Cellar');
    // Waiting for it to come back on its new firmware, it never asked the port that isn't a board's.
    expect(usb.asked.length).toBeGreaterThan(0);
    expect(usb.asked.flat()).not.toContain(serial.path);
  });

  it("sets up another hub's scale over USB without flashing it, with no firmware to be had", async () => {
    const fake = new FakeScale({ mac: '02:42:48:00:00:21', onNetwork: 'Brewery', networks: NETWORKS, logEveryMs: 3_600_000 });
    fake.token = 'another-hubs-key-0123456789';
    fake.hub = 'Shed';
    fake.name = 'Keezer';
    const { scales, usb } = await hub({ fakes: [fake], firmware: new NoScaleFirmware() });
    usb.plug(fake);
    expect((await scales.usbStatus()).scales[MockScaleUsb.PORT]).toMatchObject({ id: fake.id, claimed: true, hub: 'Shed', api: 3 });
    await scales.startSetup(usbSetup);
    const done = await finished(scales);
    expect(done).toMatchObject({ state: 'done', boardId: fake.id, skipped: ['download', 'install', 'restart'] });
    expect(done.steps.map((s) => s.step)).toEqual(['identify', 'wifi', 'find', 'done']);
    expect(usb.writes).toEqual([]);
    expect(fake.token).not.toBe('another-hubs-key-0123456789');
    expect(scales.get(fake.id)).toMatchObject({ name: 'Keezer' });
  });

  it('opens the setup hotspot of a scale on the USB, and resets it only with its own id', async () => {
    const fake = new FakeScale({ mac: '02:42:48:00:00:22', onNetwork: 'Brewery', networks: NETWORKS, logEveryMs: 3_600_000 });
    fake.token = 'another-hubs-key-0123456789';
    const { app, scales, usb } = await hub({ fakes: [fake] });
    usb.plug(fake);
    expect(fake.hotspot).toBeNull();
    const opened = await app.inject({
      method: 'POST',
      url: '/api/scales/usb/command',
      headers: owner,
      payload: { command: 'hotspot', port: MockScaleUsb.PORT },
    });
    expect(opened.json()).toEqual({ ok: true, ssid: scaleHotspot(fake.id), minutes: 15 });
    expect(fake.hotspot).toBe(scaleHotspot(fake.id));
    // Only the owner.
    const viewer = await app.inject({
      method: 'POST',
      url: '/api/scales/usb/command',
      payload: { command: 'hotspot', port: MockScaleUsb.PORT },
    });
    expect(viewer.statusCode).toBe(403);

    await expect(scales.usbCommand({ command: 'factory-reset', port: MockScaleUsb.PORT, id: '0242480000ff' })).rejects.toMatchObject({
      statusCode: 409,
    });
    expect(fake.token).toBe('another-hubs-key-0123456789');
    expect(await scales.usbCommand({ command: 'factory-reset', port: MockScaleUsb.PORT, id: fake.id })).toEqual({ ok: true });
    expect(fake).toMatchObject({ token: '', hub: '', wifi: { ssid: '', pass: '' } });
    expect(fake.events).toContain('factory reset');

    // Firmware from before API level 3 can't be asked.
    fake.api = 2;
    await expect(scales.usbCommand({ command: 'hotspot', port: MockScaleUsb.PORT })).rejects.toMatchObject({ statusCode: 409 });
  });

  it('offers only new scales in setup mode, not the hotspot a scale it has or one on the network opens as it starts', async () => {
    const opts = { networks: NETWORKS, logEveryMs: 3_600_000, startHotspotMs: 120_000 };
    const mine = new FakeScale({ ...opts, mac: '02:42:48:00:00:31', onNetwork: 'Brewery' });
    const nobodys = new FakeScale({ ...opts, mac: '02:42:48:00:00:32', onNetwork: 'Brewery' });
    const fresh = new FakeScale({ ...opts, mac: '02:42:48:00:00:33' });
    let later = 0;
    const { scales, service } = await hub({ fakes: [mine, nobodys, fresh], now: () => Date.now() + later, browseMs: 100 });
    await scales.startSetup({ via: 'lan', address: mine.address, name: '' });
    await finished(scales);
    const offered = async (s = scales) => {
      await s.scan(true);
      return s.hotspots().map((h) => h.ssid);
    };
    expect([mine, nobodys, fresh].every((f) => f.hotspot)).toBe(true);
    // A look on the network is under way: the scan waits for it.
    void scales.discover();
    expect(await offered()).toEqual([scaleHotspot(fresh.id)]);
    expect(scales.found().map((f) => f.id)).toEqual([nobodys.id]);

    // The hub starts again (a power cut): it hasn't heard from its scale yet, nor looked on the network.
    const again = service();
    again.load();
    const both = [scaleHotspot(nobodys.id), scaleHotspot(fresh.id)].sort();
    expect((await offered(again)).sort()).toEqual(both);
    await again.discover();
    expect(again.hotspots().map((h) => h.ssid)).toEqual([scaleHotspot(fresh.id)]);

    // Its scale is reset and off the network: it isn't new until the hub hasn't heard from it in a while.
    mine.factoryReset();
    await until(() => mine.hotspot !== null);
    await scales.discover();
    expect(await offered()).toEqual([scaleHotspot(fresh.id)]);
    later = 16 * 60_000;
    expect((await offered()).sort()).toEqual([scaleHotspot(mine.id), scaleHotspot(fresh.id)].sort());
  });

  it('turns away reports from scales it has not got, or with the wrong key', async () => {
    const fake = new FakeScale({ onNetwork: 'Brewery', networks: NETWORKS, logEveryMs: 3_600_000 });
    const { app, scales } = await hub({ fakes: [fake] });
    const body = { schema: 1, event: 'log', time: Math.floor(Date.now() / 1000), device: { id: fake.id }, data: { records: [] } };
    expect((await app.inject({ method: 'POST', url: '/api/scales/report', payload: body })).statusCode).toBe(410);
    await scales.startSetup({ via: 'lan', address: fake.address, name: '' });
    await finished(scales);
    const wrong = await app.inject({ method: 'POST', url: '/api/scales/report', payload: body, headers: { authorization: 'Bearer nope' } });
    expect(wrong.statusCode).toBe(401);
    const right = await app.inject({
      method: 'POST',
      url: '/api/scales/report',
      payload: body,
      headers: { authorization: `Bearer ${fake.link.token}` },
    });
    expect(right.statusCode).toBe(200);
  });

  it("fills a gap from the scale's own log when its reports didn't reach the hub", async () => {
    const fake = new FakeScale({ onNetwork: 'Brewery', networks: NETWORKS, logEveryMs: 3_600_000 });
    const { pills, scales, store } = await hub({ fakes: [fake] });
    await scales.startSetup({ via: 'lan', address: fake.address, name: '' });
    await finished(scales);
    const id = scaleDeviceId(fake.id, 0);
    await fake.tick();
    await until(() => pills.get(id)?.live.latest !== null);
    // The hub is away for a while: it logs, but its reports go nowhere.
    const t0 = Math.floor(Date.now() / 1000);
    const link = fake.link.url;
    fake.link.url = 'http://127.0.0.1:9/api/scales/report';
    for (let i = 1; i <= 5; i++) fake.records[0]!.push([t0 + i * 60, 13_000 - i]);
    fake.link.url = link;
    // Its next report is 6 minutes on: what was logged between is fetched from it.
    fake.records[0]!.push([t0 + 360, 12_990]);
    await fake.report('log', undefined, { interval: 60, records: [{ index: 0, t: t0 + 360, g: 12_990 }] }, t0 + 360);
    await until(() => store.countReadings(id) === 7);
    expect(store.readingsFrom(id, 0, 10).map((r) => r.weight)).toEqual([
      expect.any(Number),
      12_999,
      12_998,
      12_997,
      12_996,
      12_995,
      12_990,
    ]);
  });

  it('puts a gap it fills after being away in quietly, and only says what the newest reading was', async () => {
    const fake = new FakeScale({ onNetwork: 'Brewery', networks: NETWORKS, logEveryMs: 3_600_000 });
    const { pills, scales, store } = await hub({ fakes: [fake] });
    await scales.startSetup({ via: 'lan', address: fake.address, name: '' });
    await finished(scales);
    const id = scaleDeviceId(fake.id, 0);
    const t0 = Math.floor(Date.now() / 1000) - 900;
    await fake.report('log', undefined, { interval: 60, records: [{ index: 0, t: t0, g: 13_000 }] }, t0);
    await until(() => store.countReadings(id) === 1);
    const said: number[] = [];
    pills.on('reading', (pillId: string, r: { ts: number }) => pillId === id && said.push(r.ts));
    // What it logged while its reports didn't get through, every 2 minutes: then it's back.
    for (let i = 1; i <= 5; i++) fake.records[0]!.push([t0 + i * 120, 13_000 - i]);
    fake.log.interval = 120;
    await fake.report('online', undefined, { reason: 'boot' });
    await until(() => store.countReadings(id) === 6);
    expect(said).toEqual([(t0 + 600) * 1000]);
    expect(pills.get(id)!.live.latest).toMatchObject({ weight: 12_995 });
  });

  it("doesn't take a lifted container for an empty one", async () => {
    const fake = new FakeScale({ onNetwork: 'Brewery', networks: NETWORKS, logEveryMs: 3_600_000 });
    const { pills, scales } = await hub({ fakes: [fake] });
    await scales.startSetup({ via: 'lan', address: fake.address, name: '' });
    await finished(scales);
    const id = scaleDeviceId(fake.id, 0);
    const t0 = Math.floor(Date.now() / 1000) - 600;
    const log = (t: number) => fake.report('log', undefined, { interval: 60, records: [{ index: 0, t, g: fake.gross(0) }] }, t);
    await log(t0);
    await until(() => pills.get(id)?.live.latest?.fill != null);
    fake.lift(0);
    await log(t0 + 60);
    await until(() => pills.get(id)?.live.latest?.weight === 0);
    expect(pills.get(id)!.live.latest).toMatchObject({ contents: null, fill: null });
    fake.lift(0, false);
    await log(t0 + 120);
    await until(() => (pills.get(id)?.live.latest?.fill ?? 0) > 0);
  });

  it("never hands the keys it has for a scale to something that hasn't proved it's that scale", async () => {
    const fake = new FakeScale({ onNetwork: 'Brewery', networks: NETWORKS, logEveryMs: 3_600_000 });
    const { scales, tokens, fakes } = await hub({ fakes: [fake] });
    await scales.startSetup({ via: 'lan', address: fake.address, name: '' });
    await finished(scales);
    const keys = { token: fake.token, link: fake.link.token, relay: fake.relay.token };
    // Gone, and something with its id turns up in setup mode: it's given new keys, not the ones the hub has.
    await fake.stop();
    fakes.splice(fakes.indexOf(fake), 1);
    const impostor = new FakeScale({ mac: fake.mac, networks: NETWORKS, logEveryMs: 3_600_000 });
    await impostor.start();
    fakes.push(impostor);
    scales.forget(scales.setupProgress()!.id);
    await scales.startSetup({ via: 'wifi', hotspot: impostor.hotspot!, ssid: 'Brewery', password: '', name: '', code: impostor.code });
    expect(await finished(scales)).toMatchObject({ state: 'done', boardId: fake.id });
    expect([impostor.token, impostor.link.token, impostor.relay.token]).not.toContain(keys.token);
    expect(impostor.link.token).not.toBe(keys.link);
    expect(impostor.relay.token).not.toBe(keys.relay);
    // The relay token the hub made before goes.
    expect(tokens.list()).toHaveLength(1);

    // On the network likewise: one at an address that can't prove it has the keys is only offered new ones.
    const again = { token: impostor.token, link: impostor.link.token };
    await impostor.stop();
    fakes.splice(fakes.indexOf(impostor), 1);
    const another = new FakeScale({ mac: fake.mac, onNetwork: 'Brewery', networks: NETWORKS, logEveryMs: 3_600_000 });
    await another.start();
    fakes.push(another);
    scales.forget(scales.setupProgress()!.id);
    await scales.startSetup({ via: 'lan', address: another.address, name: '' });
    expect(await finished(scales)).toMatchObject({ state: 'done' });
    expect(another.token).not.toBe(again.token);
    expect(another.link.token).not.toBe(again.link);
  });

  it('asks a scale still being taken over to send its reports again, rather than to forget the hub', async () => {
    const fake = new FakeScale({ onNetwork: 'Brewery', networks: NETWORKS, logEveryMs: 3_600_000, autoPressMs: null });
    fake.token = 'another-hubs-key-0123456789';
    const { app, scales } = await hub({ fakes: [fake] });
    await scales.startSetup({ via: 'lan', address: fake.address, name: '' });
    await until(() => scales.setupProgress()?.step === 'button');
    const link = (fake.waiting!.body.link as { token: string }).token;
    const body = { schema: 1, event: 'online', time: Math.floor(Date.now() / 1000), device: { id: fake.id }, data: {} };
    const early = await app.inject({
      method: 'POST',
      url: '/api/scales/report',
      payload: body,
      headers: { authorization: `Bearer ${link}` },
    });
    expect(early.statusCode).toBe(503);
    fake.press();
    expect(await finished(scales)).toMatchObject({ state: 'done' });
    const later = await app.inject({
      method: 'POST',
      url: '/api/scales/report',
      payload: body,
      headers: { authorization: `Bearer ${link}` },
    });
    expect(later.statusCode).toBe(200);
  });

  it('switches a platform off on the scale when it is back, if its device was removed while it was away', async () => {
    const fake = new FakeScale({ onNetwork: 'Brewery', networks: NETWORKS, platforms: 2, logEveryMs: 3_600_000 });
    const { app, scales } = await hub({ fakes: [fake] });
    await scales.startSetup({ via: 'lan', address: fake.address, name: '' });
    await finished(scales);
    fake.down = true;
    const res = await app.inject({ method: 'DELETE', url: `/api/pills/${scaleDeviceId(fake.id, 1)}`, headers: owner });
    expect(res.statusCode).toBe(204);
    await until(() => scales.get(fake.id)?.error !== null);
    expect(fake.platforms[1]!.enabled).toBe(true);
    fake.down = false;
    await fake.report('online', undefined, { reason: 'boot' });
    await until(() => fake.platforms[1]!.enabled === false);
    expect(scales.get(fake.id)!.platforms[1]).toMatchObject({ enabled: false, pillId: null });
  });

  it("knows how a scale's platforms are set up, and its kegs, as soon as it's added", async () => {
    const fake = new FakeScale({ onNetwork: 'Brewery', networks: NETWORKS, platforms: 2, logEveryMs: 3_600_000 });
    fake.kegs.start({ scale: 1, name: 'Pale' });
    const { pills, scales } = await hub({ fakes: [fake] });
    await scales.startSetup({ via: 'lan', address: fake.address, name: '' });
    await new Promise<void>((done) => scales.on('setup', (p: { state: string }) => p.state !== 'running' && done()));
    expect(pills.get(scaleDeviceId(fake.id, 1))).toMatchObject({ scale: { emptyG: 4200, capacityG: 19_190 }, keg: { name: 'Pale' } });
  });

  it("changes what's on a platform on the scale, and shows its readings by it", async () => {
    const fake = new FakeScale({ onNetwork: 'Brewery', networks: NETWORKS, logEveryMs: 3_600_000 });
    const { app, pills, scales } = await hub({ fakes: [fake] });
    await scales.startSetup({ via: 'lan', address: fake.address, name: '' });
    await finished(scales);
    const id = scaleDeviceId(fake.id, 0);
    await until(() => pills.get(id)?.scale?.emptyG === 6800);
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/pills/${id}/scale`,
      headers: owner,
      payload: { container: 'keg', emptyG: 4000, capacityG: 19_000 },
    });
    expect(res.statusCode).toBe(200);
    expect(fake.platforms[0]).toMatchObject({ kind: 'keg', container: 4000, capacity: 19_000 });
    expect(pills.get(id)!.scale).toMatchObject({ container: 'keg', emptyG: 4000, capacityG: 19_000 });
    // How it tells the line being purged from a pour: the scale's defaults, then changed from here.
    expect(pills.get(id)!.scale).toMatchObject({ purgeMaxG: 100, purgeGapS: 60 });
    const purge = await app.inject({
      method: 'PATCH',
      url: `/api/pills/${id}/scale`,
      headers: owner,
      payload: { purgeMaxG: 150, purgeGapS: 45 },
    });
    expect(purge.statusCode).toBe(200);
    expect(fake.platforms[0]).toMatchObject({ purgeMax: 150, purgeGap: 45 });
    expect(pills.get(id)!.scale).toMatchObject({ purgeMaxG: 150, purgeGapS: 45 });
    expect(
      (await app.inject({ method: 'PATCH', url: `/api/pills/${id}/scale`, headers: owner, payload: { purgeGapS: 1 } })).statusCode,
    ).toBe(400);
    // Zeroing and calibrating are the scale's to do.
    expect(
      (await app.inject({ method: 'POST', url: `/api/pills/${id}/scale/op`, headers: owner, payload: { op: 'tare' } })).statusCode,
    ).toBe(200);
    expect(fake.events).toContain('op tare 0');
    const status = await app.inject({ method: 'GET', url: `/api/pills/${id}/scale/status`, headers: owner });
    expect(status.json()).toMatchObject({ platform: { i: 0, last: { ok: true } } });
    // And nobody but the owner.
    expect((await app.inject({ method: 'POST', url: `/api/pills/${id}/scale/op`, payload: { op: 'tare' } })).statusCode).toBe(403);
  });

  it('kegs a beer up in another keg on firmware that keeps none, and leaves everything as it was when the scale is off', async () => {
    const fake = new FakeScale({ onNetwork: 'Brewery', networks: NETWORKS, platforms: 2, logEveryMs: 3_600_000, kegs: false });
    const { app, pills, scales } = await hub({ fakes: [fake] });
    await scales.startSetup({ via: 'lan', address: fake.address, name: '' });
    await finished(scales);
    const id = scaleDeviceId(fake.id, 1);
    await until(() => pills.get(id)?.scale?.emptyG === 4200);
    const kegUp = (payload: object) =>
      app.inject({ method: 'POST', url: '/api/kegs', headers: owner, payload: { pillId: id, ...payload } });
    const first = await kegUp({ name: 'Pale', container: { name: 'KegLand 19 L', emptyG: 4800, capacityG: 19_190 } });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ name: 'Pale', container: { kind: 'keg', name: 'KegLand 19 L', emptyG: 4800, density: 1.01 } });
    expect(fake.platforms[1]).toMatchObject({ kind: 'keg', container: 4800, capacity: 19_190 });
    expect(pills.get(id)).toMatchObject({ keg: { name: 'Pale' }, cylinder: null, scale: { emptyG: 4800 } });

    fake.down = true;
    const failed = await kegUp({ name: 'Stout', container: { name: 'Mini', emptyG: 3200, capacityG: 9595 } });
    expect(failed.statusCode).toBe(502);
    expect(pills.get(id)).toMatchObject({ keg: { name: 'Pale' }, scale: { emptyG: 4800 } });
    // Without changing the keg, the scale has nothing to do.
    expect((await kegUp({ name: 'Stout' })).statusCode).toBe(200);
    fake.down = false;

    // Set up for a different keg by hand: the beer is over, and keeps what it was in.
    const patch = { method: 'PATCH' as const, url: `/api/pills/${id}/scale`, headers: owner, payload: { emptyG: 3200, endKeg: true } };
    expect((await app.inject(patch)).json()).toMatchObject({ emptyG: 3200 });
    const list = (await app.inject({ url: `/api/kegs?pill=${id}` })).json<{ name: string; endedAt: number | null; container: object }[]>();
    expect(list.map((k) => [k.name, k.endedAt !== null])).toEqual([
      ['Stout', true],
      ['Pale', true],
    ]);
    expect(list[0]!.container).toMatchObject({ emptyG: 4800 });
  });

  it("weighs the next keg empty without changing the beer that's still on, and copes with an answer that gets lost", async () => {
    const fake = new FakeScale({ onNetwork: 'Brewery', networks: NETWORKS, platforms: 2, logEveryMs: 3_600_000, kegs: false });
    const { app, scales, pills } = await hub({ fakes: [fake] });
    await scales.startSetup({ via: 'lan', address: fake.address, name: '' });
    await finished(scales);
    const id = scaleDeviceId(fake.id, 1);
    await until(() => pills.platform(id)?.emptyG === 4200);
    const post = async (url: string, payload: object) => app.inject({ method: 'POST', url, headers: owner, payload });
    const kegs = async () =>
      (await app.inject({ url: `/api/kegs?pill=${id}` }))
        .json<{ name: string; endedAt: number | null; container: { emptyG: number } }[]>()
        .map((k) => [k.name, k.endedAt === null, k.container.emptyG]);
    await post('/api/kegs', { pillId: id, name: 'Pale' });
    Object.assign(fake.platforms[1]!, { container: 3200, contents: 0 });
    expect((await post(`/api/pills/${id}/scale/op`, { op: 'empty', endKeg: true })).statusCode).toBe(200);
    await app.inject({ url: `/api/pills/${id}/scale/status`, headers: owner });
    expect(await kegs()).toEqual([['Pale', false, 4200]]);

    await post('/api/kegs', { pillId: id, name: 'Stout' });
    fake.loseAnswers = 1;
    const res = await post('/api/kegs', { pillId: id, name: 'IPA', container: { kind: 'keg', name: '', emptyG: 5000, capacityG: 19_190 } });
    expect(res.statusCode).toBe(200);
    expect(await kegs()).toEqual([
      ['IPA', true, 5000],
      ['Stout', false, 3200],
      ['Pale', false, 4200],
    ]);
  });

  it('gives a platform on firmware from before purges the defaults it would have had, and keeps purges turned off', () => {
    const older = {
      enabled: true,
      name: 'Keg',
      kind: 'keg',
      dt: 13,
      sck: 12,
      container: 4200,
      capacity: 19_190,
      density: 1.01,
      low: 15,
      pourMin: 40,
      leakGph: 25,
    };
    expect(platformFromSettings(older)).toMatchObject({ pourMinG: 40, purgeMaxG: 100, purgeGapS: 60, drinkMaxMl: null });
    expect(platformFromSettings({ ...older, purgeMax: 0, purgeGap: 30 })).toMatchObject({ purgeMaxG: 0, purgeGapS: 30 });
  });

  it('keeps what a scale notices, once', async () => {
    const fake = new FakeScale({ onNetwork: 'Brewery', networks: NETWORKS, platforms: 2, logEveryMs: 3_600_000 });
    const { app, scales } = await hub({ fakes: [fake] });
    await scales.startSetup({ via: 'lan', address: fake.address, name: '' });
    await finished(scales);
    const keg = scaleDeviceId(fake.id, 1);
    fake.pour(1, 568);
    await until(() => scales.events(keg).length === 1);
    const res = await app.inject({ method: 'GET', url: `/api/pills/${keg}/scale/events` });
    expect(res.json()).toEqual([
      expect.objectContaining({ kind: 'pour', pillId: keg, data: expect.objectContaining({ g: 568 }) as object }),
    ]);
  });

  it("finds the events it missed in the scale's log once it's back, and keeps each once", async () => {
    const fake = new FakeScale({ onNetwork: 'Brewery', networks: NETWORKS, platforms: 2, logEveryMs: 3_600_000 });
    let later = 0;
    const { app, pills, scales } = await hub({ fakes: [fake], now: () => Date.now() + later });
    await scales.startSetup({ via: 'lan', address: fake.address, name: '' });
    await finished(scales);
    const keg = scaleDeviceId(fake.id, 1);
    await fake.tick();
    await until(() => pills.get(keg)?.live.latest != null);
    fake.pour(1, 568);
    await until(() => scales.events(keg).length === 1);
    const said: string[] = [];
    scales.on('event', (e: { kind: string }) => said.push(e.kind));

    // The hub is away for longer than the scale keeps trying: what it notices then is only in its log, with a zeroing
    // (which is never sent).
    fake.linkCut = true;
    fake.pour(1, 300);
    fake.lift(1);
    fake.lift(1, false);
    fake.eventLog.push({ index: 1, t: Math.floor(Date.now() / 1000), name: 'tare', data: {} });
    fake.linkCut = false;
    later = 10 * 60_000;
    await fake.report('online', undefined, { reason: 'boot' });
    await until(() => scales.events(keg).length === 4);
    const missed = fake.eventLog.find((e) => e.name === 'pour' && e.data.g === 300)!;
    expect(
      scales
        .events(keg)
        .map((e) => `${e.kind} ${e.data.g ?? ''}`)
        .sort(),
    ).toEqual(['placed ', 'pour 300', 'pour 568', 'removed ']);
    expect(scales.events(keg).find((e) => e.data.g === 300)).toMatchObject({
      at: missed.t * 1000,
      data: { g: 300, seconds: 5, started: missed.t, ml: 297 },
    });
    expect(said.sort()).toEqual(['placed', 'pour', 'removed']);

    // It sends one of them after all (it had it queued), and the hub looks again: none of them twice.
    await fake.report('pour', 1, { g: 300 }, undefined, `${fake.id}-1-${missed.t}-pour`);
    later = 20 * 60_000;
    await fake.report('online', undefined, { reason: 'boot' });
    await new Promise((r) => setTimeout(r, 300));
    expect(scales.events(keg)).toHaveLength(4);
    const listed = await app.inject({ method: 'GET', url: `/api/pills/${keg}/scale/events` });
    expect(listed.json()).toHaveLength(4);
  });

  it('keeps which pours the scale says were one drink, and never cuts one short', async () => {
    const fake = new FakeScale({ onNetwork: 'Brewery', networks: NETWORKS, platforms: 2, logEveryMs: 3_600_000 });
    let later = 0;
    const { app, pills, scales } = await hub({ fakes: [fake], now: () => Date.now() + later });
    await scales.startSetup({ via: 'lan', address: fake.address, name: '' });
    await finished(scales);
    const keg = scaleDeviceId(fake.id, 1);
    await fake.tick();
    await until(() => pills.get(keg)?.live.latest != null);
    fake.kegs.start({ scale: 1, name: 'Pale', kegged: Math.floor(Date.now() / 1000) - 3600 });
    await until(() => scales.events(keg).length === 1);

    // 500 with a 50 purge, then 285, 90 and 130, ten minutes later. The 90 waits to see what follows.
    const t0 = Date.now() - 20 * 60_000;
    fake.pour(1, 50, { start: t0 });
    fake.pour(1, 500, { start: t0 + 10_000 });
    const t1 = t0 + 600_000;
    fake.pour(1, 285, { start: t1 });
    fake.pour(1, 90, { start: t1 + 15_000 });
    await until(() => scales.events(keg).filter((e) => e.kind === 'pour').length === 2);
    fake.pour(1, 130, { start: t1 + 30_000 });
    await until(() => scales.events(keg).filter((e) => e.kind === 'pour').length === 4);
    const s = (ms: number) => Math.floor(ms / 1000);
    const pours = async (query = '') =>
      (await app.inject({ url: `/api/pills/${keg}/scale/events${query}` }))
        .json<{ kind: string; data: Record<string, unknown> }[]>()
        .filter((e) => e.kind === 'pour')
        .map((e) => [e.data.g, e.data.drink, e.data.top_up ?? false, e.data.purged_g ?? 0]);
    const second = [
      [130, s(t1), false, 0],
      [90, s(t1), true, 0],
      [285, s(t1), false, 0],
    ];
    expect(await pours()).toEqual([...second, [500, s(t0 + 10_000), false, 50]]);
    // Asked for one, all of the drink it's part of come.
    expect(await pours('?limit=1')).toEqual(second);
    // Its keg counts drinks, and so does its day.
    expect(fake.kegs.json(fake.kegs.on.get(1)!)).toMatchObject({ pours: 2, pours_g: 1005, purged_g: 50, last_pour: { t: s(t1), g: 505 } });
    await fake.tick();
    await until(() => pills.get(keg)!.scaleLive?.day?.pours === 2);

    // Missed while the hub was away: found in its log, each with its drink and what was purged first.
    fake.linkCut = true;
    const t2 = Date.now() - 60_000;
    fake.pour(1, 60, { start: t2 });
    fake.pour(1, 400, { start: t2 + 10_000 });
    fake.pour(1, 80, { start: t2 + 20_000 });
    fake.settlePours(1);
    fake.linkCut = false;
    later = 10 * 60_000;
    await fake.report('online', undefined, { reason: 'boot' });
    await until(() => scales.events(keg).filter((e) => e.kind === 'pour').length === 6);
    expect((await pours()).slice(0, 2)).toEqual([
      [80, s(t2 + 10_000), true, 0],
      [400, s(t2 + 10_000), false, 60],
    ]);

    // Lifted off with a top-up still waiting: both come at the same moment, and the next page doesn't leave it out. (Once
    // the hub is done with the log, which has them at their own times.)
    await scales.levelKegs(keg);
    fake.pour(1, 200);
    fake.pour(1, 45);
    fake.lift(1);
    await until(() => scales.events(keg).some((e) => e.kind === 'removed'));
    const page = await app.inject({ url: `/api/pills/${keg}/scale/events?limit=1` });
    expect(page.json<{ data: { g?: number } }[]>().map((e) => e.data.g)).toEqual([undefined, 45, 200]);
  });

  it('counts what was poured for the keg it was poured from', () => {
    const fake = new FakeScale({ platforms: 2, logEveryMs: 3_600_000 });
    const now = Date.now();
    fake.kegs.start({ scale: 1, name: 'Pale', kegged: Math.floor(now / 1000) - 3600 });
    fake.pour(1, 300, { start: now - 40_000 });
    fake.pour(1, 60, { start: now - 30_000 });
    fake.kegs.start({ scale: 1, name: 'Stout', kegged: Math.floor(now / 1000) - 20 });
    fake.pour(1, 200, { start: now - 10_000 });
    const [stout, pale] = fake.kegs.list(1);
    expect(pale).toMatchObject({ name: 'Pale', pours: 1, pouredG: 360 });
    expect(stout).toMatchObject({ name: 'Stout', pours: 1, pouredG: 200, lastPour: { g: 200 } });
  });

  it('has the biggest drink of a platform, on firmware that has one', async () => {
    const fake = new FakeScale({ onNetwork: 'Brewery', networks: NETWORKS, platforms: 2, logEveryMs: 3_600_000, drinks: false });
    const { app, pills, scales } = await hub({ fakes: [fake] });
    await scales.startSetup({ via: 'lan', address: fake.address, name: '' });
    await finished(scales);
    const id = scaleDeviceId(fake.id, 1);
    await until(() => pills.get(id)?.scale?.container === 'keg');
    const patch = async (payload: object) =>
      (await app.inject({ method: 'PATCH', url: `/api/pills/${id}/scale`, headers: owner, payload })).statusCode;
    expect(pills.get(id)!.scale!.drinkMaxMl).toBeNull();
    expect(await patch({ drinkMaxMl: 500 })).toBe(409);
    fake.pour(1, 300);
    await until(() => scales.events(id).length === 1);
    expect(scales.events(id)[0]!.data).not.toHaveProperty('drink');

    // Updated: its settings are read again, though none have changed.
    fake.hasDrinks = true;
    await fake.report('online', undefined, { reason: 'boot' });
    await until(() => pills.get(id)!.scale!.drinkMaxMl === 600);
    expect(await patch({ drinkMaxMl: 500 })).toBe(200);
    expect(fake.platforms[1]!.drinkMax).toBe(500);
    expect(pills.get(id)!.scale!.drinkMaxMl).toBe(500);
    expect(await patch({ drinkMaxMl: 50 })).toBe(400);
  });

  it("doesn't add again what firmware sent before its events had ids, once they do", async () => {
    const fake = new FakeScale({ onNetwork: 'Brewery', networks: NETWORKS, platforms: 2, logEveryMs: 3_600_000, eventIds: false });
    let later = 0;
    const { pills, scales, store } = await hub({ fakes: [fake], now: () => Date.now() + later });
    await scales.startSetup({ via: 'lan', address: fake.address, name: '' });
    await finished(scales);
    const keg = scaleDeviceId(fake.id, 1);
    await fake.tick();
    await until(() => pills.get(keg)?.live.latest != null);
    fake.pour(1, 568);
    await until(() => scales.events(keg).length === 1);
    fake.linkCut = true;
    fake.pour(1, 300);
    fake.records[1]!.push([Math.floor(Date.now() / 1000) + 60, 20_000]);
    fake.linkCut = false;
    // Without ids, its log can't say which the hub missed: only the readings are filled in.
    later = 10 * 60_000;
    await fake.report('online', undefined, { reason: 'boot' });
    await until(() => store.countReadings(keg) === 2);
    expect(scales.events(keg)).toHaveLength(1);

    // Updated to firmware whose events have ids: the one it sent without is known by what and when.
    fake.eventIds = true;
    later = 20 * 60_000;
    await fake.report('online', undefined, { reason: 'boot' });
    await until(() => scales.events(keg).length === 2);
    await new Promise((r) => setTimeout(r, 300));
    expect(
      scales
        .events(keg)
        .map((e) => e.data.g)
        .sort(),
    ).toEqual([300, 568]);
  });

  it('keeps what a newer version saved about a scale, its platforms too, when it saves the scale', async () => {
    const fake = new FakeScale({ onNetwork: 'Brewery', networks: NETWORKS, platforms: 2, logEveryMs: 3_600_000 });
    const { app, scales, store } = await hub({ fakes: [fake] });
    await scales.startSetup({ via: 'lan', address: fake.address, name: '' });
    await finished(scales);
    // As a newer version would leave it: a field of its own, one on a platform, and a fifth platform.
    const row = store.listScaleBoardRows().find((r) => r.id === fake.id)!;
    const saved = JSON.parse(row.json) as { platforms: Record<string, unknown>[] } & Record<string, unknown>;
    saved.future = { colour: 'teal' };
    saved.platforms[0]!.tareHistory = [1, 2];
    saved.platforms.push({ index: 4, enabled: true, name: 'Scale 5', future: true });
    store.saveScaleBoard(fake.id, saved, row.created_at);
    scales.load();

    const res = await app.inject({ method: 'PATCH', url: `/api/scales/${fake.id}`, headers: owner, payload: { name: 'Renamed' } });
    expect(res.statusCode).toBe(200);
    const after = JSON.parse(store.listScaleBoardRows().find((r) => r.id === fake.id)!.json) as typeof saved;
    expect(after).toMatchObject({ name: 'Renamed', future: { colour: 'teal' } });
    expect(after.platforms.find((p) => p.index === 0)).toMatchObject({ enabled: true, tareHistory: [1, 2] });
    expect(after.platforms.find((p) => p.index === 4)).toEqual({ index: 4, enabled: true, name: 'Scale 5', future: true });
    expect(scales.get(fake.id)!.platforms).toHaveLength(MAX_PLATFORMS);
  });

  it('lets go of a scale when its last platform is removed, so it can be added again', async () => {
    const fake = new FakeScale({ onNetwork: 'Brewery', networks: NETWORKS, logEveryMs: 3_600_000 });
    const { app, pills, scales } = await hub({ fakes: [fake] });
    await scales.startSetup({ via: 'lan', address: fake.address, name: '' });
    await finished(scales);
    scales.forget(scales.setupProgress()!.id);
    const id = scaleDeviceId(fake.id, 0);
    await app.inject({ method: 'DELETE', url: `/api/pills/${id}`, headers: owner });
    await until(() => fake.token === '' && scales.list().length === 0);
    expect(await scales.discover()).toMatchObject([{ id: fake.id, claimed: false }]);
    await scales.startSetup({ via: 'lan', address: fake.address, name: '' });
    await finished(scales);
    expect(pills.get(id)).not.toBeNull();
  });

  it("doesn't remove a scale that's set up again while the hub is still letting go of it", async () => {
    const fake = new FakeScale({ onNetwork: 'Brewery', networks: NETWORKS, logEveryMs: 3_600_000 });
    const { app, pills, scales } = await hub({ fakes: [fake], lookupMs: 700 });
    await scales.startSetup({ via: 'lan', address: fake.address, name: '' });
    await finished(scales);
    const id = scaleDeviceId(fake.id, 0);
    // Reset, so it doesn't prove it's the hub's where it was: its name is looked up.
    Object.assign(fake, { token: '', hub: '', link: { url: '', token: '' } });
    await app.inject({ method: 'DELETE', url: `/api/pills/${id}`, headers: owner });
    scales.forget(scales.setupProgress()!.id);
    await scales.startSetup({ via: 'lan', address: fake.address, name: '' });
    expect(await finished(scales)).toMatchObject({ state: 'done' });
    await new Promise((r) => setTimeout(r, 1000));
    expect(scales.list()).toHaveLength(1);
    expect(pills.get(id)).not.toBeNull();
    expect(fake.token).not.toBe('');
  });

  it("leaves a platform off that's removed while the hub is putting the scale's settings right", async () => {
    const fake = new FakeScale({ onNetwork: 'Brewery', networks: NETWORKS, platforms: 3, logEveryMs: 3_600_000 });
    const { app, pills, scales } = await hub({ fakes: [fake] });
    await scales.startSetup({ via: 'lan', address: fake.address, name: '' });
    await finished(scales);
    const [, second, third] = [0, 1, 2].map((i) => scaleDeviceId(fake.id, i));
    const remove = (id: string) => app.inject({ method: 'DELETE', url: `/api/pills/${id}`, headers: owner });
    await until(() => pills.get(second!)?.scale?.emptyG === 4200);
    await new Promise((r) => setTimeout(r, 100));
    fake.loseRequests = 1;
    await remove(second!);
    await until(() => scales.get(fake.id)?.error !== null);
    const change = ScaleClient.prototype.changeSettings;
    let meanwhile = false;
    const spy = vi.spyOn(ScaleClient.prototype, 'changeSettings').mockImplementation(async function (this: ScaleClient, body) {
      if (!meanwhile) {
        meanwhile = true;
        await remove(third!);
      }
      return change.call(this, body);
    });
    cleanups.push(() => spy.mockRestore());
    await fake.report('online', undefined, { reason: 'boot' });
    await until(() => !fake.platforms[1]!.enabled && !fake.platforms[2]!.enabled);
    await new Promise((r) => setTimeout(r, 100));
    expect(pills.list().map((p) => p.id)).toEqual([scaleDeviceId(fake.id, 0)]);
  });

  it("adds a device for a platform that's switched on from the scale's own page", async () => {
    const fake = new FakeScale({ onNetwork: 'Brewery', networks: NETWORKS, logEveryMs: 3_600_000 });
    const { pills, scales } = await hub({ fakes: [fake] });
    await scales.startSetup({ via: 'lan', address: fake.address, name: '' });
    await finished(scales);
    await until(() => pills.get(scaleDeviceId(fake.id, 0))?.scale?.emptyG === 6800);
    fake.platforms[1]!.enabled = true;
    fake.cfg++;
    await fake.report('log', undefined, { interval: 60, records: [] });
    await until(() => pills.get(scaleDeviceId(fake.id, 1))?.scale?.emptyG === 4200);
    expect(scales.get(fake.id)!.platforms[1]).toMatchObject({ enabled: true, pillId: scaleDeviceId(fake.id, 1) });
  });

  it("doesn't wait to look its name up when it's where it was, and finds it by its name when it isn't", async () => {
    const fake = new FakeScale({ onNetwork: 'Brewery', networks: NETWORKS, logEveryMs: 3_600_000 });
    const { app, scales } = await hub({ fakes: [fake], lookupMs: 1500 });
    await scales.startSetup({ via: 'lan', address: fake.address, name: '' });
    await finished(scales);
    const status = async () => app.inject({ url: `/api/pills/${scaleDeviceId(fake.id, 0)}/scale/status`, headers: owner });
    const from = Date.now();
    expect((await status()).statusCode).toBe(200);
    expect(Date.now() - from).toBeLessThan(1000);
    await fake.powerCycle(0, { newAddress: true });
    expect((await status()).statusCode).toBe(200);
    expect(scales.get(fake.id)!.ip).toBe(fake.address);
  });

  it("leaves a scale that has been in use on its own as it was, but for the hub's part", async () => {
    const fake = new FakeScale({ onNetwork: 'Brewery', networks: NETWORKS, logEveryMs: 3_600_000 });
    fake.name = 'Garage';
    Object.assign(fake.platforms[0]!, { name: 'Mass Lager', kind: 'keg', container: 1004.48, capacity: 8080 });
    fake.log.interval = 30;
    fake.kegs.start({ scale: 0, name: 'Mass Lager', type: '8 L keg' });
    const before = structuredClone(fake.settingsJson());
    const { pills, scales } = await hub({ fakes: [fake] });
    await scales.startSetup({ via: 'lan', address: fake.address, name: '' });
    expect(await finished(scales)).toMatchObject({ state: 'done' });
    // The device goes by the platform's name, rather than the platform by the scale's.
    const id = scaleDeviceId(fake.id, 0);
    expect(pills.get(id)).toMatchObject({
      name: 'Mass Lager',
      keg: { name: 'Mass Lager', container: { name: '8 L keg', emptyG: 1004.48 } },
    });
    await new Promise((r) => setTimeout(r, 60));
    const { link: _l, relay: _r, claim: _c, ...after } = fake.settingsJson();
    const { link: _l0, relay: _r0, claim: _c0, ...was } = before;
    expect(after).toEqual(was);
  });

  describe("a scale's Bluetooth relay", () => {
    type Hub = Awaited<ReturnType<typeof hub>>;
    const lan = (fake: FakeScale) => ({ via: 'lan' as const, address: fake.address, name: '' });
    const add = async ({ scales }: Hub, input: Parameters<ScaleService['startSetup']>[0]) => {
      const last = scales.setupProgress();
      if (last) scales.forget(last.id);
      await scales.startSetup(input);
      expect(await finished(scales)).toMatchObject({ state: 'done' });
    };
    const switchTo = async ({ app }: Hub, fake: FakeScale, relay: boolean) => {
      const res = await app.inject({ method: 'PATCH', url: `/api/scales/${fake.id}`, headers: owner, payload: { relay } });
      expect(res.statusCode).toBe(200);
      return res.json<ScaleBoard>().relay?.enabled;
    };
    /** The scale passes something on, with the address and key it has: how the hub answers. */
    const passOn = async ({ app }: Hub, fake: FakeScale) =>
      (
        await app.inject({
          method: 'POST',
          url: new URL(fake.relay.url).pathname,
          headers: { authorization: `Bearer ${fake.relay.token}` },
          payload: {
            relay: fake.name,
            adverts: [{ address: '08:B6:1F:00:00:66', rssi: -68, manufacturerData: { [RAPT_COMPANY_ID]: CAPTURED.metricsFalling } }],
          },
        })
      ).statusCode;
    /** The hub started again on the same data, and heard from the scale since. */
    const restarted = async ({ service }: Hub, fake: FakeScale) => {
      const again = service();
      again.load();
      cleanups.push(() => again.stop());
      again.start();
      await until(() => again.get(fake.id)?.state === 'online');
      await new Promise((r) => setTimeout(r, 60));
      return again;
    };

    it.each(['lan', 'usb', 'wifi', 'code'] as const)(
      'is off on a scale that was just added (%s), and works once switched on',
      async (how) => {
        const opts = { networks: NETWORKS, logEveryMs: 3_600_000 };
        const fake = new FakeScale({ ...opts, model: 'rbscale-a', ...(how === 'wifi' ? {} : { onNetwork: 'Brewery' }) });
        // Another hub had it on.
        if (how === 'code') {
          Object.assign(fake, { token: 'another-hubs-key-0123456789', hub: 'Shed' });
          fake.relay = { enabled: true, url: 'http://192.0.2.9/api/relay', token: 'theirs' };
        }
        const h = await hub({ fakes: how === 'usb' ? [] : [fake] });
        if (how === 'usb') await add(h, usbSetup);
        else if (how === 'wifi')
          await add(h, { via: 'wifi', hotspot: fake.hotspot!, ssid: 'Brewery', password: '', name: '', code: fake.code });
        else await add(h, { ...lan(fake), ...(how === 'code' ? { code: fake.code } : {}) });
        const scale = h.fakes[0]!;
        expect(scale.relay.enabled).toBe(false);
        expect(h.scales.get(scale.id)!.relay).toMatchObject({ enabled: false });
        expect((await restarted(h, scale)).get(scale.id)!.relay).toMatchObject({ enabled: false });
        expect(scale.relay.enabled).toBe(false);

        expect(await switchTo(h, scale, true)).toBe(true);
        expect(scale.relay.enabled).toBe(true);
        expect(await passOn(h, scale)).toBe(200);
        expect(await switchTo(h, scale, false)).toBe(false);
        expect(scale.relay.enabled).toBe(false);
      },
    );

    it('works once switched on though its token, not in use until then, was deleted', async () => {
      const fake = new FakeScale({ onNetwork: 'Brewery', networks: NETWORKS, logEveryMs: 3_600_000 });
      const h = await hub({ fakes: [fake] });
      await add(h, lan(fake));
      h.tokens.remove(h.tokens.list()[0]!.id);
      expect(await passOn(h, fake)).toBe(401);
      expect(await switchTo(h, fake, true)).toBe(true);
      expect(await passOn(h, fake)).toBe(200);
      expect(h.tokens.list()).toHaveLength(1);
    });

    it.each([true, false])('stays as it was (%s) on a scale the hub has, whatever happens to either', async (on) => {
      const fake = new FakeScale({ onNetwork: 'Brewery', networks: NETWORKS, logEveryMs: 3_600_000 });
      const h = await hub({ fakes: [fake] });
      await add(h, lan(fake));
      await switchTo(h, fake, on);
      // Updated and restarted, with the hub at another address since.
      fake.relay.url = 'http://192.0.2.9/api/relay';
      fake.link.url = 'http://192.0.2.9/api/scales/report';
      const again = await restarted(h, fake);
      await until(() => fake.relay.url !== 'http://192.0.2.9/api/relay');
      expect(fake.relay.enabled).toBe(on);
      expect(again.get(fake.id)!.relay).toMatchObject({ enabled: on });
      again.stop();
      // Set up again: as it is, then after a factory reset.
      await add(h, lan(fake));
      expect(fake.relay.enabled).toBe(on);
      fake.factoryReset();
      await until(() => fake.hotspot !== null);
      expect(fake.relay.enabled).toBe(false);
      await add(h, { via: 'wifi', hotspot: fake.hotspot!, ssid: 'Brewery', password: '', name: '', code: fake.code });
      expect(fake.relay.enabled).toBe(on);
      expect(h.scales.get(fake.id)!.relay).toMatchObject({ enabled: on });
      expect(await passOn(h, fake)).toBe(200);
      // Removed and added afresh, it's a new one.
      await h.scales.remove(fake.id);
      await add(h, lan(fake));
      expect(fake.relay.enabled).toBe(false);
    });

    it.each([true, false])("is left as it was switched on the scale's own page (%s)", async (on) => {
      const fake = new FakeScale({ onNetwork: 'Brewery', networks: NETWORKS, logEveryMs: 3_600_000 });
      const h = await hub({ fakes: [fake] });
      await add(h, lan(fake));
      await switchTo(h, fake, !on);
      fake.relay.enabled = on;
      fake.cfg++;
      await fake.tick();
      await until(() => h.scales.get(fake.id)?.relay?.enabled === on);
      await restarted(h, fake);
      expect(fake.relay.enabled).toBe(on);
    });

    it.each(['lan', 'usb', 'wifi', 'code'] as const)(
      'stays as the scale has it when set up again before the hub heard (%s)',
      async (how) => {
        const fake = new FakeScale({ onNetwork: 'Brewery', networks: NETWORKS, logEveryMs: 3_600_000 });
        const h = await hub({ fakes: how === 'usb' ? [] : [fake] });
        await add(h, how === 'usb' ? usbSetup : lan(fake));
        const scale = h.fakes[0]!;
        for (const on of [true, false]) {
          await switchTo(h, scale, !on);
          // Switched on its own page, which the hub hasn't heard about.
          scale.relay.enabled = on;
          if (how === 'usb') await add(h, usbSetup);
          else if (how === 'lan') await add(h, lan(scale));
          else if (how === 'wifi') {
            scale.openHotspot();
            await add(h, { via: 'wifi', hotspot: scale.hotspot!, ssid: 'Brewery', password: '', name: '', code: scale.code });
          } else {
            // Another hub took it over since.
            Object.assign(scale, { token: 'another-hubs-key-0123456789', hub: 'Shed' });
            await add(h, { ...lan(scale), code: scale.code });
          }
          expect(scale.relay.enabled).toBe(on);
          expect(h.scales.get(scale.id)!.relay).toMatchObject({ enabled: on });
          expect(await passOn(h, scale)).toBe(200);
        }
      },
    );

    it('shows what the scale did when it is too short of memory to say so', async () => {
      const fake = new FakeScale({ onNetwork: 'Brewery', networks: NETWORKS, logEveryMs: 3_600_000 });
      const h = await hub({ fakes: [fake] });
      await add(h, lan(fake));
      fake.noRoom = /^POST .*settings/;
      expect(await switchTo(h, fake, true)).toBe(true);
      expect(await switchTo(h, fake, false)).toBe(false);
      fake.noRoom = null;
      fake.loseAnswers = 1;
      expect(await switchTo(h, fake, true)).toBe(true);
      // How it's doing, which the hub asks after the change.
      fake.cutShort = /^GET .*info$/;
      expect(await switchTo(h, fake, false)).toBe(false);
      expect(fake.relay.enabled).toBe(false);
      fake.cutShort = null;
      // One it never had is still an error.
      fake.loseRequests = 1;
      const res = await h.app.inject({ method: 'PATCH', url: `/api/scales/${fake.id}`, headers: owner, payload: { relay: true } });
      expect(res.statusCode).toBe(502);
      expect(fake.relay.enabled).toBe(false);
    });
  });

  it('cuts names to what a scale takes, which counts an accented letter as two', async () => {
    const fake = new FakeScale({ onNetwork: 'Brewery', networks: NETWORKS, platforms: 2, logEveryMs: 3_600_000 });
    const { app, pills, scales } = await hub({ fakes: [fake] });
    const patch = (url: string, payload: object) => app.inject({ method: 'PATCH', url, headers: owner, payload });
    const named = await app.inject({
      method: 'PUT',
      url: '/api/settings/hub',
      headers: owner,
      payload: { ...(await app.inject({ url: '/api/settings/hub' })).json<object>(), name: 'ビール醸造所のハブ・地下室の冷蔵庫のとなり' },
    });
    expect(named.statusCode).toBe(200);
    await scales.startSetup({ via: 'lan', address: fake.address, name: 'Kühlschrank für Fässer, Keller' });
    expect(await finished(scales)).toMatchObject({ state: 'done' });
    expect(fake.name).toBe('Kühlschrank für Fässer, Kell');
    const id = scaleDeviceId(fake.id, 1);
    pills.update(id, { name: 'Weißbier-Fass überm Kühlschrank' });
    await until(() => fake.platforms[1]!.name === 'Weißbier-Fass überm Kühlschr');
    expect((await patch(`/api/scales/${fake.id}`, { name: 'Fässer für Kühlschrank, Keller' })).statusCode).toBe(200);
  });

  it("gives a scale the hub's time only once the hub's clock can be believed, and never over NTP's", async () => {
    let trusted = false;
    const fake = new FakeScale({ onNetwork: 'Brewery', networks: NETWORKS, logEveryMs: 3_600_000, noClock: true });
    const ntp = new FakeScale({ mac: '02:42:48:00:00:09', onNetwork: 'Brewery', networks: NETWORKS, logEveryMs: 3_600_000 });
    const { scales } = await hub({ fakes: [fake, ntp], clockTrusted: () => trusted });
    for (const f of [fake, ntp]) {
      await scales.startSetup({ via: 'lan', address: f.address, name: '' });
      expect(await finished(scales)).toMatchObject({ state: 'done' });
      scales.forget(scales.setupProgress()!.id);
    }
    // It reports with no time: the hub, on a stale clock, leaves it be.
    await fake.tick();
    await new Promise((r) => setTimeout(r, 200));
    expect(fake.timesSet).toEqual([]);
    expect(scales.get(fake.id)!.clockValid).toBe(false);

    trusted = true;
    scales.clockNowTrusted();
    await until(() => fake.timesSet.length === 1);
    expect(fake.timesSet[0]).toBeCloseTo(Date.now() / 1000, -1);
    // One with NTP's time keeps it.
    expect(ntp.timesSet).toEqual([]);
    expect(ntp.clockSource).toBe('ntp');
  });

  it('adds a scale whose hotspot closed before it could say it had joined, or whose answer got lost', async () => {
    // Moving its hotspot to the network's channel drops the hub, which is only back once the scale has closed it.
    const fake = new FakeScale({ networks: NETWORKS, logEveryMs: 3_600_000 });
    const wifi = new MockWifi(() => [fake]);
    const join = wifi.join.bind(wifi);
    wifi.join = async (ssid, ms, password) => {
      const link = await join(ssid, ms, password);
      void until(() => fake.trial.state === 'testing').then(() => {
        fake.hangUpOn = /^\/api\/setup/;
        wifi.join = async () => {
          await until(() => fake.wifi.ssid !== '');
          throw new Error('no such network');
        };
      });
      return link;
    };
    const { scales } = await hub({ fakes: [fake], wifi });
    await scales.startSetup({ via: 'wifi', hotspot: fake.hotspot!, ssid: 'Brewery', password: '', name: '', code: fake.code });
    expect(await finished(scales)).toMatchObject({ state: 'done', boardId: fake.id });

    const other = new FakeScale({ mac: '02:42:48:00:00:44', networks: NETWORKS, logEveryMs: 3_600_000 });
    const lan = new FakeScale({ mac: '02:42:48:00:00:45', onNetwork: 'Brewery', networks: NETWORKS, logEveryMs: 3_600_000 });
    const second = await hub({ fakes: [other, lan] });
    for (const input of [
      { via: 'wifi' as const, hotspot: other.hotspot!, ssid: 'Brewery', password: '', name: '', code: other.code },
      { via: 'lan' as const, address: lan.address, name: '' },
    ]) {
      (input.via === 'wifi' ? other : lan).loseAnswers = 1;
      await second.scales.startSetup(input);
      expect(await finished(second.scales)).toMatchObject({ state: 'done' });
      second.scales.forget(second.scales.setupProgress()!.id);
    }

    // One that never had the request says so straight away, rather than that it couldn't join.
    const third = new FakeScale({ mac: '02:42:48:00:00:46', networks: NETWORKS, logEveryMs: 3_600_000 });
    await third.start();
    second.fakes.push(third);
    third.loseRequests = 1;
    await second.scales.startSetup({
      via: 'wifi',
      hotspot: third.hotspot!,
      ssid: 'Brewery',
      password: '',
      name: '',
      code: third.code,
    });
    expect(await finished(second.scales)).toMatchObject({ state: 'failed', error: 'unreachable' });
  }, 15_000);

  it("keeps a scale's setup code when it's flashed again without having answered, and its name when it's been reset", async () => {
    const { scales, usb, fakes } = await hub();
    const again = async (input: typeof usbSetup) => {
      await scales.startSetup(input);
      expect(await finished(scales)).toMatchObject({ state: 'done' });
      scales.forget(scales.setupProgress()!.id);
    };
    await again({ ...usbSetup, name: 'Cellar' });
    const { code } = fakes[0]!;
    const ask = usb.ask.bind(usb);
    usb.ask = async () => {
      usb.ask = ask;
      return new Map<string, string>();
    };
    await again(usbSetup);
    expect(fakes[0]!.code).toBe(code);
    fakes[0]!.factoryReset();
    await until(() => !fakes[0]!.down);
    await again(usbSetup);
    expect(scales.get(fakes[0]!.id)).toMatchObject({ name: 'Cellar' });
  });

  it("isn't stuck with a setup code that's no longer the scale's", async () => {
    const fake = new FakeScale({ networks: NETWORKS, logEveryMs: 3_600_000, autoPressMs: 100 });
    const { scales } = await hub({ fakes: [fake] });
    const viaWifi = { via: 'wifi' as const, hotspot: fake.hotspot!, ssid: 'Brewery', password: '', name: '' };
    const run = async (input: Parameters<ScaleService['startSetup']>[0]) => {
      await scales.startSetup(input);
      const p = await finished(scales);
      scales.forget(p.id);
      return p;
    };
    expect(await run({ ...viaWifi, code: fake.code })).toMatchObject({ state: 'done' });
    fake.factoryReset();
    fake.code = 'K7MPX2QRTA';
    await until(() => !fake.down);
    expect(await run(viaWifi)).toMatchObject({ state: 'failed', error: 'hotspot-failed' });
    expect(await run({ ...viaWifi, code: fake.code })).toMatchObject({ state: 'done' });

    // Another hub has it, with the scale slowed down by wrong codes: BOOT still works for someone who typed none.
    fake.token = 'another-hubs-key-0123456789';
    for (let i = 0; i < 3; i++) await run({ via: 'lan', address: fake.address, name: '', code: 'AAAAAAAAAA' });
    expect(await run({ via: 'lan', address: fake.address, name: '' })).toMatchObject({ state: 'done' });
  });

  it('leaves no relay token behind when the hub is restarted during a set-up', async () => {
    const fake = new FakeScale({ onNetwork: 'Brewery', networks: NETWORKS, logEveryMs: 3_600_000, autoPressMs: null });
    fake.token = 'another-hubs-key-0123456789';
    const { scales, tokens, service } = await hub({ fakes: [fake] });
    await scales.startSetup({ via: 'lan', address: fake.address, name: '' });
    await until(() => fake.waiting !== null);
    expect(tokens.list()).toHaveLength(1);
    service().load();
    expect(tokens.list()).toEqual([]);
  });

  it('lists a setup hotspot opened over USB, even of a scale it has', async () => {
    const fake = new FakeScale({ onNetwork: 'Brewery', networks: NETWORKS, logEveryMs: 3_600_000 });
    const { scales, usb } = await hub({ fakes: [fake] });
    await scales.startSetup({ via: 'lan', address: fake.address, name: '' });
    await finished(scales);
    await scales.discover();
    usb.plug(fake);
    const { ssid } = await scales.usbCommand({ command: 'hotspot', port: MockScaleUsb.PORT });
    await scales.scan(true);
    expect(scales.hotspots()).toMatchObject([{ ssid }]);
  });

  it("fetches a gap again if the scale didn't answer, even after the hub has started again", async () => {
    const fake = new FakeScale({ onNetwork: 'Brewery', networks: NETWORKS, logEveryMs: 3_600_000 });
    const { scales, store, service } = await hub({ fakes: [fake] });
    await scales.startSetup({ via: 'lan', address: fake.address, name: '' });
    await finished(scales);
    const id = scaleDeviceId(fake.id, 0);
    const t0 = Math.floor(Date.now() / 1000) - 3600;
    const log = (t: number) => fake.report('log', undefined, { interval: 60, records: [{ index: 0, t, g: 13_000 }] }, t);
    await log(t0);
    for (let i = 1; i <= 5; i++) fake.records[0]!.push([t0 + i * 60, 13_000 - i]);
    fake.eventLog.push({ index: 0, t: t0 + 120, name: 'leak', data: { rate_g_per_h: 60 } });
    fake.hangUpOn = /history/;
    await log(t0 + 360);
    await until(() => fake.reads.includes('/api/history'));
    await log(t0 + 420);
    expect(store.countReadings(id)).toBe(3);

    scales.stop();
    fake.hangUpOn = /events/;
    const again = service();
    again.load();
    again.start();
    cleanups.push(() => again.stop());
    await until(() => store.countReadings(id) === 8);
    expect(again.events(id)).toEqual([]);
    fake.hangUpOn = null;
    await until(() => again.events(id).length === 1);
    // Done: it isn't asked for again.
    await until(() => JSON.parse(store.listScaleBoardRows()[0]!.json).gaps.length === 0);
  });

  it("doesn't let a gap it can't fill hold up another platform's, or putting the scale's link right", async () => {
    const fake = new FakeScale({ onNetwork: 'Brewery', networks: NETWORKS, platforms: 2, logEveryMs: 3_600_000 });
    let later = 0;
    const { scales, store } = await hub({ fakes: [fake], now: () => Date.now() + later });
    await scales.startSetup({ via: 'lan', address: fake.address, name: '' });
    await finished(scales);
    const ids = [0, 1].map((i) => scaleDeviceId(fake.id, i));
    const t0 = Math.floor(Date.now() / 1000) - 3600;
    const log = (t: number) =>
      fake.report('log', undefined, { interval: 60, records: [0, 1].map((index) => ({ index, t, g: 13_000 })) }, t);
    await log(t0);
    for (const i of [0, 1]) fake.records[i]!.push([t0 + 60, 12_999], [t0 + 120, 12_998], [t0 + 180, 12_997]);
    fake.hangUpOn = /history\?scale=0/;
    await log(t0 + 240);
    await until(() => store.countReadings(ids[1]!) === 5);
    expect(store.countReadings(ids[0]!)).toBe(2);
    // Coming back again and again doesn't note it again.
    const gaps = () => (JSON.parse(store.listScaleBoardRows()[0]!.json) as { gaps: { index: number }[] }).gaps;
    for (let i = 0; i < 3; i++) {
      await fake.report('online', undefined, { reason: 'back' });
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(gaps().map((g) => g.index)).toEqual([0]);

    // The hub's address changes: the scale reports to nowhere until the hub notices, which it does by its silence.
    const link = fake.link.url;
    fake.link.url = 'http://127.0.0.1:9/api/scales/report';
    scales.start();
    for (let i = 0; i < 20 && fake.link.url !== link; i++) {
      later += 60_000;
      await new Promise((r) => setTimeout(r, 250));
    }
    expect(fake.link.url).toBe(link);
  }, 15_000);

  it('fills a short gap in a log kept every 10 seconds', async () => {
    const fake = new FakeScale({ onNetwork: 'Brewery', networks: NETWORKS, logEveryMs: 10_000 });
    const { scales, store } = await hub({ fakes: [fake] });
    await scales.startSetup({ via: 'lan', address: fake.address, name: '' });
    await finished(scales);
    const id = scaleDeviceId(fake.id, 0);
    const t0 = Math.floor(Date.now() / 1000) - 3600;
    const log = (t: number) => fake.report('log', undefined, { interval: 10, records: [{ index: 0, t, g: 13_000 }] }, t);
    await log(t0);
    for (let i = 1; i <= 5; i++) fake.records[0]!.push([t0 + i * 10, 13_000 - i]);
    await log(t0 + 60);
    await until(() => store.countReadings(id) >= 7);
  });

  it("doesn't fetch an archived platform's log over and over, and fills it in once it's back", async () => {
    const fake = new FakeScale({ onNetwork: 'Brewery', networks: NETWORKS, logEveryMs: 3_600_000 });
    const { pills, scales, store } = await hub({ fakes: [fake] });
    await scales.startSetup({ via: 'lan', address: fake.address, name: '' });
    await finished(scales);
    const id = scaleDeviceId(fake.id, 0);
    const t0 = Math.floor(Date.now() / 1000) - 3600;
    const log = async (t: number) => {
      fake.records[0]!.push([t, 13_000]);
      await fake.report('log', undefined, { interval: 60, records: [{ index: 0, t, g: 13_000 }] }, t);
    };
    await log(t0);
    pills.update(id, { archived: true });
    for (let i = 1; i <= 6; i++) await log(t0 + i * 60);
    await new Promise((r) => setTimeout(r, 200));
    expect(fake.reads.filter((p) => p === '/api/history')).toEqual([]);
    expect(store.countReadings(id)).toBe(1);

    pills.update(id, { archived: false });
    await log(t0 + 420);
    await until(() => store.countReadings(id) === 8);
  });

  it('only says what the newest reading was after a gap that takes several goes to fill', async () => {
    const fake = new FakeScale({ onNetwork: 'Brewery', networks: NETWORKS, logEveryMs: 3_600_000 });
    const { pills, scales, store } = await hub({ fakes: [fake] });
    await scales.startSetup({ via: 'lan', address: fake.address, name: '' });
    await finished(scales);
    const id = scaleDeviceId(fake.id, 0);
    const t0 = Math.floor(Date.now() / 1000) - 5 * 86_400;
    await fake.report('log', undefined, { interval: 60, records: [{ index: 0, t: t0, g: 13_000 }] }, t0);
    const said: number[] = [];
    pills.on('reading', (pillId: string, r: { ts: number }) => pillId === id && said.push(r.ts));
    for (let h = 1; h < 5 * 24; h++) fake.records[0]!.push([t0 + h * 3600, 13_000 - h]);
    await fake.report('online', undefined, { reason: 'boot' });
    await until(() => store.countReadings(id) === 5 * 24);
    expect(said).toEqual([(t0 + (5 * 24 - 1) * 3600) * 1000]);
  });

  it("puts a scale's clock right when it's wrong, and leaves out what it logged in the future", async () => {
    const fake = new FakeScale({ onNetwork: 'Brewery', networks: NETWORKS, logEveryMs: 3_600_000 });
    const { pills, scales } = await hub({ fakes: [fake] });
    await scales.startSetup({ via: 'lan', address: fake.address, name: '' });
    await finished(scales);
    const id = scaleDeviceId(fake.id, 0);
    // Set from a phone whose clock is two days ahead, with no internet for it to get the time from.
    fake.clockSource = 'browser';
    await fake.report('online', undefined, { reason: 'boot' });
    await until(() => fake.reads.includes('/api/settings'));
    await new Promise((r) => setTimeout(r, 100));
    fake.clockAhead = 2 * 86_400;
    await fake.tick();
    await until(() => Math.abs(fake.clockAhead) < 5);
    await fake.tick();
    await until(() => pills.get(id)?.live.latest != null);
    expect(pills.get(id)!.live.latest!.ts).toBeLessThan(Date.now() + 5000);
  });

  it('keeps an event it is sent twice once, even with no time on it', async () => {
    const fake = new FakeScale({ onNetwork: 'Brewery', networks: NETWORKS, logEveryMs: 3_600_000, noClock: true });
    const { app, scales } = await hub({ fakes: [fake], clockTrusted: () => false });
    await scales.startSetup({ via: 'lan', address: fake.address, name: '' });
    await finished(scales);
    const report = {
      method: 'POST' as const,
      url: '/api/scales/report',
      headers: { authorization: `Bearer ${fake.link.token}` },
      payload: { schema: 1, event: 'refill', id: `${fake.id}-3-7`, time: 0, device: { id: fake.id }, scale: 0, data: { added_g: 6000 } },
    };
    expect((await app.inject(report)).statusCode).toBe(200);
    await new Promise((r) => setTimeout(r, 20));
    // The answer got lost on the way, so it's sent again.
    expect((await app.inject(report)).statusCode).toBe(200);
    expect(scales.events(scaleDeviceId(fake.id, 0))).toHaveLength(1);
    // One that says which it is goes by that, whatever number its report has.
    const t = Math.floor(Date.now() / 1000);
    const other = { ...report.payload, event_id: `${fake.id}-0-${t}-refill`, time: t };
    expect((await app.inject({ ...report, payload: other })).statusCode).toBe(200);
    expect(scales.events(scaleDeviceId(fake.id, 0))).toHaveLength(2);
  });
  it('lets go of a scale when it is removed, with its platforms and its relay token', async () => {
    const fake = new FakeScale({ onNetwork: 'Brewery', networks: NETWORKS, platforms: 2, logEveryMs: 3_600_000 });
    const { app, pills, scales, tokens } = await hub({ fakes: [fake] });
    await scales.startSetup({ via: 'lan', address: fake.address, name: '' });
    await finished(scales);
    expect(pills.list()).toHaveLength(2);
    const res = await app.inject({ method: 'DELETE', url: `/api/scales/${fake.id}`, headers: owner });
    expect(res.statusCode).toBe(204);
    expect(fake.events).toContain('released');
    expect(fake.token).toBe('');
    expect(pills.list()).toEqual([]);
    expect(tokens.list()).toEqual([]);
    expect(scales.list()).toEqual([]);
  });
});

describe('kegs a scale keeps too', () => {
  const KEG = { kind: 'keg', name: 'KegLand 19 L', emptyG: 4800, capacityG: 19_190 };
  const MINI = { kind: 'keg', name: 'Mini', emptyG: 3200, capacityG: 9595 };

  /** A hub with a scale that has a keg on its second platform, and what the tests ask of both. */
  async function setup(opts: { before?: (fake: FakeScale) => void; kegs?: boolean; leftByPours?: boolean } = {}) {
    // The time is the test's: two kegs can't start in the same second.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 11, 1, 18) });
    cleanups.push(() => void vi.useRealTimers());
    const fake = new FakeScale({
      onNetwork: 'Brewery',
      networks: NETWORKS,
      platforms: 2,
      logEveryMs: 3_600_000,
      kegs: opts.kegs,
      leftByPours: opts.leftByPours,
    });
    opts.before?.(fake);
    const h = await hub({ fakes: [fake] });
    const id = scaleDeviceId(fake.id, 1);
    const adopt = async () => {
      await h.scales.startSetup({ via: 'lan', address: fake.address, name: '' });
      expect((await finished(h.scales)).state).toBe('done');
      await until(() => h.pills.platform(id)?.emptyG === fake.platforms[1]!.container);
    };
    await adopt();
    const call = async (method: 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) => {
      const res = await h.app.inject({ method, url, headers: owner, ...(payload ? { payload } : {}) });
      return { status: res.statusCode, body: res.body ? (res.json() as Keg & { error?: string }) : null };
    };
    const kegs = async (pillId = id) => (await h.app.inject({ url: `/api/kegs?pill=${pillId}` })).json<Keg[]>();
    return {
      ...h,
      fake,
      id,
      adopt,
      call,
      kegs,
      /** Some time later: the scale has reported since, if it could. */
      later: async (ms: number) => {
        vi.setSystemTime(Date.now() + ms);
        await fake.tick();
      },
      kegUp: (payload: object) => call('POST', '/api/kegs', { pillId: id, ...payload }),
      /** The scale reports (as it does every minute), and the hub sees to whatever that says. */
      report: async () => {
        await fake.tick();
        await new Promise((r) => setTimeout(r, 20));
        await h.scales.levelKegs(id);
      },
      /** Each keg as the hub and the scale have it, by name. */
      both: async () => ({
        hub: (await kegs()).map((k) => [k.name, k.container?.emptyG, k.endedAt === null ? 'on' : 'over']),
        scale: fake.kegs.list(1).map((k) => [k.name, k.vessel.container, k.ended === null ? 'on' : 'over']),
      }),
    };
  }
  const HOUR = 3_600_000;

  it('has a beer kegged up in either place in both, and what is changed, ended or deleted', async () => {
    const t = await setup();
    const pale = await t.kegUp({ name: 'Pale', style: 'APA', abv: 5.2, brewId: 'brew-1', container: KEG });
    expect(pale).toMatchObject({ status: 200, body: { name: 'Pale', container: KEG } });
    expect(pale.body).not.toHaveProperty('waiting');
    expect(t.fake.kegs.list(1)).toMatchObject([{ id: pale.body!.id, name: 'Pale', style: 'APA', abv: 5.2, type: 'KegLand 19 L' }]);
    // The scale is set up for it, and weighs what it did.
    expect(t.fake.platforms[1]).toMatchObject({ container: 4800, capacity: 19_190 });
    expect(t.fake.gross(1)).toBe(19_200);
    expect(pale.body!.startContents).toBe(14_400);

    // Another, on the scale's own page: it's on here too, and the first is over.
    await t.later(HOUR);
    const stout = t.fake.kegs.start({ scale: 1, name: 'Stout', empty_g: 3200, capacity_ml: 9500 }).keg;
    await t.report();
    expect((await t.both()).hub).toEqual([
      ['Stout', 3200, 'on'],
      ['Pale', 4800, 'over'],
    ]);
    expect(t.pills.get(t.id)).toMatchObject({ keg: { id: stout.id, name: 'Stout' }, scale: { emptyG: 3200 } });
    // The brew is only the hub's to know.
    expect((await t.kegs())[1]).toMatchObject({ brewId: 'brew-1' });

    // Changed there and here.
    t.fake.kegs.change({ id: stout.id, abv: 6 });
    await t.call('PATCH', `/api/kegs/${stout.id as string}`, { name: 'Dry stout' });
    expect((await t.kegs())[0]).toMatchObject({ name: 'Dry stout', abv: 6 });
    expect(t.fake.kegs.list(1)[0]).toMatchObject({ name: 'Dry stout', abv: 6 });
    // The keg on the platform is set up on the scale: that's the keg's too.
    expect((await t.call('PATCH', `/api/pills/${t.id}/scale`, { emptyG: 3300 })).status).toBe(200);
    expect((await t.kegs())[0]!.container).toMatchObject({ emptyG: 3300 });

    await t.later(HOUR);
    await t.call('POST', `/api/kegs/${stout.id as string}/end`, {});
    expect(t.fake.kegs.on.size).toBe(0);
    await t.call('DELETE', `/api/kegs/${pale.body!.id}`);
    expect(await t.both()).toEqual({ hub: [['Dry stout', 3300, 'over']], scale: [['Dry stout', 3300, 'over']] });
    t.fake.kegs.delete({ id: stout.id });
    await t.report();
    expect(await t.kegs()).toEqual([]);

    // Each was noticed once, when it happened.
    const events = t.scales.events(t.id).filter((e) => e.kind.startsWith('keg_'));
    expect(events.map((e) => [e.kind, e.data.name])).toEqual([
      ['keg_empty', 'Dry stout'],
      ['keg_up', 'Stout'],
      ['keg_empty', 'Pale'],
      ['keg_up', 'Pale'],
    ]);
  });

  it("gives the scale a beer kegged up while it was off once it's back, once", async () => {
    const t = await setup();
    await t.kegUp({ name: 'Pale', container: KEG });
    await t.later(HOUR);
    t.fake.down = true;
    const stout = await t.kegUp({ name: 'Stout', container: MINI });
    expect(stout).toMatchObject({ status: 200, body: { name: 'Stout', waiting: true, container: { emptyG: 3200 } } });
    expect(t.pills.get(t.id)).toMatchObject({ keg: { name: 'Stout' }, scale: { emptyG: 3200 }, keepsKegs: true });
    await t.later(HOUR);
    await t.call('PATCH', `/api/kegs/${stout.body!.id}`, { abv: 7 });
    expect(t.fake.kegs.list(1).map((k) => k.name)).toEqual(['Pale']);

    // It takes it, but its answer gets lost: asked again, there's still one.
    t.fake.down = false;
    t.fake.loseAnswers = 1;
    await t.report();
    await t.report();
    expect(t.fake.kegs.list(1).map((k) => [k.name, k.abv, k.ended === null])).toEqual([
      ['Stout', 7, true],
      ['Pale', null, false],
    ]);
    expect(t.fake.platforms[1]!.container).toBe(3200);
    const [now, before] = await t.kegs();
    expect(now).toMatchObject({ id: stout.body!.id, container: { emptyG: 3200 } });
    expect(now).not.toHaveProperty('waiting');
    expect(before).toMatchObject({ name: 'Pale', endedAt: stout.body!.keggedAt, container: { emptyG: 4800 } });
  });

  it("takes in the kegs a scale that's new to the hub has, with its readings since", async () => {
    let first = 0;
    const t = await setup({
      before: (fake) => {
        const day = 86_400;
        const now = Math.floor(Date.now() / 1000);
        fake.kegs.start({ scale: 1, name: 'Old ale', kegged: now - 9 * day });
        fake.kegs.start({ scale: 1, name: 'Bitter', style: 'Best', abv: 4, kegged: now - 2 * day, empty_g: 4300 });
        for (let h = 47; h > 0; h--) fake.records[1]!.push([now - h * 3600, 4300 + 10_000 + h * 10]);
        first = now - 47 * 3600;
      },
    });
    await until(() => t.pills.lastReadingAt(t.id) !== null);
    expect(await t.both()).toEqual({
      hub: [
        ['Bitter', 4300, 'on'],
        ['Old ale', 4200, 'over'],
      ],
      scale: [
        ['Bitter', 4300, 'on'],
        ['Old ale', 4200, 'over'],
      ],
    });
    expect(t.pills.get(t.id)).toMatchObject({ keg: { name: 'Bitter', style: 'Best', abv: 4 }, live: { firstReadingAt: first * 1000 } });
    // Taking it over again doesn't add them again.
    await t.adopt();
    await t.report();
    expect(await t.kegs()).toHaveLength(2);
  });

  it('counts a beer kegged up on both within a day as one, and keeps its brew', async () => {
    // The hub's from when the scale's firmware kept none, and the scale's since.
    const t = await setup({ kegs: false });
    const mine = await t.kegUp({ name: 'pale ale', style: 'APA', abv: 5.2, brewId: 'brew-1' });
    await t.later(HOUR);
    t.fake.hasKegs = true;
    const theirs = t.fake.kegs.start({ scale: 1, name: 'Pale Ale' }).keg;
    await t.report();
    await t.report();
    expect(await t.kegs()).toMatchObject([{ id: theirs.id, name: 'Pale Ale', style: 'APA', abv: 5.2, brewId: 'brew-1', endedAt: null }]);
    expect(t.fake.kegs.list(1)).toMatchObject([{ id: theirs.id, style: 'APA', abv: 5.2 }]);
    expect((await t.app.inject({ url: `/api/kegs/${mine.body!.id}` })).statusCode).toBe(404);
  });

  it('has the last one kegged up on, if they were different beers', async () => {
    const t = await setup({ kegs: false });
    await t.kegUp({ name: 'Mine' });
    await t.later(2 * HOUR);
    t.fake.hasKegs = true;
    t.fake.kegs.start({ scale: 1, name: 'Theirs', empty_g: 3000 });
    await t.report();
    await t.report();
    // The hub keeps the one the scale never had.
    expect(await t.both()).toEqual({
      hub: [
        ['Theirs', 3000, 'on'],
        ['Mine', 4200, 'over'],
      ],
      scale: [['Theirs', 3000, 'on']],
    });
    const [on, over] = await t.kegs();
    expect(over!.endedAt).toBe(on!.keggedAt);

    // The other way round, the scale's is over.
    t.fake.linkCut = true;
    await t.later(HOUR);
    t.fake.kegs.start({ scale: 1, name: 'Theirs again' });
    await t.later(HOUR);
    await t.kegUp({ name: 'Mine again' });
    await t.scales.levelKegs(t.id, { sure: true });
    expect((await t.both()).scale.map(([name, , on]) => [name, on])).toEqual([
      ['Mine again', 'on'],
      ['Theirs again', 'over'],
      ['Theirs', 'over'],
    ]);
    expect((await t.kegs()).map((k) => k.name)).toEqual(['Mine again', 'Theirs again', 'Theirs', 'Mine']);
  });

  it("keeps what each side changed while they were apart, and the scale's where both changed the same", async () => {
    const t = await setup();
    const { body } = await t.kegUp({ name: 'Pale', style: 'APA', container: KEG });
    const { id } = body!;
    await t.later(HOUR);
    t.fake.down = true;
    await t.call('PATCH', `/api/kegs/${id}`, { style: 'Hub style', name: 'Hub name' });
    t.fake.kegs.change({ id, name: 'Scale name', abv: 4.5 });
    t.fake.down = false;
    await t.report();
    for (const k of [(await t.kegs())[0], t.fake.kegs.list(1)[0]])
      expect(k).toMatchObject({ name: 'Scale name', style: 'Hub style', abv: 4.5 });
  });

  it("keeps its kegs when the scale loses them, and gives it back the one that's on", async () => {
    const t = await setup();
    await t.kegUp({ name: 'Pale', container: KEG });
    await t.later(HOUR);
    const { body } = await t.kegUp({ name: 'Stout', container: MINI });
    await t.later(HOUR);
    t.fake.kegs.forget();
    await t.report();
    expect(await t.both()).toEqual({
      hub: [
        ['Stout', 3200, 'on'],
        ['Pale', 4800, 'over'],
      ],
      scale: [['Stout', 3200, 'on']],
    });
    expect(t.fake.kegs.list(1)[0]!.id).toBe(body!.id);
  });

  it("keeps what went in when the scale's log starts after it was full", async () => {
    const t = await setup();
    const { body } = await t.kegUp({ name: 'Pale', container: KEG });
    expect(body!.startContents).toBe(14_400);
    await t.later(HOUR);
    t.fake.platforms[1]!.contents -= 4000;
    t.fake.kegs.forget();
    for (const r of t.fake.records) r.length = 0;
    await t.report();
    await t.report();
    expect(t.fake.kegs.list(1)[0]!.startGross).toBe(15_200);
    expect((await t.kegs())[0]!.startContents).toBe(14_400);
    // Said to have been kegged up since, it's worked out again.
    await t.later(HOUR);
    await t.call('PATCH', `/api/kegs/${body!.id}`, { keggedAt: Date.now() - HOUR / 2 });
    await t.report();
    expect((await t.kegs())[0]!.startContents).toBe(10_400);
  });

  it.each([
    ['the hub', 0],
    ['the internet, a little behind', 30],
  ])('puts right kegs from when the clock of the scale was ahead, once it has the time from %s', async (_from, behind) => {
    const t = await setup();
    await t.scales.levelKegs(t.id, { sure: true });
    t.fake.clockSource = 'browser';
    t.fake.clockAhead = 7200;
    t.fake.linkCut = true;
    t.fake.kegs.start({ scale: 1, name: 'Pale' });
    await t.later(60_000);
    const { keg } = t.fake.kegs.start({ scale: 1, name: 'Stout' });
    await t.later(60_000);
    expect(keg.kegged).toBeGreaterThan(Date.now() / 1000 + 7000);
    if (behind) Object.assign(t.fake, { clockSource: 'ntp', clockAhead: -behind });
    t.fake.linkCut = false;
    await t.report();
    await until(() => t.fake.clockAhead <= 0);
    await t.report();
    await t.report();
    const latest = () => Math.max(...t.fake.kegs.list(1).flatMap((k) => [k.kegged, k.ended ?? 0]));
    expect(latest()).toBeLessThanOrEqual(Date.now() / 1000 - behind);
    for (const k of await t.kegs()) expect(Math.max(k.keggedAt, k.endedAt ?? 0)).toBeLessThanOrEqual(Date.now());
    await t.later(60_000);
    expect((await t.call('PATCH', `/api/kegs/${keg.id as string}`, { name: 'Dry stout' })).status).toBe(200);
    expect((await t.kegUp({ name: 'Next' })).status).toBe(200);
    expect((await t.both()).scale.map(([name, , state]) => [name, state]).sort()).toEqual([
      ['Dry stout', 'over'],
      ['Next', 'on'],
      ['Pale', 'over'],
    ]);
  });

  it("adds a platform that's switched on at the scale with the keg that's on it, and what it has weighed since", async () => {
    const t = await setup();
    const now = Math.floor(Date.now() / 1000);
    const third = scaleDeviceId(t.fake.id, 2);
    Object.assign(t.fake.platforms[2]!, { enabled: true, kind: 'keg', container: 4800, capacity: 19_190, contents: 15_000 });
    for (let i = 60; i > 0; i--) t.fake.records[2]!.push([now - i * 60, 19_800]);
    t.fake.kegs.start({ scale: 2, name: 'Porter', kegged: now - 3600 });
    t.fake.cfg++;
    await t.fake.tick();
    await until(() => t.pills.get(third)?.keg?.name === 'Porter');
    await until(() => (t.pills.lastReadingAt(third) ?? 0) > 0 && t.store.countReadings(third) >= 50);
  });

  it("doesn't delete everyone's types of keg when a scale is reset and an old backup put back on it", async () => {
    const t = await setup();
    await t.kegUp({ name: 'Pale', container: KEG });
    const add = (name: string) => t.call('POST', '/api/keg-types', { name, capacityL: 19, emptyG: 4300 });
    await add('Corny');
    await until(() => t.fake.kegs.types.length === 1);
    const backup = structuredClone(t.fake.kegs.types);
    await add('Sixtel');
    await until(() => t.fake.kegs.types.length === 2);
    t.fake.kegs.forget();
    t.fake.kegs.types = backup;
    t.fake.cfg++;
    await t.fake.report('online', undefined, { reason: 'boot' });
    await until(() => t.fake.kegs.types.length === 2);
    const own = (await t.app.inject({ url: '/api/keg-types' })).json<KegType[]>().filter((x) => !x.builtIn);
    expect(own.map((x) => x.name).sort()).toEqual(['Corny', 'Sixtel']);
  });

  it('takes a type of keg changed or deleted at a scale just before its first keg', async () => {
    const t = await setup();
    for (const name of ['Corny', 'Mini']) await t.call('POST', '/api/keg-types', { name, capacityL: 19, emptyG: 4300 });
    await until(() => t.fake.kegs.types.length === 2);
    await t.scales.levelKegs(t.id, { sure: true });
    const [corny, mini] = ['Corny', 'Mini'].map((name) => t.fake.kegs.types.find((x) => x.name === name)!.id);
    t.fake.kegs.saveType({ id: corny, name: 'Corny', kind: 'keg', empty_g: 4550, capacity_ml: 19_000 });
    t.fake.kegs.deleteType({ id: mini });
    t.fake.kegs.start({ scale: 1, name: 'First' });
    t.fake.cfg++;
    await t.report();
    await t.report();
    const own = (await t.app.inject({ url: '/api/keg-types' })).json<KegType[]>().filter((x) => !x.builtIn);
    expect(own.map((x) => [x.name, x.emptyG])).toEqual([['Corny', 4550]]);
    expect(t.fake.kegs.types.map((x) => [x.name, x.empty])).toEqual([['Corny', 4550]]);
  });

  it('keeps an old keg the scale made room for', async () => {
    const t = await setup({
      before: (fake) => {
        const now = Math.floor(Date.now() / 1000);
        for (let i = 101; i > 0; i--) fake.kegs.start({ scale: 1, name: `Beer ${102 - i}`, kegged: now - i * 86_400 });
      },
    });
    expect(await t.kegs()).toHaveLength(101);
    const { body } = await t.kegUp({ name: 'One more' });
    expect(body).toMatchObject({ name: 'One more' });
    expect(t.fake.kegs.list(1)).toHaveLength(101);
    const kegs = await t.kegs();
    expect([kegs.length, kegs.at(-1)!.name]).toEqual([102, 'Beer 1']);
  });

  it('ends a beer on the scale before it is set up for another keg, so both keep what it was in', async () => {
    const t = await setup();
    await t.kegUp({ name: 'Pale', container: KEG });
    await t.later(HOUR);
    expect((await t.call('PATCH', `/api/pills/${t.id}/scale`, { emptyG: 3200, endKeg: true })).status).toBe(200);
    expect(await t.both()).toEqual({ hub: [['Pale', 4800, 'over']], scale: [['Pale', 4800, 'over']] });
    expect(t.fake.platforms[1]!.container).toBe(3200);
    expect(t.pills.platform(t.id)?.emptyG).toBe(3200);

    // If the scale can't be told, nothing has changed.
    await t.kegUp({ name: 'Stout' });
    await t.later(HOUR);
    t.fake.down = true;
    expect((await t.call('PATCH', `/api/pills/${t.id}/scale`, { emptyG: 5000, endKeg: true })).status).toBe(502);
    expect(t.pills.get(t.id)).toMatchObject({ keg: { name: 'Stout' }, scale: { emptyG: 3200 } });
  });

  it("says when the scale won't have a change, and goes by the scale", async () => {
    const t = await setup();
    const { body: pale } = await t.kegUp({ name: 'Pale' });
    await t.later(HOUR);
    const { body: stout } = await t.kegUp({ name: 'Stout' });
    await t.later(HOUR);
    const res = await t.call('PATCH', `/api/kegs/${stout!.id}`, { name: 'Dry stout', keggedAt: pale!.keggedAt + 60_000 });
    expect(res).toMatchObject({ status: 409, body: { error: expect.stringContaining('Pale was on the platform then') } });
    expect((await t.kegs())[0]).toMatchObject({ name: 'Stout', keggedAt: stout!.keggedAt });
  });

  it('keeps a beer with its brew when the scale had another on by then', async () => {
    const t = await setup();
    t.fake.down = true;
    await t.later(HOUR);
    const { body } = await t.kegUp({ name: 'Pale', brewId: 'brew-1', container: KEG });
    await t.later(HOUR);
    t.fake.kegs.start({ scale: 1, name: 'Theirs', empty_g: 3000 });
    await t.later(HOUR);
    await t.call('POST', `/api/kegs/${body!.id}/end`, {});
    t.fake.down = false;
    await t.report();
    await t.report();
    expect(await t.both()).toEqual({
      hub: [
        ['Theirs', 3000, 'on'],
        ['Pale', 4800, 'over'],
      ],
      scale: [['Theirs', 3000, 'on']],
    });
    expect((await t.kegs())[1]).toMatchObject({ id: body!.id, brewId: 'brew-1' });
    expect((await t.kegs())[1]).not.toHaveProperty('waiting');

    // One still on in the hub was over when the scale's was on, though that's over too by now. It keeps what it was in.
    await t.later(48 * HOUR);
    t.fake.down = true;
    const next = await t.kegUp({ name: 'Stout', container: KEG });
    await t.later(HOUR);
    const theirs = t.fake.kegs.start({ scale: 1, name: 'Also theirs', empty_g: 3000 }).keg;
    await t.later(HOUR);
    t.fake.kegs.end({ id: theirs.id });
    t.fake.down = false;
    await t.report();
    await t.report();
    const stout = (await t.kegs()).find((k) => k.id === next.body!.id)!;
    expect(stout).toMatchObject({ endedAt: Number(theirs.kegged) * 1000, container: { emptyG: 4800 } });
    expect(stout).not.toHaveProperty('waiting');
  });

  it('has a beer wait for its platform when the scale was reset, rather than calling it something else', async () => {
    const t = await setup();
    const { body } = await t.kegUp({ name: 'Pale', container: KEG });
    await t.later(HOUR);
    await t.report();
    // As a reset leaves it: off, and for a cylinder.
    t.fake.kegs.forget();
    Object.assign(t.fake.platforms[1]!, { enabled: false, kind: 'co2', container: 0, capacity: 0 });
    t.fake.cfg++;
    await t.report();
    expect(t.fake.kegs.list()).toEqual([]);
    expect((await t.kegs())[0]).toMatchObject({ endedAt: null, waiting: true, container: { emptyG: 4800 } });
    t.fake.platforms[1]!.enabled = true;
    t.fake.cfg++;
    await t.report();
    await until(() => t.pills.platform(t.id)?.container === 'co2');
    expect(t.fake.kegs.list()).toEqual([]);
    expect((await t.kegs())[0]).toMatchObject({ endedAt: null, waiting: true, container: { kind: 'keg', emptyG: 4800 } });
    // Nothing to give it until that changes: it isn't asked every time it reports.
    const asked = vi.spyOn(ScaleClient.prototype, 'kegs');
    await t.fake.tick();
    await new Promise((r) => setTimeout(r, 30));
    expect(asked).not.toHaveBeenCalled();
    asked.mockRestore();

    expect((await t.call('PATCH', `/api/pills/${t.id}/scale`, { container: 'keg' })).status).toBe(200);
    expect(t.fake.kegs.list(1)).toMatchObject([{ id: body!.id, name: 'Pale', kind: 'keg', vessel: { container: 4800 } }]);
    expect((await t.kegs())[0]).not.toHaveProperty('waiting');
    expect(t.pills.platform(t.id)).toMatchObject({ container: 'keg', emptyG: 4800 });
  });

  it("doesn't have a beer started as a cylinder when its platform is changed at that very moment", async () => {
    const t = await setup();
    t.fake.down = true;
    await t.kegUp({ name: 'Pale', container: KEG });
    t.fake.down = false;
    const start = vi.spyOn(ScaleClient.prototype, 'startKeg').mockImplementationOnce(function (this: ScaleClient, body) {
      t.fake.platforms[1]!.kind = 'co2';
      t.fake.cfg++;
      start.mockRestore();
      return this.startKeg(body);
    });
    await t.report();
    await t.report();
    expect(t.fake.kegs.list(1)).toEqual([]);
    expect((await t.kegs())[0]).toMatchObject({ name: 'Pale', endedAt: null, waiting: true, container: { kind: 'keg', emptyG: 4800 } });
  });

  it("follows a platform that's made one for a keg on the scale and kegged up at once", async () => {
    const t = await setup();
    const co2 = scaleDeviceId(t.fake.id, 0);
    expect(t.pills.platform(co2)).toMatchObject({ container: 'co2' });
    t.fake.platforms[0]!.kind = 'keg';
    t.fake.cfg++;
    t.fake.kegs.start({ scale: 0, name: 'Pale', empty_g: 3000, capacity_ml: 9500 });
    await t.report();
    await until(() => t.pills.platform(co2)?.container === 'keg');
    expect(t.pills.platform(co2)).toMatchObject({ emptyG: 3000 });
    expect(t.pills.get(co2)).toMatchObject({ keg: { name: 'Pale' } });
  });

  it("keeps what a beer was in when the next went on while the scale's firmware kept no kegs", async () => {
    const t = await setup();
    await t.kegUp({ name: 'Pale', container: KEG });
    await t.later(HOUR);
    // Back on firmware from before, which knows nothing of the keg it has on.
    t.fake.hasKegs = false;
    await t.report();
    const on = t.fake.kegs.on.get(1)!;
    t.fake.kegs.on.delete(1);
    await t.kegUp({ name: 'Stout', container: MINI });
    await t.later(HOUR);
    // Forward again: the keg it had on goes by the platform's settings.
    t.fake.hasKegs = true;
    t.fake.kegs.on.set(1, on);
    t.fake.kegs.settingsChanged();
    await t.report();
    await t.report();
    const both = [
      ['Stout', 3200, 'on'],
      ['Pale', 4800, 'over'],
    ];
    expect(await t.both()).toEqual({ hub: both, scale: both });
  });

  it('keeps it too when the platform was set up for another keg then, and nothing has been kegged up in that yet', async () => {
    const t = await setup();
    await t.kegUp({ name: 'Pale', container: KEG });
    await t.later(HOUR);
    t.fake.hasKegs = false;
    await t.report();
    const on = t.fake.kegs.on.get(1)!;
    t.fake.kegs.on.delete(1);
    expect((await t.call('PATCH', `/api/pills/${t.id}/scale`, { emptyG: 3200, endKeg: true })).status).toBe(200);
    await t.later(HOUR);
    t.fake.hasKegs = true;
    t.fake.kegs.on.set(1, on);
    t.fake.kegs.settingsChanged();
    await t.report();
    await t.report();
    expect(await t.both()).toEqual({ hub: [['Pale', 4800, 'over']], scale: [['Pale', 4800, 'over']] });
    // And the platform is as it was set up for the next one.
    expect(t.fake.platforms[1]!.container).toBe(3200);
    expect(t.pills.platform(t.id)?.emptyG).toBe(3200);
  });

  it("goes by what's typed for a platform the beer was waiting for", async () => {
    const reset = async () => {
      const t = await setup();
      const { body } = await t.kegUp({ name: 'Pale', container: KEG });
      await t.later(HOUR);
      await t.report();
      t.fake.kegs.forget();
      Object.assign(t.fake.platforms[1]!, { kind: 'co2', container: 5100, capacity: 0 });
      t.fake.cfg++;
      await t.report();
      await until(() => t.pills.platform(t.id)?.container === 'co2');
      return { ...t, pale: body!.id };
    };
    // It's that beer's keg, which weighs something else.
    const t = await reset();
    // Changing what it's in meanwhile leaves the platform as the scale has it.
    await t.call('PATCH', `/api/kegs/${t.pale}`, { container: MINI });
    expect(t.pills.platform(t.id)).toMatchObject({ container: 'co2', emptyG: 5100 });
    expect((await t.call('PATCH', `/api/pills/${t.id}/scale`, { container: 'keg', emptyG: 4650, capacityG: 18_000 })).status).toBe(200);
    expect(t.fake.platforms[1]).toMatchObject({ kind: 'keg', container: 4650, capacity: 18_000 });
    expect(await t.both()).toEqual({ hub: [['Pale', 4650, 'on']], scale: [['Pale', 4650, 'on']] });

    // Another keg: the beer is over, as it was, and the platform is what was typed.
    const u = await reset();
    const next = { container: 'keg', emptyG: 3200, capacityG: 9595, endKeg: true };
    expect((await u.call('PATCH', `/api/pills/${u.id}/scale`, next)).status).toBe(200);
    expect(u.fake.platforms[1]).toMatchObject({ kind: 'keg', container: 3200 });
    expect(await u.both()).toEqual({ hub: [['Pale', 4800, 'over']], scale: [] });
    expect((await u.kegs())[0]).not.toHaveProperty('waiting');
  });

  it("won't put a beer back on when another has been since", async () => {
    const t = await setup();
    const { body } = await t.kegUp({ name: 'Pale', container: KEG });
    await t.later(HOUR);
    const { body: stout } = await t.kegUp({ name: 'Stout', container: MINI });
    await t.later(HOUR);
    await t.call('POST', `/api/kegs/${stout!.id}/end`, {});
    expect((await t.call('PATCH', `/api/kegs/${body!.id}`, { endedAt: null })).status).toBe(409);
    expect((await t.kegs()).map((k) => k.endedAt === null)).toEqual([false, false]);
    // Kegged up by mistake: without that one it can be.
    await t.call('DELETE', `/api/kegs/${stout!.id}`);
    const again = { endedAt: null, keggedAt: body!.keggedAt - HOUR };
    expect((await t.call('PATCH', `/api/kegs/${body!.id}`, again)).status).toBe(200);
    expect(await t.both()).toEqual({ hub: [['Pale', 4800, 'on']], scale: [['Pale', 4800, 'on']] });
    expect(t.fake.platforms[1]!.container).toBe(4800);
  });

  it('gives the scale what it will take of what was changed while it was off', async () => {
    const t = await setup();
    const { body: one } = await t.kegUp({ name: 'One' });
    await t.later(4 * HOUR);
    const { body: two } = await t.kegUp({ name: 'Two' });
    await t.later(HOUR);
    t.fake.down = true;
    // The change over was two hours sooner: each time is only free once the other keg's has been changed.
    const at = two!.keggedAt - 2 * HOUR;
    await t.call('PATCH', `/api/kegs/${one!.id}`, { endedAt: at });
    await t.call('PATCH', `/api/kegs/${two!.id}`, { keggedAt: at, style: 'Stout', abv: 6 });
    t.fake.down = false;
    await t.report();
    for (const list of [t.fake.kegs.list(1), (await t.kegs()).map((k) => ({ ...k, kegged: k.keggedAt / 1000 }))])
      expect(list[0]).toMatchObject({ name: 'Two', style: 'Stout', abv: 6, kegged: at / 1000 });

    // A time it can't have doesn't take the rest with it.
    t.fake.down = true;
    await t.call('PATCH', `/api/kegs/${two!.id}`, { keggedAt: one!.keggedAt + HOUR, abv: 6.5, name: 'Two again' });
    t.fake.down = false;
    await t.report();
    await t.report();
    for (const list of [t.fake.kegs.list(1), (await t.kegs()).map((k) => ({ ...k, kegged: k.keggedAt / 1000 }))])
      expect(list[0]).toMatchObject({ name: 'Two again', abv: 6.5, kegged: at / 1000 });
  });

  it('loses nothing to a scale short of memory, whose answers stop half way', async () => {
    const fake = new FakeScale({ onNetwork: 'Brewery', networks: NETWORKS, platforms: 2, logEveryMs: 3_600_000 });
    const { app, pills, scales } = await hub({ fakes: [fake] });
    await scales.startSetup({ via: 'lan', address: fake.address, name: '' });
    await finished(scales);
    const id = scaleDeviceId(fake.id, 1);
    const up = async (name: string, ago: number) =>
      app.inject({ method: 'POST', url: '/api/kegs', headers: owner, payload: { pillId: id, name, keggedAt: Date.now() - ago } });
    expect((await up('Pale', 60_000)).statusCode).toBe(200);
    const names = async () => (await app.inject({ url: `/api/kegs?pill=${id}` })).json<{ name: string }[]>().map((k) => k.name);
    await until(() => fake.kegs.list(-1).length === 1);
    await scales.levelKegs(id, { sure: true });

    fake.cutShort = /^GET .*(kegs|settings|history)/;
    fake.cfg++;
    await fake.report('online', undefined, { reason: 'boot' });
    await until(() => scales.get(fake.id)?.error === 'its answer was cut short');
    expect(await names()).toEqual(['Pale']);
    expect(pills.get(id)!.scale).toMatchObject({ emptyG: 4200 });

    // A change it made, though its answer didn't all come, is no failure.
    fake.cutShort = /^POST /;
    const patch = await app.inject({ method: 'PATCH', url: `/api/pills/${id}/scale`, headers: owner, payload: { lowPct: 25 } });
    expect(patch.statusCode).toBe(200);
    expect(fake.platforms[1]!.low).toBe(25);
    expect(pills.get(id)!.scale).toMatchObject({ lowPct: 25 });
    const tare = await app.inject({ method: 'POST', url: `/api/pills/${id}/scale/op`, headers: owner, payload: { op: 'tare' } });
    expect(tare.statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `/api/scales/${fake.id}/identify`, headers: owner })).statusCode).toBeLessThan(300);
    expect((await up('Next', 0)).statusCode).toBeLessThan(300);
    fake.cutShort = null;
    await scales.levelKegs(id, { sure: true });
    expect(await names()).toEqual(['Next', 'Pale']);
    expect(fake.kegs.list(1).map((k) => k.name)).toEqual(['Next', 'Pale']);
  });

  it('tells a keg the scale made room by from one that was deleted there', async () => {
    const t = await setup({
      before: (fake) => {
        const now = Math.floor(Date.now() / 1000);
        for (let i = 101; i > 0; i--) fake.kegs.start({ scale: 1, name: `Beer ${102 - i}`, kegged: now - i * 86_400 });
      },
    });
    t.fake.linkCut = true;
    await t.later(HOUR);
    t.fake.kegs.start({ scale: 1, name: 'One more' });
    t.fake.kegs.delete({ id: t.fake.kegs.list(1).find((k) => k.name === 'Beer 50')!.id });
    t.fake.linkCut = false;
    await t.report();
    const names = (await t.kegs()).map((k) => k.name);
    expect(names).toContain('Beer 1');
    expect(names).not.toContain('Beer 50');

    // Even if it's back to as many as it had: one more by mistake, and the one before put back on.
    const has = () => new Set(t.fake.kegs.list(1).map((k) => k.name));
    const before = has();
    t.fake.linkCut = true;
    await t.later(HOUR);
    const last = t.fake.kegs.on.get(1)!.id;
    t.fake.kegs.start({ scale: 1, name: 'Oops' });
    await t.later(HOUR);
    t.fake.kegs.start({ scale: 1, name: 'Oops again' });
    for (const k of t.fake.kegs.list(1).filter((x) => x.name.startsWith('Oops'))) t.fake.kegs.delete({ id: k.id });
    t.fake.kegs.change({ id: last, ended: null });
    t.fake.linkCut = false;
    const evicted = [...before].filter((name) => !has().has(name));
    expect(evicted.length).toBeGreaterThan(0);
    await t.report();
    expect((await t.kegs()).map((k) => k.name)).toEqual(expect.arrayContaining(evicted));
  });

  it("doesn't bring back what was deleted here when the scale is added again", async () => {
    const t = await setup();
    const { body: pale } = await t.kegUp({ name: 'Pale' });
    await t.later(HOUR);
    await t.kegUp({ name: 'Stout' });
    const type = await t.call('POST', '/api/keg-types', { name: 'Sixtel', capacityL: 19.5, emptyG: 6000 });
    await until(() => t.fake.kegs.types.length === 1);
    await t.report();
    t.fake.down = true;
    await t.call('DELETE', `/api/kegs/${pale!.id}`);
    await t.call('DELETE', `/api/keg-types/${type.body!.id}`);
    t.fake.down = false;
    await t.adopt();
    await t.report();
    await until(() => t.fake.kegs.types.length === 0);
    expect((await t.both()).hub.map(([name]) => name)).toEqual(['Stout']);
    expect((await t.both()).scale.map(([name]) => name)).toEqual(['Stout']);
    expect((await t.app.inject({ url: '/api/keg-types' })).json<KegType[]>().filter((x) => !x.builtIn)).toEqual([]);
  });

  it("keeps a change to a type the scale won't have, or that was made while it was being told of another", async () => {
    const t = await setup();
    const own = async () =>
      (await t.app.inject({ url: '/api/keg-types' }))
        .json<KegType[]>()
        .filter((x) => !x.builtIn)
        .map((x) => [x.name, x.emptyG]);
    const theirs = () => t.fake.kegs.types.map((x) => [x.name, x.empty]).sort();
    const { body: a } = await t.call('POST', '/api/keg-types', { name: 'A', capacityL: 10, emptyG: 1000 });
    await until(() => theirs().length === 1);
    const save = vi.spyOn(ScaleClient.prototype, 'saveKegType').mockImplementationOnce(async function (this: ScaleClient, body) {
      await t.call('PATCH', `/api/keg-types/${a!.id}`, { emptyG: 1100 });
      save.mockRestore();
      return this.saveKegType(body);
    });
    await t.call('POST', '/api/keg-types', { name: 'B', capacityL: 10, emptyG: 2000 });
    await until(() => String(theirs()) === 'A,1100,B,2000');
    await t.report();
    expect(await own()).toEqual([
      ['A', 1100],
      ['B', 2000],
    ]);
    // A name the scale has for another one.
    t.fake.kegs.saveType({ name: 'C', kind: 'keg', empty_g: 3000, capacity_ml: 9000 });
    t.fake.down = true;
    await t.call('PATCH', `/api/keg-types/${a!.id}`, { name: 'C', emptyG: 1200 });
    t.fake.down = false;
    t.fake.cfg++;
    await t.report();
    await t.report();
    expect(await own()).toContainEqual(['C', 1200]);
  });

  it("leaves a type the hub can't have to the scale", async () => {
    const t = await setup();
    t.fake.kegs.saveType({ name: 'Sample bottle', kind: 'keg', empty_g: 20, capacity_ml: 50 });
    for (let i = 0; i < 3; i++) {
      t.fake.cfg++;
      await t.report();
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(t.fake.kegs.types.map((x) => x.name)).toEqual(['Sample bottle']);
    expect((await t.app.inject({ url: '/api/keg-types' })).json<KegType[]>().filter((x) => !x.builtIn)).toEqual([]);
  });

  it('passes a type added on one scale on to the others', async () => {
    const t = await setup();
    const other = new FakeScale({ mac: '02:42:48:00:00:77', onNetwork: 'Brewery', networks: NETWORKS, logEveryMs: 3_600_000 });
    await other.start();
    cleanups.push(() => other.stop());
    await t.scales.startSetup({ via: 'lan', address: other.address, name: 'Other' });
    expect((await finished(t.scales)).state).toBe('done');
    await until(() => other.settingsJson().link.url !== '');
    other.kegs.saveType({ name: 'Corny', kind: 'keg', empty_g: 4300, capacity_ml: 19_000 });
    other.cfg++;
    await other.tick();
    await until(() => t.fake.kegs.types.some((x) => x.name === 'Corny'));
  });

  it('shares types of keg, and the hub keeps the ones the scale has no room or weight for', async () => {
    const t = await setup({
      before: (fake) => {
        fake.kegs.saveType({ name: 'Corny', kind: 'keg', empty_g: 4300, capacity_ml: 19_000 });
        fake.kegs.saveType({ name: 'mini', kind: 'keg', empty_g: 900, capacity_ml: 5000 });
      },
    });
    const own = async () =>
      (await t.app.inject({ url: '/api/keg-types' }))
        .json<KegType[]>()
        .filter((x) => !x.builtIn)
        .map((x) => [x.name, x.capacityL ?? x.capacityG, x.emptyG]);
    const theirs = () => t.fake.kegs.types.map((x) => [x.name, x.holds, x.empty]).sort();
    await until(() => theirs().length === 2);
    await until(() => t.scales.get(t.fake.id) !== null);
    expect(await own()).toEqual([
      ['Corny', 19, 4300],
      ['mini', 5, 900],
    ]);
    await t.call('POST', '/api/keg-types', { name: 'Sixtel', capacityL: 19.5, emptyG: 6000 });
    await t.call('POST', '/api/keg-types', { name: 'Not weighed', capacityL: 10 });
    await until(() => theirs().length === 3);
    expect(theirs()).toEqual([
      ['Corny', 19_000, 4300],
      ['Sixtel', 19_500, 6000],
      ['mini', 5000, 900],
    ]);
    // Deleted there, it's gone here.
    t.fake.kegs.deleteType({ id: t.fake.kegs.types.find((x) => x.name === 'mini')!.id });
    t.fake.cfg++;
    await t.fake.tick();
    for (let i = 0; i < 100 && (await own()).length !== 3; i++) await new Promise((r) => setTimeout(r, 20));
    expect((await own()).map(([name]) => name)).toEqual(['Corny', 'Not weighed', 'Sixtel']);
  });

  it('always ends up with the same kegs on both, whatever happened on each while they were apart', async () => {
    const t = await setup();
    let seed = 20261223;
    const rnd = (n: number) => (seed = (seed * 48_271) % 2_147_483_647) % n;
    const pick = <T>(list: readonly T[]): T | undefined => list[rnd(Math.max(1, list.length))];
    const names = ['Pale', 'Stout', 'IPA', 'Bitter', 'Porter', 'Saison'];
    const quiet = (run: () => unknown) => {
      try {
        run();
      } catch {
        // The scale turned it down, as it would someone at its page.
      }
    };
    let n = 0;
    // Every keg there has been, and the ones someone has deleted.
    const been = new Map<string, string>();
    const deleted = new Set<string>();
    for (let round = 0; round < 40; round++) {
      t.fake.down = rnd(3) > 0;
      for (let i = rnd(5); i >= 0; i--) {
        await t.later((1 + rnd(40)) * HOUR);
        const name = `${pick(names)!} ${++n}`;
        const empty = 3000 + rnd(5) * 400;
        const mine = pick(await t.kegs());
        const theirs = pick(t.fake.kegs.list(1));
        const s = Math.floor(Date.now() / 1000);
        switch (rnd(9)) {
          case 0:
          case 1:
            await t.kegUp({ name, container: { ...KEG, emptyG: empty } });
            break;
          case 2:
          case 3:
            quiet(() => t.fake.kegs.start({ scale: 1, name, empty_g: empty, kegged: s - rnd(20) * 3600 }));
            break;
          case 4:
            if (mine)
              await t.call('PATCH', `/api/kegs/${mine.id}`, rnd(2) ? { name } : { abv: rnd(9), container: { ...KEG, emptyG: empty } });
            break;
          case 5:
            if (theirs) quiet(() => t.fake.kegs.change(rnd(2) ? { id: theirs.id, name } : { id: theirs.id, abv: rnd(9), empty_g: empty }));
            break;
          case 6:
            if (mine && mine.endedAt === null) await t.call('POST', `/api/kegs/${mine.id}/end`, {});
            break;
          case 7:
            quiet(() => t.fake.kegs.end({ id: theirs?.id }));
            break;
          default:
            if (rnd(2) && mine) {
              await t.call('DELETE', `/api/kegs/${mine.id}`);
              deleted.add(mine.id);
            } else if (theirs) {
              t.fake.kegs.delete({ id: theirs.id });
              deleted.add(theirs.id);
            }
        }
        for (const k of [...(await t.kegs()), ...t.fake.kegs.list(1)]) been.set(k.id, k.name);
      }
      t.fake.down = false;
      await t.report();
      await t.report();
      const hubs = new Map((await t.kegs()).map((k) => [k.id, k]));
      const say = `round ${round}`;
      for (const [id, name] of been) expect(hubs.has(id), `${say}: ${name} is still there`).toBe(!deleted.has(id));
      for (const k of t.fake.kegs.list(1)) {
        const mine = hubs.get(k.id)!;
        expect(mine, `${say}: ${k.name}`).toMatchObject({ name: k.name, abv: k.abv, container: { emptyG: k.vessel.container } });
        expect([Math.floor(mine.keggedAt / 1000), mine.endedAt && Math.floor(mine.endedAt / 1000)], `${say}: ${k.name}`).toEqual([
          k.kegged,
          k.ended,
        ]);
        expect(mine, say).not.toHaveProperty('waiting');
      }
      const on = [...hubs.values()].filter((k) => k.endedAt === null).map((k) => k.id);
      expect(on, say).toEqual([...t.fake.kegs.on.values()].filter((k) => k.scale === 1).map((k) => k.id));
      if (on.length) expect(t.pills.platform(t.id)?.emptyG, say).toBe(t.fake.platforms[1]!.container);
      expect(t.fake.gross(1), say).toBe(19_200);
    }
  }, 60_000);

  describe("what's left in a beer by its pours", () => {
    const MIN = 60_000;
    const LOW = {
      name: 'Low',
      kind: 'fill_below',
      threshold: 15,
      hours: 24,
      pillIds: 'all',
      onlyDuringBrew: false,
      enabled: true,
      cooldownMin: 0,
      channelIds: 'all',
    } as AlertRuleInput;
    /** A beer kegged up in a 19 L keg (14.4 kg of it), a day ago, so what went in is settled. */
    const kegged = async (opts: Parameters<typeof setup>[0] = {}) => {
      const t = await setup(opts);
      const keg = (await t.kegUp({ name: 'Mass Lager', container: { ...KEG, density: 1 } })).body!;
      await t.later(MIN);
      await t.later(24 * HOUR);
      await t.report();
      const start = Date.now();
      const read = async (path: string) => (await t.app.inject({ url: `/api/pills/${t.id}/${path}` })).body;
      return {
        ...t,
        keg,
        start,
        latest: () => t.pills.get(t.id)!.live.latest!,
        history: async (from = start) =>
          JSON.parse(await read(`history?from=${from - 1}&to=${Date.now() + MIN}&points=2000`)) as Required<History>,
        read,
        /** The load cells are out by this much from now on, and a minute passes. */
        drift: async (g: number) => {
          t.fake.drift[1] = g;
          await t.later(MIN);
        },
        pour: async (g: number) => {
          // Between two of the readings it logs.
          vi.setSystemTime(Date.now() + 10_000);
          t.fake.pour(1, g, { start: Date.now() });
          t.fake.settlePours(1);
          await until(() => t.scales.events(t.id).some((x) => x.kind === 'pour' && x.data.started === Math.floor(Date.now() / 1000)));
          await t.later(MIN);
        },
        updated: async () => {
          await t.fake.report('online', undefined, { reason: 'boot' });
          await new Promise((r) => setTimeout(r, 40));
          await t.scales.levelKegs(t.id);
        },
      };
    };

    it('holds still while the weight wanders, and goes down by what is poured', async () => {
      const t = await kegged();
      for (const g of [-250, -620, -480, 90]) {
        await t.drift(g);
        expect(t.latest()).toMatchObject({ weight: 19_200 + g, contents: 14_400, volume: 14.4, fill: 75, weighed: 14_400 + g });
      }
      await t.drift(-600);
      await t.pour(500);
      await t.drift(400);
      expect(t.latest()).toMatchObject({ contents: 13_900, volume: 13.9, weighed: 14_300, weighedVolume: 14.3 });
      expect(t.pills.get(t.id)!.keg).toMatchObject({ startVolume: 14.4, leftVolume: 13.9, leftContents: 13_900 });

      // The chart steps down at the pour, with the weight beside it. The CSV has both, and so have MQTT and webhooks.
      const h = await t.history();
      expect(h.contents).toEqual([14_400, 14_400, 14_400, 14_400, 14_400, 14_400, 13_900, 13_900]);
      expect(h.volume.at(-1)).toBe(13.9);
      expect(h.weighed).toEqual([14_400, 14_150, 13_780, 13_920, 14_490, 13_800, 13_300, 14_300]);
      const csv = (await t.read('export.csv')).trim().split('\n');
      expect(csv[0]).toBe('timestamp,unix_ms,weight_g,contents_g,fill_percent,volume_litres,weighed_g,weighed_litres');
      expect(csv.at(-1)!.split(',').slice(2)).toEqual(['19100.0', '13900.0', '72.4', '13.900', '14300.0', '14.300']);
      expect(statePayload(t.pills.get(t.id)!, t.latest())).toMatchObject({ contents: 13_900, volume: 13.9, fill: 72.4, weight: 19_100 });
      const context = buildContext({
        pill: t.pills.get(t.id)!,
        reading: t.latest(),
        brew: null,
        keg: t.pills.get(t.id)!.keg,
        gravityUnit: 'sg',
        temperatureUnit: 'C',
        intervalSec: 60,
        now: Date.now(),
        appVersion: 't',
      });
      expect(context).toMatchObject({
        keg_start_l: 14.4,
        keg_left_l: 13.9,
        keg_poured_l: 0.5,
        volume_l: 13.9,
        contents_g: 13_900,
        weight_g: 19_100,
      });
    });

    it("shows the scale's figure, not one of its own", async () => {
      const t = await kegged();
      await t.pour(500);
      // Something the hub knows nothing of.
      t.fake.kegs.on.get(1)!.pouredG += 7;
      await t.later(MIN);
      expect(t.latest().contents).toBe(13_893);
      expect((await t.history()).contents.at(-1)).toBe(13_893);
    });

    it('takes a purge and a top-up off too', async () => {
      const t = await kegged();
      const now = Date.now() + 10_000;
      t.fake.pour(1, 60, { start: now });
      t.fake.pour(1, 400, { start: now + 10_000 });
      t.fake.pour(1, 80, { start: now + 20_000 });
      t.fake.settlePours(1);
      await until(() => t.scales.events(t.id).filter((x) => x.kind === 'pour').length === 2);
      await t.later(MIN);
      expect(t.latest().contents).toBe(13_860);
      expect((await t.history()).contents).toEqual([14_400, 13_860]);
    });

    it('puts the chart right with pours it only hears of after an outage', async () => {
      const t = await kegged();
      await t.pour(500);
      t.fake.linkCut = true;
      for (let i = 0; i < 6; i++) {
        t.fake.drift[1] = -100 * i;
        if (i === 3) {
          t.fake.pour(1, 300, { start: Date.now() + 10_000 });
          t.fake.settlePours(1);
        }
        await t.later(MIN);
      }
      expect(t.latest().contents).toBe(13_900);
      t.fake.linkCut = false;
      await t.updated();
      await until(() => t.scales.events(t.id).filter((x) => x.kind === 'pour').length === 2);
      await until(() => t.latest().contents === 13_600);
      expect((await t.history()).contents).toEqual([14_400, 13_900, 13_900, 13_900, 13_900, 13_600, 13_600]);
    });

    it("finds one in the scale's log that never got to it, though nothing else was missed", async () => {
      const t = await kegged();
      await t.drift(-300);
      t.fake.linkCut = true;
      t.fake.pour(1, 500, { start: Date.now() + 10_000 });
      t.fake.linkCut = false;
      await t.later(MIN);
      expect(t.latest().contents).toBe(13_900);
      expect(t.scales.events(t.id).filter((x) => x.kind === 'pour')).toHaveLength(0);
      t.fake.cfg++;
      await t.later(MIN);
      await until(() => t.scales.events(t.id).some((x) => x.kind === 'pour'));
      expect((await t.history()).contents).toEqual([14_400, 14_400, 13_900, 13_900]);
      // One that isn't in its log any more isn't looked for again and again.
      t.fake.kegs.on.get(1)!.pouredG += 1000;
      const asked = () => t.fake.reads.filter((x) => x.startsWith('/api/events')).length;
      const before = asked();
      for (let i = 0; i < 3; i++) {
        await t.later(6 * MIN);
        await (t.scales as unknown as { tick: () => Promise<void> }).tick();
        await t.scales.levelKegs(t.id);
      }
      expect(t.latest().contents).toBe(12_900);
      expect(asked()).toBe(before + 1);
    });

    it('still knows what is left while the keg is lifted off, and after a restart', async () => {
      const t = await kegged();
      await t.pour(400);
      t.fake.lift(1);
      await t.later(MIN);
      expect(t.latest()).toMatchObject({ weight: 0, contents: 14_000, volume: 14, weighed: null, weighedVolume: null });
      const pills = new PillService(t.store, new ClockGuard({ syncFile: null, maxWaitMs: 0 }), silent);
      new KegService(t.store, pills, silent).load();
      pills.load();
      expect(pills.latest(t.id)).toMatchObject({ contents: 14_000 });
    });

    it("keeps an earlier keg's chart by its pours, and goes by the weight with nothing kegged up", async () => {
      const t = await kegged();
      await t.drift(-500);
      await t.pour(1000);
      vi.setSystemTime(Date.now() + 10_000);
      await t.call('POST', `/api/kegs/${t.keg.id}/end`, {});
      await t.later(MIN);
      expect(t.latest()).toMatchObject({ contents: 12_900 });
      expect(t.latest()).not.toHaveProperty('weighed');
      await t.later(MIN);
      vi.setSystemTime(Date.now() + 10_000);
      const next = (await t.kegUp({ name: 'Stout', container: { ...KEG, density: 1 } })).body!;
      expect(next.leftContents).toBe(12_900);
      await t.drift(-100);
      expect((await t.history()).contents).toEqual([14_400, 14_400, 13_400, 12_900, 12_900, 13_300]);
      expect((await t.kegs()).map((k) => [k.name, k.leftVolume])).toEqual([
        ['Stout', 13.3],
        ['Mass Lager', 13.4],
      ]);
    });

    it('leaves a CO2 cylinder, and a scale that has no such thing, to the weight', async () => {
      const t = await kegged({ leftByPours: false });
      await t.drift(-500);
      expect(t.latest()).toMatchObject({ contents: 13_900 });
      expect(t.latest()).not.toHaveProperty('weighed');
      expect(t.pills.get(t.id)!.keg).not.toHaveProperty('leftVolume');
      expect(await t.history()).not.toHaveProperty('weighed');

      const other = await kegged();
      const co2 = scaleDeviceId(other.fake.id, 0);
      await other.call('POST', '/api/kegs', { pillId: co2, container: { kind: 'co2', name: '', emptyG: 6800, capacityG: 6350 } });
      other.fake.drift[0] = -50;
      await other.later(MIN);
      await other.report();
      expect(other.pills.latest(co2)!.contents).toBeCloseTo(4950, -1);
      expect(other.pills.latest(co2)).not.toHaveProperty('weighed');
      expect(other.pills.get(co2)!.cylinder).not.toHaveProperty('leftContents');
    });

    it("doesn't alert twice about a keg when its scale changes over", async () => {
      const t = await kegged({ leftByPours: false });
      t.alerts.create({ ...LOW, threshold: 74 });
      const alerts = () => t.store.listAlertEvents(50).map((x) => x.kind as string);
      const check = () => t.alerts.evaluatePill(t.id);
      check();
      expect(alerts()).toEqual([]);
      // Low by its weight, which has wandered: by its pours it isn't, quite.
      await t.drift(-600);
      check();
      expect(alerts()).toEqual(['fired']);
      t.fake.leftByPours = true;
      await t.updated();
      expect(t.latest().contents).toBe(14_400);
      check();
      await t.pour(500);
      check();
      expect(t.latest().fill).toBeLessThan(74);
      expect(alerts()).toEqual(['fired']);
      // A new keg is another matter.
      t.fake.platforms[1]!.contents = 19_000;
      t.fake.drift[1] = 0;
      await t.kegUp({ name: 'Stout', container: { ...KEG, density: 1 } });
      await t.later(MIN);
      check();
      expect(alerts()).toEqual(['resolved', 'fired']);
      await t.pour(6000);
      check();
      expect(alerts()).toEqual(['fired', 'resolved', 'fired']);
    });

    it('goes back to the weight when older firmware is put back on the scale', async () => {
      const t = await kegged();
      await t.drift(-200);
      expect(t.latest()).toMatchObject({ contents: 14_400 });
      t.fake.leftByPours = false;
      await t.updated();
      await t.drift(-300);
      expect(t.latest()).toMatchObject({ contents: 14_100 });
      expect(t.latest()).not.toHaveProperty('weighed');
    });

    it('alerts about a keg that was kegged up before it was filled, once it runs low', async () => {
      const t = await setup();
      t.alerts.create({ ...LOW, threshold: 20 });
      const check = async (contents: number) => {
        t.fake.platforms[1]!.contents = contents;
        await t.later(MIN);
        t.alerts.evaluatePill(t.id);
        return t.store.listAlertEvents(50).map((x) => x.kind as string);
      };
      t.fake.platforms[1]!.contents = 700;
      await t.kegUp({ name: 'Pale', container: { ...KEG, density: 1 } });
      expect(await check(100)).toEqual(['fired']);
      expect(await check(6500)).toEqual(['resolved', 'fired']);
      await t.later(24 * HOUR);
      t.fake.pour(1, 4000, { start: Date.now() });
      await t.later(MIN);
      expect(await check(2500)).toEqual(['fired', 'resolved', 'fired']);
    });

    it("goes by the weight while the scale hasn't got the keg, and by its pours once it has it back", async () => {
      const t = await kegged();
      await t.pour(500);
      // Reset, and set up for a cylinder: the keg has to wait.
      t.fake.kegs.forget();
      Object.assign(t.fake.platforms[1]!, { kind: 'co2' });
      t.fake.cfg++;
      await t.report();
      await until(() => t.pills.platform(t.id)?.container === 'co2');
      expect((await t.kegs())[0]).toMatchObject({ waiting: true });
      expect((await t.kegs())[0]).not.toHaveProperty('leftVolume');
      await t.drift(-1000);
      expect(t.latest().contents).toBeCloseTo(12_900, -1);
      expect((await t.call('PATCH', `/api/pills/${t.id}/scale`, { container: 'keg' })).status).toBe(200);
      await t.report();
      expect((await t.kegs())[0]).toHaveProperty('leftVolume');
      expect(t.latest()).toHaveProperty('weighed');
    });

    it('takes off beer that went without being poured, which only the log says, and never calls it a pour', async () => {
      const t = await kegged();
      const told = vi.fn();
      t.scales.on('history', told);
      await t.pour(500);
      await t.drift(-100);
      // While the scale was off, for all it knows: just before then.
      const before = Math.floor(Date.now() / 1000) - 30;
      await t.later(MIN);
      t.fake.lose(1, 220, before);
      await t.later(MIN);
      expect(t.latest().contents).toBe(13_680);
      await t.updated();
      await until(() => told.mock.calls.length > 0);
      expect(told).toHaveBeenCalledWith(t.id);
      expect((await t.history()).contents).toEqual([14_400, 13_900, 13_680, 13_680, 13_680]);
      expect(t.scales.events(t.id).map((x) => x.kind)).toEqual(['pour', 'keg_up']);
      // It accounts for all that went, so the log isn't looked through for more.
      const asked = t.fake.reads.filter((x) => x.startsWith('/api/events')).length;
      await t.later(6 * MIN);
      await (t.scales as unknown as { tick: () => Promise<void> }).tick();
      await t.scales.levelKegs(t.id);
      expect(t.fake.reads.filter((x) => x.startsWith('/api/events'))).toHaveLength(asked);
    });

    it('has less in it before beer was put in, and can alert about it again after', async () => {
      const t = await kegged();
      t.alerts.create({ ...LOW, threshold: 74 });
      const check = () => {
        t.alerts.evaluatePill(t.id);
        return t.store.listAlertEvents(50).map((x) => x.kind as string);
      };
      await t.pour(500);
      expect(check()).toEqual(['fired']);
      vi.setSystemTime(Date.now() + 10_000);
      t.fake.add(1, 2000);
      await t.later(MIN);
      await t.report();
      await until(() => t.store.scaleEventsBetween(t.id, 0, Date.now(), ['added']).length === 1);
      expect((await t.kegs())[0]).toMatchObject({ startVolume: 16.4, leftVolume: 15.9 });
      expect((await t.history()).contents).toEqual([14_400, 13_900, 15_900]);
      expect(check()).toEqual(['resolved', 'fired']);
      await t.pour(2000);
      expect(check()).toEqual(['fired', 'resolved', 'fired']);
    });

    it("puts a keg's chart and CSV in today's grams once the scale is calibrated with it on", async () => {
      // It reads 5% too little, so all it logs is 5% short.
      const t = await kegged({ before: (fake) => (fake.senses[1] = 0.95) });
      const g = (all: number) => Math.round((all * 0.95 - 4800) * 10) / 10;
      expect(t.latest()).toMatchObject({ weight: 18_240, contents: g(19_200) });
      await t.pour(500);
      t.fake.lose(1, 100, Math.floor(Date.now() / 1000) + 10);
      await t.later(MIN);
      vi.setSystemTime(Date.now() + 10_000);
      const op = { op: 'calibrate', mass: 18_600 };
      expect((await t.app.inject({ method: 'POST', url: `/api/pills/${t.id}/scale/op`, headers: owner, payload: op })).statusCode).toBe(
        200,
      );
      await t.later(MIN);
      await until(() => t.store.scaleEventsBetween(t.id, 0, Date.now(), ['calibrate']).length === 1);
      await until(() => (t.latest().contents ?? 0) > 13_799 && (t.pills.get(t.id)!.keg?.startContents ?? 0) > 14_399);

      const near = (values: (number | null)[], to: number[]) => {
        expect(values).toHaveLength(to.length);
        values.forEach((v, i) => expect(Math.abs((v ?? NaN) - to[i]!)).toBeLessThan(0.3));
      };
      const h = await t.history();
      near(h.contents, [14_400, 13_900, 13_800, 13_800]);
      near(h.weighed, [14_400, 13_900, 13_800, 13_800]);
      near(h.weight, [19_200, 18_700, 18_600, 18_600]);
      // Emptied with nothing gone from it since: no different.
      const same = async () => {
        const now = await t.history();
        near(now.contents.slice(0, 4), [14_400, 13_900, 13_800, 13_800]);
        near(now.weight.slice(0, 4), [19_200, 18_700, 18_600, 18_600]);
      };
      await same();
      const csv = (await t.read('export.csv')).trim().split('\n').slice(-4);
      near(
        csv.map((line) => Number(line.split(',')[2])),
        [19_200, 18_700, 18_600, 18_600],
      );
      near(
        csv.map((line) => Number(line.split(',')[3])),
        [14_400, 13_900, 13_800, 13_800],
      );
      // What it said then is what's kept.
      expect(t.store.maxWeight(t.id, t.start, t.start + 1)).toBe(18_240);
      expect((await t.kegs())[0]!.startContents).toBeCloseTo(14_400, 0);
      await t.call('POST', `/api/kegs/${t.keg.id}/end`, {});
      await t.report();
      await same();
    });

    it('goes by a calibration after something that had rested on the keg all along was taken off', async () => {
      const t = await kegged({ before: (fake) => (fake.senses[1] = 0.95) });
      await t.pour(500);
      // 900 g of it was that: the scale takes it off what went in, and says nothing of it in its log.
      const keg = t.fake.kegs.on.get(1)!;
      t.fake.platforms[1]!.contents -= 900;
      keg.startGross! -= 855;
      t.fake.kegs.added(1, 0);
      await t.later(MIN);
      await until(() => (t.pills.get(t.id)!.keg?.startContents ?? Infinity) < 12_586);
      await t.report();
      vi.setSystemTime(Date.now() + 10_000);
      const op = { op: 'calibrate', mass: 17_800 };
      await t.app.inject({ method: 'POST', url: `/api/pills/${t.id}/scale/op`, headers: owner, payload: op });
      await t.later(MIN);
      await until(() => t.store.scaleEventsBetween(t.id, 0, Date.now(), ['calibrate']).length === 1);
      await until(() => (t.pills.get(t.id)!.keg?.startContents ?? 0) > 13_499);
      const contents = async () => (await t.history()).contents.slice(0, 2).map((g) => Math.round(g! / 10) * 10);
      expect(await contents()).toEqual([13_500, 13_000]);
      // Emptied, and when it was kegged up put right.
      await t.call('POST', `/api/kegs/${t.keg.id}/end`, {});
      await t.report();
      expect(await contents()).toEqual([13_500, 13_000]);
      await t.call('PATCH', `/api/kegs/${t.keg.id}`, { keggedAt: t.keg.keggedAt - MIN });
      await t.report();
      expect((await t.history()).weight[0]).toBeCloseTo(19_200, -1);
    });

    it("goes by a calibration though when the keg was kegged up is put right before the hub's read of it", async () => {
      const t = await kegged({ before: (fake) => (fake.senses[1] = 0.95) });
      await t.pour(500);
      vi.setSystemTime(Date.now() + 10_000);
      const op = { op: 'calibrate', mass: 18_700 };
      await t.app.inject({ method: 'POST', url: `/api/pills/${t.id}/scale/op`, headers: owner, payload: op });
      await t.call('PATCH', `/api/kegs/${t.keg.id}`, { keggedAt: t.keg.keggedAt - MIN });
      await t.later(MIN);
      await t.report();
      await until(() => t.store.scaleEventsBetween(t.id, 0, Date.now(), ['calibrate']).length === 1);
      await until(() => (t.pills.get(t.id)!.keg?.startContents ?? 0) > 14_399);
      const h = await t.history();
      expect(h.weight[0]).toBeCloseTo(19_200, -1);
      expect(h.contents[0]! - h.contents[1]!).toBeCloseTo(500, 0);
    });

    it("goes by a calibration that settled what went in, though the scale's clock is ahead", async () => {
      const t = await setup({ before: (fake) => (fake.senses[1] = 0.95) });
      await t.kegUp({ name: 'Mass Lager', container: { ...KEG, density: 1 } });
      await t.later(MIN);
      await t.later(3 * HOUR);
      const start = Date.now();
      t.fake.clockAhead = 90;
      const op = { op: 'calibrate', mass: 19_200 };
      await t.app.inject({ method: 'POST', url: `/api/pills/${t.id}/scale/op`, headers: owner, payload: op });
      t.fake.eventLog.at(-1)!.t += 90;
      await t.later(MIN);
      await t.report();
      await until(() => t.store.scaleEventsBetween(t.id, 0, Date.now() * 2, ['calibrate']).length === 1);
      await t.later(5 * MIN);
      const h = (await t.app.inject({ url: `/api/pills/${t.id}/history?from=${start - 1}&to=${Date.now() + MIN}&points=2000` })).json<
        Required<History>
      >();
      expect(h.weight[0]).toBeCloseTo(19_200, -1);
    });

    it('counts beer put in while the keg was off, after the scale was calibrated, in the grams of then', async () => {
      const t = await kegged({ before: (fake) => (fake.senses[1] = 0.95) });
      await t.pour(500);
      vi.setSystemTime(Date.now() + 10_000);
      t.fake.lift(1);
      const off = Math.floor(Date.now() / 1000);
      vi.setSystemTime(Date.now() + 120_000);
      const op = { op: 'calibrate', mass: 5000 };
      await t.app.inject({ method: 'POST', url: `/api/pills/${t.id}/scale/op`, headers: owner, payload: op });
      vi.setSystemTime(Date.now() + 60_000);
      t.fake.lift(1, false);
      t.fake.add(1, 4000, off);
      await t.later(MIN);
      await t.report();
      await until(() => t.store.scaleEventsBetween(t.id, 0, Date.now(), ['calibrate', 'added']).length === 2);
      await until(() => (t.pills.get(t.id)!.keg?.startContents ?? 0) > 18_399);
      const keg = (await t.kegs())[0]!;
      expect(Math.abs(keg.startContents! - 18_400)).toBeLessThan(0.3);
      expect(Math.abs(keg.leftContents! - 17_900)).toBeLessThan(0.3);
      const { contents } = await t.history();
      expect(Math.abs(contents[0]! - 14_400)).toBeLessThan(0.3);
      expect(Math.abs(contents[1]! - 13_900)).toBeLessThan(0.3);
    });

    it("scales a cylinder's chart, CSV and start too when it's calibrated with that on", async () => {
      const t = await setup({ before: (fake) => (fake.senses[0] = 0.95) });
      const co2 = scaleDeviceId(t.fake.id, 0);
      const { emptyG } = t.pills.platform(co2)!;
      await t.call('POST', '/api/kegs', { pillId: co2, container: { kind: 'co2', name: '', emptyG, capacityG: 6350 } });
      await t.later(MIN);
      await t.later(24 * HOUR);
      await t.report();
      const start = Date.now();
      const cylinder = async () => (await t.app.inject({ url: `/api/kegs?pillId=${co2}` })).json<Keg[]>()[0]!;
      const truly = t.fake.platforms[0]!.container + t.fake.platforms[0]!.contents;
      const g = (await cylinder()).startContents!;
      expect(g + emptyG).toBeCloseTo(truly * 0.95, -1);
      await t.later(MIN);
      vi.setSystemTime(Date.now() + 10_000);
      const op = { op: 'calibrate', mass: 12_000 };
      await t.app.inject({ method: 'POST', url: `/api/pills/${co2}/scale/op`, headers: owner, payload: op });
      await t.later(MIN);
      await until(() => t.store.scaleEventsBetween(co2, 0, Date.now(), ['calibrate']).length === 1);
      await t.report();
      await until(() => (t.pills.get(co2)!.cylinder?.startContents ?? 0) + emptyG > truly - 3);
      const read = async (path: string) => (await t.app.inject({ url: `/api/pills/${co2}/${path}` })).body;
      const check = async () => {
        const h = JSON.parse(await read(`history?from=${start - 1}&to=${start + 3 * MIN}&points=2000`)) as Required<History>;
        expect(h.contents).toHaveLength(3);
        for (const v of h.contents) expect(Math.abs(v! + emptyG - truly)).toBeLessThan(3);
        const csv = (await read(`export.csv?from=${start - 1}&to=${start + 3 * MIN}`)).trim().split('\n').slice(1);
        expect(csv).toHaveLength(3);
        for (const line of csv) {
          expect(Math.abs(Number(line.split(',')[2]) - truly)).toBeLessThan(3);
          expect(Math.abs(Number(line.split(',')[3]) + emptyG - truly)).toBeLessThan(3);
        }
        expect(Math.abs((await cylinder()).startContents! + emptyG - truly)).toBeLessThan(3);
      };
      await check();
      // What it said then is what's kept, and it's shown the same once the cylinder is over, however soon that is.
      expect(t.store.maxWeight(co2, start, start + 1)).toBeCloseTo(truly * 0.95, -1);
      await t.call('POST', `/api/kegs/${(await cylinder()).id}/end`, {});
      await t.report();
      await check();
    });

    it("leaves an old cylinder's grams alone when the scale was calibrated after it came off, however long before the next", async () => {
      const t = await setup({ before: (fake) => (fake.senses[0] = 0.95) });
      const co2 = scaleDeviceId(t.fake.id, 0);
      const container = { kind: 'co2', name: '', emptyG: t.pills.platform(co2)!.emptyG, capacityG: 6350 };
      const fresh = async () => expect((await t.call('POST', '/api/kegs', { pillId: co2, container })).status).toBe(200);
      await fresh();
      await t.later(MIN);
      await t.later(24 * HOUR);
      await t.report();
      const start = Date.now();
      const first = async () => {
        const url = `/api/pills/${co2}/history?from=${start - 1}&to=${start + MIN}&points=2000`;
        const h = (await t.app.inject({ url })).json<Required<History>>();
        const keg = (await t.app.inject({ url: `/api/kegs?pillId=${co2}` })).json<Keg[]>().at(-1)!;
        return [h.contents[0], keg.startContents];
      };
      const before = await first();
      vi.setSystemTime(Date.now() + 10_000);
      t.fake.lift(0);
      const op = { op: 'calibrate', mass: 5000 };
      await t.app.inject({ method: 'POST', url: `/api/pills/${co2}/scale/op`, headers: owner, payload: op });
      await t.later(MIN);
      await until(() => t.store.scaleEventsBetween(co2, 0, Date.now(), ['calibrate']).length === 1);
      expect(await first()).toEqual(before);
      // Days later, once the old one's been refilled.
      for (let i = 0; i < 6; i++) await t.later(8 * HOUR);
      await fresh();
      t.fake.lift(0, false);
      await t.later(MIN);
      await t.report();
      expect(await first()).toEqual(before);
    });

    it("leaves an earlier keg's grams alone when the scale was calibrated without it, for the next one", async () => {
      const t = await kegged({ before: (fake) => (fake.senses[1] = 0.95) });
      const g = (all: number) => Math.round((all * 0.95 - 4800) * 10) / 10;
      await t.pour(500);
      vi.setSystemTime(Date.now() + 10_000);
      t.fake.lift(1);
      const op = { op: 'calibrate', mass: 5000 };
      await t.app.inject({ method: 'POST', url: `/api/pills/${t.id}/scale/op`, headers: owner, payload: op });
      await t.report();
      vi.setSystemTime(Date.now() + 120_000);
      t.fake.platforms[1]!.contents = 18_000;
      await t.kegUp({ name: 'Stout', container: { ...KEG, density: 1 } });
      t.fake.lift(1, false);
      await t.later(MIN);
      await t.report();
      await until(() => t.store.scaleEventsBetween(t.id, 0, Date.now(), ['calibrate']).length === 1);
      const [stout, lager] = await t.kegs();
      expect(stout).toMatchObject({ name: 'Stout', startContents: 18_000 });
      expect(lager!.startContents).toBeCloseTo(g(19_200), 0);
      const h = await t.history();
      expect(h.weight[0]).toBe(18_240);
      expect(Math.abs(h.contents[0]! - g(19_200))).toBeLessThan(0.3);
    });

    it("ignores what only rested on a keg, and doesn't lose the purge from before it", async () => {
      const t = await kegged();
      t.fake.linkCut = true;
      const now = Date.now() + 10_000;
      t.fake.pour(1, 60, { start: now });
      t.fake.pour(1, 400, { start: now + 20_000 });
      vi.setSystemTime(now + 15_000);
      t.fake.rest(1, 900, 2);
      t.fake.settlePours(1);
      t.fake.linkCut = false;
      await t.later(MIN);
      await t.updated();
      await until(() => t.scales.events(t.id).some((x) => x.kind === 'pour'));
      expect(t.scales.events(t.id).map((x) => x.kind)).toEqual(['pour', 'keg_up']);
      expect(t.scales.events(t.id)[0]!.data).toMatchObject({ g: 400, purged_g: 60 });
      expect(t.latest().contents).toBe(13_940);
      expect((await t.history()).contents).toEqual([14_400, 13_940, 13_940].slice(0, (await t.history()).contents.length));
    });

    it("reads the log as soon as a report doesn't add up, not at its next look", async () => {
      const t = await kegged();
      const logged = (kind: string) => t.store.scaleEventsBetween(t.id, 0, Date.now(), [kind]).length;
      await t.pour(500);
      vi.setSystemTime(Date.now() + 10_000);
      t.fake.lose(1, 250);
      await t.later(MIN);
      await until(() => logged('gone') === 1);
      expect((await t.history()).contents).toEqual([14_400, 13_900, 13_650]);
      vi.setSystemTime(Date.now() + 10_000);
      t.fake.add(1, 1200);
      await t.later(MIN);
      await until(() => logged('added') === 1);
      expect((await t.history()).contents).toEqual([14_400, 13_900, 13_650, 14_850]);
      // It hadn't all gone, after all.
      vi.setSystemTime(Date.now() + 10_000);
      t.fake.lose(1, -100);
      await t.later(MIN);
      await until(() => logged('gone') === 2);
      expect((await t.history()).contents).toEqual([14_400, 13_900, 13_650, 14_850, 14_950]);
      // Pours it's told of say all there is to know.
      const asked = () => t.fake.reads.filter((x) => x.startsWith('/api/events')).length;
      const before = asked();
      await t.pour(500);
      await t.pour(300);
      expect(asked()).toBe(before);
    });

    it('takes back beer the scale said was put in when it finds it was not', async () => {
      const t = await kegged();
      await t.pour(500);
      vi.setSystemTime(Date.now() + 10_000);
      t.fake.add(1, 2000);
      await t.later(MIN);
      await until(() => t.store.scaleEventsBetween(t.id, 0, Date.now(), ['added']).length === 1);
      vi.setSystemTime(Date.now() + 10_000);
      t.fake.add(1, -2000);
      await t.later(MIN);
      await t.report();
      await until(() => t.store.scaleEventsBetween(t.id, 0, Date.now(), ['added']).length === 2);
      expect((await t.kegs())[0]).toMatchObject({ startVolume: 14.4, leftVolume: 13.9 });
      expect((await t.history()).contents).toEqual([14_400, 13_900, 15_900, 13_900]);
      // All accounted for: the log isn't looked through for more.
      const asked = () => t.fake.reads.filter((x) => x.startsWith('/api/events')).length;
      const before = asked();
      for (let i = 0; i < 3; i++) {
        await t.later(6 * MIN);
        await (t.scales as unknown as { tick: () => Promise<void> }).tick();
        await t.scales.levelKegs(t.id);
      }
      expect(asked()).toBe(before);
    });

    it("keeps what went in, and the chart from before, when a reset scale goes on from a weight that's wandered", async () => {
      const t = await kegged();
      const steps = async () => (await t.history()).contents.filter((g, i, all) => g !== all[i - 1]);
      const reset = async () => {
        t.fake.kegs.forget();
        t.fake.records[1]!.length = 0;
        t.fake.eventLog.length = 0;
        t.fake.cfg++;
        vi.setSystemTime(Date.now() + 10_000);
        await t.report();
        await until(() => t.fake.kegs.on.size === 1);
        await t.later(MIN);
        await t.report();
      };
      await t.pour(500);
      await t.drift(-350);
      await reset();
      // The scale only knows what was in it then.
      expect(t.fake.kegs.json(t.fake.kegs.on.get(1)!)).toMatchObject({ start_g: 13_550, left_g: 13_550 });
      expect((await t.kegs())[0]).toMatchObject({ startVolume: 14.4, leftVolume: 13.55 });
      await t.pour(1000);
      await t.report();
      expect((await t.kegs())[0]).toMatchObject({ startVolume: 14.4, leftVolume: 12.55 });
      expect(await steps()).toEqual([14_400, 13_900, 13_550, 12_550]);
      // Beer put in since is on top of what the hub remembers.
      vi.setSystemTime(Date.now() + 10_000);
      t.fake.add(1, 3000);
      await t.later(MIN);
      await t.report();
      await until(() => t.store.scaleEventsBetween(t.id, 0, Date.now(), ['added']).length === 1);
      expect((await t.kegs())[0]).toMatchObject({ startVolume: 17.4, leftVolume: 15.55 });
      expect(await steps()).toEqual([14_400, 13_900, 13_550, 12_550, 15_550]);
      // And when it's reset once more, with that much more adrift.
      await t.drift(-450);
      await reset();
      expect((await t.kegs())[0]).toMatchObject({ startVolume: 17.4, leftVolume: 15.45 });
      const all = [14_400, 13_900, 12_900, 15_900, 15_450];
      expect(await steps()).toEqual(all);
      // When it was kegged up is put right.
      expect((await t.call('PATCH', `/api/kegs/${t.keg.id}`, { keggedAt: t.keg.keggedAt - MIN })).status).toBe(200);
      await t.report();
      expect((await t.kegs())[0]).toMatchObject({ startVolume: 17.4, leftVolume: 15.45 });
      expect(await steps()).toEqual(all);
      // Once it's empty too.
      await t.call('POST', `/api/kegs/${t.keg.id}/end`, {});
      await t.report();
      expect((await steps()).slice(0, 5)).toEqual(all);
    });

    it('says nothing of what is left in a keg nothing has been put on for, however long that takes', async () => {
      const t = await setup();
      t.alerts.create({ ...LOW, threshold: 20 });
      t.fake.lift(1);
      await t.kegUp({ name: 'Pale', container: { ...KEG, density: 1 } });
      for (let i = 0; i < 4; i++) await t.later(2 * HOUR);
      await t.report();
      t.alerts.evaluatePill(t.id);
      expect((await t.kegs())[0]).toMatchObject({ startVolume: null, leftVolume: null });
      expect(t.pills.latest(t.id)!.fill).toBeNull();
      expect(t.store.listAlertEvents(50)).toEqual([]);
      // The scale loses it meanwhile, which says no more.
      t.fake.kegs.forget();
      t.fake.cfg++;
      await t.report();
      await until(() => t.fake.kegs.on.size === 1);
      await t.later(MIN);
      await t.report();
      expect((await t.kegs())[0]).toMatchObject({ startVolume: null, leftVolume: null });
      t.fake.lift(1, false);
      await t.later(MIN);
      await t.report();
      expect((await t.kegs())[0]).toMatchObject({ startVolume: 14.4, leftVolume: 14.4 });
    });

    it('takes a calibration and added beer though the clock of the scale is ahead', async () => {
      const t = await kegged({ before: (fake) => (fake.senses[1] = 0.95) });
      t.fake.clockAhead = 90;
      await t.later(MIN);
      t.fake.add(1, 2000);
      const op = { op: 'calibrate', mass: 21_200 };
      await t.app.inject({ method: 'POST', url: `/api/pills/${t.id}/scale/op`, headers: owner, payload: op });
      // (In the log at the time it has.)
      for (const x of t.fake.eventLog.slice(-2)) x.t += 90;
      await t.later(MIN);
      await until(() => t.store.scaleEventsBetween(t.id, 0, Date.now() * 2, ['calibrate', 'added']).length === 2);
    });

    it("goes by what it remembers went in, in today's grams, when the scale has lost its kegs and is calibrated", async () => {
      const t = await kegged({ before: (fake) => (fake.senses[1] = 1.05) });
      expect((await t.kegs())[0]!.startContents).toBeCloseTo(15_360, 0);
      await t.pour(500);
      // It lost its kegs, and its log.
      t.fake.kegs.forget();
      t.fake.records[1]!.length = 0;
      t.fake.eventLog.length = 0;
      t.fake.cfg++;
      await t.report();
      await until(() => t.fake.kegs.on.size === 1);
      await t.later(MIN);
      const op = { op: 'calibrate', mass: 18_700 };
      await t.app.inject({ method: 'POST', url: `/api/pills/${t.id}/scale/op`, headers: owner, payload: op });
      await t.later(MIN);
      await until(() => t.store.scaleEventsBetween(t.id, 0, Date.now() * 2, ['calibrate']).length === 1);
      await t.report();
      const keg = (await t.kegs())[0]!;
      expect(Math.abs(keg.startContents! - 14_400)).toBeLessThan(1);
      expect(Math.abs(keg.leftContents! - 13_900)).toBeLessThan(1);
    });

    it('reads the log from when a keg turns out to have been kegged up, and lists that once', async () => {
      const t = await setup({ before: (fake) => (fake.senses[1] = 0.95) });
      await t.later(MIN);
      const op = { op: 'calibrate', mass: 19_200 };
      vi.setSystemTime(Date.now() + 10_000);
      await t.app.inject({ method: 'POST', url: `/api/pills/${t.id}/scale/op`, headers: owner, payload: op });
      await t.later(MIN);
      const start = Date.now() - 3 * MIN;
      // (Often enough for there to be no gap to fill from its log.)
      for (let i = 0; i < 24; i++) await t.later(2 * HOUR);
      const { body } = await t.kegUp({ name: 'Pale', container: { ...KEG, density: 1 } });
      await t.report();
      t.fake.cfg++;
      await t.report();
      const calibrated = () => t.store.scaleEventsBetween(t.id, 0, Date.now() * 2, ['calibrate']).length;
      expect(calibrated()).toBe(0);
      expect((await t.call('PATCH', `/api/kegs/${body!.id}`, { keggedAt: start })).status).toBe(200);
      t.fake.cfg++;
      await t.report();
      await until(() => calibrated() === 1);
      expect(t.scales.events(t.id).map((x) => x.kind)).toEqual(['keg_up']);
    });

    it('reads the log once more when a keg is over, however it ended', async () => {
      for (const next of [false, true]) {
        const t = await kegged();
        await t.pour(500);
        vi.setSystemTime(Date.now() + 10_000);
        // Too little for the hub to go and look for.
        t.fake.lose(1, 15);
        await t.later(6 * MIN);
        if (next) await t.kegUp({ name: 'Stout', container: { ...KEG, density: 1 } });
        else await t.call('POST', `/api/kegs/${t.keg.id}/end`, {});
        await t.report();
        await until(() => t.store.scaleEventsBetween(t.id, 0, Date.now(), ['gone']).length === 1);
        expect((await t.history()).contents.slice(0, 2)).toEqual([14_400, 13_900]);
      }
    });

    it('counts a pour once that comes while the log it is in is on its way', async () => {
      const t = await kegged();
      const events = ScaleClient.prototype.events;
      const slow = vi.spyOn(ScaleClient.prototype, 'events').mockImplementation(async function (this: ScaleClient, ...args) {
        const got = await events.apply(this, args);
        await new Promise((r) => setTimeout(r, 60));
        return got;
      });
      t.fake.linkCut = true;
      vi.setSystemTime(Date.now() + 10_000);
      t.fake.pour(1, 500, { start: Date.now() });
      t.fake.linkCut = false;
      const { t: at, data } = t.fake.eventLog.at(-1)!;
      t.fake.cfg++;
      await t.later(MIN);
      await until(() => slow.mock.calls.length > 0);
      await t.fake.report('pour', 1, data, undefined, `${t.fake.id}-1-${at}-pour`);
      await t.scales.levelKegs(t.id);
      slow.mockRestore();
      expect(t.scales.events(t.id).filter((x) => x.kind === 'pour')).toHaveLength(1);
      expect((await t.history()).contents).toEqual([14_400, 13_900]);
    });

    it('moves what is left with what went in when its empty weight is put right', async () => {
      const t = await kegged();
      await t.pour(500);
      const lighter = { container: { ...KEG, emptyG: 4200, density: 1 } };
      // The scale is off, then back.
      t.fake.down = true;
      expect((await t.call('PATCH', `/api/kegs/${t.keg.id}`, lighter)).status).toBe(200);
      const right = { startVolume: 15, leftVolume: 14.5 };
      expect((await t.kegs())[0]).toMatchObject(right);
      expect((await t.history()).contents).toEqual([15_000, 14_500]);
      t.fake.down = false;
      await t.updated();
      expect(t.fake.platforms[1]!.container).toBe(4200);
      expect((await t.kegs())[0]).toMatchObject(right);
      // An earlier one keeps to that too.
      vi.setSystemTime(Date.now() + 10_000);
      await t.call('POST', `/api/kegs/${t.keg.id}/end`, {});
      await t.call('PATCH', `/api/kegs/${t.keg.id}`, { container: { ...KEG, density: 1 } });
      expect((await t.kegs())[0]).toMatchObject({ startVolume: 14.4, leftVolume: 13.9 });
    });
  });
});

describe('RogueBrew Scale firmware', () => {
  it('sets boards up with the newest full release, or a pre-release when there is none', () => {
    const rel = (tag: string, extra: Partial<GitHubRelease> = {}, json = true): GitHubRelease => ({
      tag_name: tag,
      prerelease: tag.includes('-'),
      assets: json ? [{ name: 'firmware.json', browser_download_url: `https://github.test/${tag}/firmware.json` }] : [],
      ...extra,
    });
    expect(
      pickScaleRelease([rel('v2.1.0-beta.1'), rel('v3.0.0', { draft: true }), rel('v2.2.0', {}, false), rel('v2.0.0'), rel('v1.9.0')])
        ?.tag_name,
    ).toBe('v2.0.0');
    expect(pickScaleRelease([rel('v2.0.0-beta.1'), rel('v2.0.0-beta.2'), rel('v1.0.0', {}, false)])?.tag_name).toBe('v2.0.0-beta.2');
    // Marked a pre-release on GitHub, whatever its version says.
    expect(pickScaleRelease([rel('v2.1.0', { prerelease: true }), rel('v2.0.0')])?.tag_name).toBe('v2.0.0');
    expect(pickScaleRelease([rel('nightly'), rel('v1.0.0', { draft: true })])).toBeNull();
  });

  it("downloads a board's firmware from the release, checks it, keeps it, and uses what it kept without the internet", async () => {
    const dir = tempDir();
    const gh = fakeGitHub([
      { tag: 'v2.1.0-beta.1', prerelease: true, files: releaseFiles('2.1.0-beta.1') },
      { tag: 'v2.0.0', files: releaseFiles('2.0.0') },
    ]);
    let now = 1_800_000_000_000;
    const source = new GitHubScaleFirmware(dir, { version: 't', log: silent, fetch: gh.fetch, now: () => now });
    expect(source.latest()).toBeNull();
    expect(await source.refresh()).toMatchObject({ version: '2.0.0', tag: 'v2.0.0', beta: false });
    // Asked again soon, it doesn't go to GitHub again unless it's made to; hours later it does.
    await source.refresh();
    expect(gh.calls.filter((c) => c === SCALE_RELEASES_API)).toHaveLength(1);
    await source.refresh(true);
    now += 7 * 3_600_000;
    await source.refresh();
    expect(gh.calls.filter((c) => c === SCALE_RELEASES_API)).toHaveLength(3);
    expect(gh.calls.some((c) => c.includes('2.1.0-beta.1'))).toBe(false);

    const fw = await source.get('rbscale-a');
    expect(fw.board).toMatchObject({ model: 'rbscale-a', chip: 'esp32c3', chipId: 5, version: '2.0.0' });
    expect(fw.data.equals(fakeScaleImage('2.0.0', 'rbscale-a'))).toBe(true);
    expect(readdirSync(join(dir, '2.0.0')).sort()).toEqual(['firmware.json', 'rbscale-a.bin', 'rbscale-a.boot.bin']);
    // Kept: not downloaded again.
    const downloads = gh.calls.filter((c) => c.endsWith('.bin')).length;
    expect(downloads).toBe(2);
    await source.get('rbscale-a');
    expect(gh.calls.filter((c) => c.endsWith('.bin'))).toHaveLength(downloads);

    // A hub that starts without the internet, and has lost its last look, uses what it kept.
    gh.setOffline(true);
    rmSync(join(dir, 'check.json'));
    const offline = new GitHubScaleFirmware(dir, { version: 't', log: silent, fetch: gh.fetch, now: () => now });
    expect(offline.latest()).toMatchObject({ version: '2.0.0', boards: [expect.objectContaining({ model: 'rbscale-a' })] });
    expect(await offline.refresh(true)).toMatchObject({ version: '2.0.0' });
    expect(offline.problem()).toMatch(/Couldn't reach GitHub/);
    expect((await offline.get('rbscale-a')).board.version).toBe('2.0.0');
    // It can't make up what it never downloaded.
    await expect(offline.get('esp32s3-supermini')).rejects.toThrow(ScaleFirmwareError);
    await expect(offline.get('esp32s3-supermini')).rejects.toThrow(/Couldn't reach GitHub/);
  });

  it('turns down firmware that is not what its manifest says, and keeps none of it', async () => {
    for (const [change, why] of [
      [(m: ScaleBoardFirmware) => ({ ...m, md5: '0'.repeat(32) }), "rbscale-a.bin: MD5 doesn't match"],
      [(m: ScaleBoardFirmware) => ({ ...m, sha256: '0'.repeat(64) }), "rbscale-a.bin: SHA-256 doesn't match"],
      [(m: ScaleBoardFirmware) => ({ ...m, boot: { ...m.boot, sha256: 'f'.repeat(64) } }), "rbscale-a.boot.bin: SHA-256 doesn't match"],
      [(m: ScaleBoardFirmware) => ({ ...m, size: m.size + 16 }), 'bytes, not'],
    ] as const) {
      const dir = tempDir();
      const gh = fakeGitHub([{ tag: 'v2.0.0', files: releaseFiles('2.0.0', PRETEND_BOARDS, change) }]);
      const source = new GitHubScaleFirmware(dir, { version: 't', log: silent, fetch: gh.fetch });
      expect(await source.refresh()).toMatchObject({ version: '2.0.0' });
      const err = await source.get('rbscale-a').catch((e: Error) => e);
      expect(err).toBeInstanceOf(ScaleFirmwareError);
      expect((err as Error).message).toContain("didn't pass its checks");
      expect((err as Error).message).toContain(why);
      expect(existsSync(join(dir, '2.0.0'))).toBe(false);
    }
  });

  it('sets up a RogueBrew Scale board over USB with its own firmware from GitHub, picked by its chip', async () => {
    const gh = fakeGitHub([{ tag: 'v2.0.0', files: releaseFiles('2.0.0') }]);
    const firmware = new GitHubScaleFirmware(tempDir(), { version: 't', log: silent, fetch: gh.fetch });
    const { scales, usb, fakes } = await hub({ firmware, chip: 'esp32c3' });
    await scales.startSetup(usbSetup);
    expect(await finished(scales)).toMatchObject({ state: 'done' });
    expect(usb.writes).toEqual(['boot, firmware rbscale-a 2.0.0']);
    expect(gh.calls.filter((c) => c.endsWith('.bin')).map((c) => c.split('/').pop())).toEqual(['rbscale-a.bin', 'rbscale-a.boot.bin']);
    expect(fakes[0]).toMatchObject({ model: 'rbscale-a', firmware: '2.0.0', name: 'RogueBrew Scale' });
    expect(scales.get(fakes[0]!.id)).toMatchObject({ model: 'rbscale-a', firmware: '2.0.0', hostname: scaleHostname(fakes[0]!.id) });
    expect((await scales.info(true)).firmware).toBe('2.0.0');
  });

  it('asks which board it is when the firmware has more than one for its chip, and then goes by what the board says', async () => {
    const boards = [...PRETEND_BOARDS, { model: 'other-s3', name: 'Another S3 board', chip: 'esp32s3' }];
    const { scales, usb, fakes } = await hub({ firmware: new MockScaleFirmware('1.0.0', boards) });
    await scales.startSetup(usbSetup);
    const failed = await finished(scales);
    expect(failed).toMatchObject({
      state: 'failed',
      error: 'choose-board',
      boards: [
        { model: 'esp32s3-supermini', name: 'ESP32-S3 SuperMini' },
        { model: 'other-s3', name: 'Another S3 board' },
      ],
    });
    expect(failed.detail).toContain('Another S3 board (other-s3)');
    expect(usb.writes).toEqual([]);
    scales.forget(failed.id);

    await scales.startSetup({ ...usbSetup, model: 'other-s3' });
    expect(await finished(scales)).toMatchObject({ state: 'done', boards: null });
    expect(usb.writes).toEqual(['boot, firmware other-s3 1.0.0']);
    expect(fakes[0]!.model).toBe('other-s3');
    scales.forget(scales.setupProgress()!.id);

    // Set up again on firmware too old to update itself: it's flashed, as the board it says it is, around NVS, so it
    // keeps its setup code.
    fakes[0]!.api = 1;
    const code = fakes[0]!.code;
    await scales.startSetup(usbSetup);
    expect(await finished(scales)).toMatchObject({ state: 'done', code });
    expect(usb.writes).toEqual(['boot, firmware other-s3 1.0.0', 'boot, boot (after NVS), firmware other-s3 1.0.0']);
    expect(fakes[0]!.code).toBe(code);
    scales.forget(scales.setupProgress()!.id);

    // Picked as a board it can't be (another chip's).
    fakes[0]!.api = 1;
    await scales.startSetup({ ...usbSetup, model: 'rbscale-a' });
    expect(await finished(scales)).toMatchObject({ state: 'failed', error: 'wrong-board' });
    expect(usb.writes).toHaveLength(2);
  });

  it("says when there's no firmware to be had, before touching the board, and when the firmware isn't for that board", async () => {
    const gh = fakeGitHub([]);
    gh.setOffline(true);
    const { scales, usb } = await hub({ firmware: new GitHubScaleFirmware(tempDir(), { version: 't', log: silent, fetch: gh.fetch }) });
    await scales.startSetup(usbSetup);
    expect(await finished(scales)).toMatchObject({
      state: 'failed',
      error: 'no-firmware',
      detail: expect.stringMatching(/Couldn't reach GitHub/) as string,
    });
    expect(usb.writes).toEqual([]);
    expect((await scales.info(true)).firmware).toBeNull();

    // GitHub won't show the firmware's releases (its repository isn't public): it says so, rather than "none".
    const hidden = new GitHubScaleFirmware(tempDir(), {
      version: 't',
      log: silent,
      fetch: (async () => new Response('{"message":"Not Found"}', { status: 404 })) as typeof fetch,
    });
    expect(await hidden.refresh(true)).toBeNull();
    expect(hidden.problem()).toMatch(/isn't public/);

    const c6 = await hub({ chip: 'esp32c6' });
    await c6.scales.startSetup(usbSetup);
    expect(await finished(c6.scales)).toMatchObject({
      state: 'failed',
      error: 'wrong-board',
      detail: expect.stringContaining('ESP32C6') as string,
    });
    expect(c6.usb.writes).toEqual([]);
  });

  it('has a scale look for updates and update itself, with betas when it is offered them', async () => {
    const fake = new FakeScale({ onNetwork: 'Brewery', networks: NETWORKS, logEveryMs: 3_600_000, updateStepMs: 5 });
    const { app, scales, pills } = await hub({ fakes: [fake] });
    await scales.startSetup({ via: 'lan', address: fake.address, name: '' });
    await finished(scales);
    // It looked when it started, and says what it found.
    await until(() => scales.get(fake.id)?.update === '1.1.0');
    expect(scales.get(fake.id)).toMatchObject({ firmware: '1.0.0', update: '1.1.0', betas: false, updating: false });
    // And in its reports.
    fake.available = { version: '1.1.1', tag: 'v1.1.1', beta: false, size: 1, url: '' };
    await fake.tick();
    await until(() => scales.get(fake.id)?.update === '1.1.1');
    fake.available = null;

    // Only the owner.
    expect((await app.inject({ method: 'POST', url: `/api/scales/${fake.id}/check` })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `/api/scales/${fake.id}/update` })).statusCode).toBe(403);
    expect((await app.inject({ method: 'PATCH', url: `/api/scales/${fake.id}`, payload: { betas: true } })).statusCode).toBe(403);

    // Betas are the scale's own setting.
    const betas = await app.inject({ method: 'PATCH', url: `/api/scales/${fake.id}`, headers: owner, payload: { betas: true } });
    expect(betas.statusCode).toBe(200);
    expect(betas.json<ScaleBoard>()).toMatchObject({ betas: true });
    expect(fake.update).toEqual({ betas: true, check: true });
    const checked = await app.inject({ method: 'POST', url: `/api/scales/${fake.id}/check`, headers: owner });
    expect(checked.statusCode).toBe(200);
    expect(checked.json<ScaleBoard>()).toMatchObject({ update: '1.2.0-beta.1', betas: true });

    // Updating: it downloads and installs it, restarts, and comes back on it.
    const updated = await app.inject({ method: 'POST', url: `/api/scales/${fake.id}/update`, headers: owner });
    expect(updated.statusCode).toBe(200);
    expect(updated.json<ScaleBoard>()).toMatchObject({ firmware: '1.2.0-beta.1', update: null, updating: false, error: null });
    expect(fake.firmware).toBe('1.2.0-beta.1');
    expect(fake.events).toContain('update to 1.2.0-beta.1');
    expect(pills.get(scaleDeviceId(fake.id, 0))!.info.firmware).toBe('1.2.0-beta.1');
    // Nothing newer now.
    expect((await app.inject({ method: 'POST', url: `/api/scales/${fake.id}/update`, headers: owner })).statusCode).toBe(404);

    // Betas off again.
    const off = await app.inject({ method: 'PATCH', url: `/api/scales/${fake.id}`, headers: owner, payload: { betas: false } });
    expect(off.json<ScaleBoard>()).toMatchObject({ betas: false });
    expect(fake.update.betas).toBe(false);
  });

  it('notices an update that fails straight away, every time, even with the same error as the last', async () => {
    const fake = new FakeScale({ onNetwork: 'Brewery', networks: NETWORKS, logEveryMs: 3_600_000, updateStepMs: 5 });
    const { app, scales } = await hub({ fakes: [fake] });
    await scales.startSetup({ via: 'lan', address: fake.address, name: '' });
    await finished(scales);
    fake.updateFailsAt = 'start';
    for (let i = 0; i < 2; i++) {
      fake.updateFails = "Couldn't download the firmware: no DNS";
      const started = Date.now();
      const res = await app.inject({ method: 'POST', url: `/api/scales/${fake.id}/update`, headers: owner });
      expect(res.statusCode).toBe(502);
      expect(res.json<{ error: string }>().error).toContain('no DNS');
      expect(Date.now() - started).toBeLessThan(2000);
    }
    expect(fake.firmware).toBe('1.0.0');
    expect(scales.get(fake.id)).toMatchObject({ updating: false, error: expect.stringContaining('no DNS') as string });
  });

  it("says why a scale's update didn't work", async () => {
    const fake = new FakeScale({ onNetwork: 'Brewery', networks: NETWORKS, logEveryMs: 3_600_000, updateStepMs: 5 });
    const { app, scales } = await hub({ fakes: [fake] });
    await scales.startSetup({ via: 'lan', address: fake.address, name: '' });
    await finished(scales);
    fake.updateFails = "Couldn't download the firmware: connection reset";
    expect(scales.get(fake.id)).toMatchObject({ update: '1.1.0' });
    const res = await app.inject({ method: 'POST', url: `/api/scales/${fake.id}/update`, headers: owner });
    expect(res.statusCode).toBe(502);
    expect(res.json<{ error: string }>().error).toContain('connection reset');
    expect(scales.get(fake.id)).toMatchObject({
      firmware: '1.0.0',
      update: '1.1.0',
      updating: false,
      error: expect.stringContaining('connection reset') as string,
    });
    expect(fake.firmware).toBe('1.0.0');
  });
});

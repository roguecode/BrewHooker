import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import pino from 'pino';
import type { HubSettings } from '@rapthooker/shared';
import { loadConfig } from './config.js';
import { Store } from './db.js';
import { ClockGuard } from './clock.js';
import { PillService } from './pills.js';
import { BrewService } from './brews.js';
import { KegService } from './kegs.js';
import { WebhookService } from './webhooks.js';
import { AlertService } from './alerts.js';
import { PushService, loadVapidKeys } from './push.js';
import { Maintenance } from './maintenance.js';
import { applyPendingRestore } from './restore.js';
import { clearRepairMark, LAST_REPAIR_KEY, markForRepair, repairAtStart } from './repair.js';
import { keepPreUpdateCopy } from './backup/files.js';
import { isDamageError } from './backup/check.js';
import { USB_DIR } from './backup/usb.js';
import { buildServer } from './server.js';
import { Settings } from './settings.js';
import { MqttService } from './mqtt.js';
import { ChannelService } from './channels.js';
import { UpdateService } from './updates.js';
import { SystemService } from './system.js';
import { TokenService } from './tokens.js';
import { LogBuffer } from './logbuffer.js';
import { BluezScanner } from './ble/bluez.js';
import { MockListener, MockScanner } from './ble/mock.js';
import { OffScanner, UnavailableScanner, type Scanner } from './ble/scanner.js';
import { CompositeScanner } from './ble/composite.js';
import { BluezListener } from './ble/listener.js';
import { BluetoothRecorder } from './ble/recording.js';
import { RelayHub } from './ble/relays.js';
import { createScreens } from './screens/index.js';
import { FakeScreen } from './screens/simulator.js';
import { IspindelService } from './ispindel/service.js';
import { FakeIspindel } from './ispindel/simulator.js';
import { createScales } from './scales/index.js';
import { FakeScale } from './scales/simulator.js';
import { detectPlatform } from './system/platform.js';

declare const __RAPTHOOKER_VERSION__: string | undefined;
declare const __RAPTHOOKER_BUILD__: { commit: string | null; changes: boolean; builtAt: number } | undefined;
const VERSION = typeof __RAPTHOOKER_VERSION__ === 'string' ? __RAPTHOOKER_VERSION__ : '0.3.0-dev';
const BUILD = typeof __RAPTHOOKER_BUILD__ === 'object' ? __RAPTHOOKER_BUILD__ : undefined;

/** The data folder, once known: starting on a damaged database leaves a note there to repair it. */
let dataDir: string | null = null;

// node:sqlite still prints an experimental warning on some Node versions; it's expected.
const emitWarning = process.emitWarning.bind(process);
process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
  const text = typeof warning === 'string' ? warning : warning.message;
  if (/SQLite is an experimental feature/i.test(text)) return;
  (emitWarning as (...a: unknown[]) => void)(warning, ...rest);
}) as typeof process.emitWarning;

async function main(): Promise<void> {
  const logs = new LogBuffer();
  const log = pino(
    { level: process.env.LOG_LEVEL ?? 'info' },
    // Each stream passes everything the logger lets through (a stream without a level only takes info and up).
    pino.multistream([
      { level: 'trace', stream: process.stdout },
      { level: 'trace', stream: { write: (line: string) => logs.write(line) } },
    ]),
  );
  // One misbehaving part must not stop the recording.
  process.on('unhandledRejection', (reason) => {
    log.error({ err: reason instanceof Error ? reason.stack : String(reason) }, 'unhandled promise rejection');
  });

  // Built: <root>/server/rapthooker.cjs with the app in <root>/web/dist. Development: src/server and src/web/dist.
  const here = dirname(resolve(process.argv[1] ?? '.'));
  const { config, path: configPath } = loadConfig(resolve(here, '..', 'web', 'dist'));
  if (!configPath) log.warn('No rapthooker.config.json: development mode with simulated pills');
  mkdirSync(config.dataDir, { recursive: true });
  dataDir = config.dataDir;

  // A backup the owner chose replaces a damaged database just as well.
  if (applyPendingRestore(config.dataDir, log.child({ svc: 'restore' }))) clearRepairMark(config.dataDir);
  const repair = await repairAtStart({
    dataDir: config.dataDir,
    backupDir: config.backup.dir || join(config.dataDir, 'backups'),
    usbDir: USB_DIR,
    host: config.host,
    port: config.port,
    version: VERSION,
    log: log.child({ svc: 'repair' }),
  });
  // An update that changes how the data is stored keeps a copy of it from before (listed with the backups).
  const store = new Store(join(config.dataDir, 'rapthooker.db'), {
    beforeUpgrade: (copyTo, from, to) => {
      const copy = keepPreUpdateCopy(config.dataDir, copyTo);
      log.warn({ from, to, copy }, 'upgrading the database; a copy of it from before is kept');
      return copy;
    },
  });
  if (repair.repaired) store.setMeta(LAST_REPAIR_KEY, JSON.stringify(repair.repaired));
  const clock = ClockGuard.forPlatform(config.clock.maxSyncWaitMin * 60_000);
  if (!clock.trusted) log.warn("the clock hasn't been synced yet: readings are held until it is");
  const settings = new Settings(store);
  if (store.created) settings.nameNewHub();
  // A hub set up on its own screen or from a phone (an ESP32 board): the name and units chosen there.
  const machine = detectPlatform();
  machine.onSetupChoices?.((choices) => settings.setHub({ ...settings.hub(), ...choices }));
  const pills = new PillService(store, clock, log.child({ svc: 'pills' }), Date.now, { holdMs: 2500 });
  const brews = new BrewService(store, pills, log.child({ svc: 'brews' }));
  brews.abvFormula = () => settings.hub().abvFormula;
  brews.analyseInSlices = machine.slow;
  pills.brewOf = (id) => brews.activeFor(id);
  const kegs = new KegService(store, pills, log.child({ svc: 'kegs' }));
  pills.load();
  brews.load();
  kegs.load();
  const webhooks = new WebhookService(
    store,
    { pills, brews, kegs, clockTrusted: () => clock.trusted, version: VERSION, hubName: () => settings.hub().name },
    log.child({ svc: 'webhooks' }),
  );
  webhooks.load();
  const push = new PushService(store, loadVapidKeys(config.dataDir), config.push.subject, log.child({ svc: 'push' }));
  const channels = new ChannelService(store, log.child({ svc: 'channels' }));
  channels.load();
  const alerts = new AlertService(
    store,
    { pills, brews, units: () => settings.units(), decimals: () => settings.decimals(), clockTrusted: () => clock.trusted },
    push,
    log.child({ svc: 'alerts' }),
    channels,
  );
  alerts.load();
  const maintenance = new Maintenance(store, log.child({ svc: 'maintenance' }), {
    backupDir: config.backup.dir,
    backupTime: config.backup.time,
    keep: config.backup.keep,
    rawRetentionDays: config.rawRetentionDays,
    dataDir: config.dataDir,
    settings,
    pills,
    brews,
  });
  const mqtt = new MqttService({ pills, brews, settings, version: VERSION }, log.child({ svc: 'mqtt' }));
  const updates = new UpdateService(VERSION, settings, log.child({ svc: 'updates' }), {
    dataDir: config.dataDir,
    store,
    build: BUILD,
    // Without the build's stamp, this is the dev server running the source.
    fromSource: BUILD === undefined,
    asset: machine.updateAsset ?? undefined,
  });
  const tokens = new TokenService(store);

  const bt = config.bluetooth;
  // The hub's own Bluetooth, made afresh each time it's switched on in Settings.
  const makeRadio = (): Scanner => {
    if (!bt.enabled) return new OffScanner('config');
    if (!settings.hub().bluetooth) return new OffScanner('settings');
    if (bt.mock) return new MockScanner();
    if (process.platform !== 'linux') {
      return new UnavailableScanner('Bluetooth needs Linux with BlueZ (or set bluetooth.mock in the config to simulate pills)');
    }
    return new BluezScanner(log.child({ svc: 'ble' }), {
      adapters: bt.adapters,
      adapter: bt.adapter,
      scanMode: bt.scanMode,
      // Pills being recorded that the hub's own Bluetooth should hear: heard in the last day, and not only by relays.
      expectPills: () =>
        scanner.radioExpects(
          pills
            .list()
            .filter((p) => !p.archived)
            .map((p) => ({ address: p.address, lastHeardAt: p.live.lastHeardAt })),
        ),
      dataDir: config.dataDir,
    });
  };
  // Relays (an ESP32 posting what it hears to /api/relay) feed the same stream as the hub's own Bluetooth.
  const scanner = new CompositeScanner(makeRadio(), new RelayHub(log.child({ svc: 'relays' })));
  // Recordings of everything nearby (Settings > Bluetooth), for adding devices the hub doesn't know yet.
  const recorder = new BluetoothRecorder({
    listen: () => {
      const radio = scanner.radio.status;
      if (radio.state === 'off') {
        return radio.offBy === 'config'
          ? "The hub's Bluetooth is switched off in its config file (bluetooth.enabled)"
          : "The hub's Bluetooth is switched off in Settings";
      }
      if (radio.state === 'mock') return new MockListener(scanner);
      if (radio.state === 'unavailable') return radio.error ?? 'Bluetooth is unavailable';
      const configured = bt.adapters?.length ? bt.adapters : bt.adapter ? [bt.adapter] : [];
      return new BluezListener(log.child({ svc: 'ble-recording' }), { adapters: radio.adapters.length ? radio.adapters : configured });
    },
    scanner,
    log: log.child({ svc: 'ble-recording' }),
    version: VERSION,
  });
  // shutdown is defined below; restart is only ever called once the hub is running.
  const system = new SystemService(config, store, log.child({ svc: 'system' }), {
    scanner,
    clock,
    maintenance,
    restart: () => void shutdown('restart'),
  });
  // iSpindels' and scales' set-up share the screens' Wi-Fi control (one thing on a hotspot at a time).
  const fakeIspindels: FakeIspindel[] = [];
  const fakeScales: FakeScale[] = [];
  let ispindelBusy = (): boolean => false;
  let scaleBusy = (): boolean => false;
  const { screens, fakes, wifi, esptool } = createScreens({
    config,
    store,
    settings,
    system,
    log: log.child({ svc: 'screens' }),
    hotspots: () => [...fakeIspindels, ...fakeScales],
    wifiBusy: () => ispindelBusy() || scaleBusy(),
  });
  screens.load();
  if (config.screens.wifi === 'mock') {
    // A pretend "Smart weather clock" and a pretend GeekMagic Ultra, on their stock firmware, ready to be set up.
    for (const opts of [{}, { stockKind: 'geekmagic' as const, mac: '02:52:48:00:00:02' }]) {
      const fake = new FakeScreen({ networks: { Brewery: 'hops-and-barley' }, ...opts });
      await fake.start();
      fakes.push(fake);
    }
    // A pretend iSpindel in setup mode, ready to be set up from Add device; it then sends a reading a minute.
    const spindel = new FakeIspindel({ networks: { Brewery: 'hops-and-barley' }, postEveryMs: 60_000 });
    await spindel.start();
    fakeIspindels.push(spindel);
  }
  const { hubUrl } = config.screens;
  const ispindel = new IspindelService({
    store,
    tokens,
    pills,
    wifi,
    addresses: hubUrl ? async () => [{ kind: 'lan', url: hubUrl }] : () => system.addresses({ tailscale: false }),
    screensBusy: () => screens.busy() || scaleBusy(),
    log: log.child({ svc: 'ispindel' }),
  });
  ispindelBusy = () => ispindel.busy();
  const { scales } = createScales({
    config,
    store,
    pills,
    tokens,
    settings,
    system,
    wifi,
    esptool,
    log: log.child({ svc: 'scales' }),
    version: VERSION,
    wifiBusy: () => screens.busy() || ispindel.busy(),
    clockTrusted: () => clock.trusted,
    fakes: fakeScales,
  });
  scaleBusy = () => scales.busy();
  scales.load();
  if (config.screens.wifi === 'mock') {
    // Pretend RogueBrew Scales: one in setup mode, one already on the network that nobody has, ready to be set up from
    // Add device, and one another hub ("Shed") has, to take over with its setup code (BREWDAY234, like them all) or by
    // pressing BOOT (pressed for you after 10 s). They report every 15 seconds once they're the hub's, and open their
    // hotspot for 2 minutes when they start, as the firmware does. Each has newer pretend firmware to update itself to.
    for (const opts of [
      {},
      { mac: '02:42:48:00:00:04', onNetwork: 'Brewery', platforms: 2, autoPressMs: 3000 },
      { mac: '02:42:48:00:00:05', onNetwork: 'Brewery', autoPressMs: 10_000 },
    ]) {
      const fake = new FakeScale({
        networks: { Brewery: 'hops-and-barley' },
        logEveryMs: 15_000,
        startHotspotMs: 120_000,
        wanderG: 350,
        ...opts,
      });
      if (opts.mac === '02:42:48:00:00:05') Object.assign(fake, { token: 'another-hubs-key-0123456789', hub: 'Shed', name: 'Shed scale' });
      await fake.start();
      fakeScales.push(fake);
    }
  }

  const guarded = (what: string, fn: () => void) => {
    try {
      fn();
    } catch (err) {
      log.error({ err: (err as Error).stack ?? String(err) }, `${what} failed`);
    }
  };
  scanner.on('advert', (advert) => guarded('handling an advert', () => pills.handleAdvert(advert)));
  pills.on('reading', (pillId: string, reading) => {
    guarded('updating the brew', () => brews.onReading(pillId, reading));
    guarded('checking alerts', () => alerts.evaluatePill(pillId));
    guarded('publishing to MQTT', () => mqtt.onReading(pillId, reading));
    void webhooks.tick();
  });
  pills.on('offsets', (pillId: string) => guarded('refreshing the brew', () => brews.refresh(pillId)));
  settings.on('hub', () => guarded('updating brew ABV', () => brews.refreshAbv()));
  // Switching Bluetooth on or off in Settings takes effect straight away (a config file that switches it off wins).
  let radioOn = settings.hub().bluetooth;
  settings.on('hub', (hub: HubSettings) => {
    if (!bt.enabled || hub.bluetooth === radioOn) return;
    radioOn = hub.bluetooth;
    log.info(radioOn ? 'bluetooth switched on in Settings' : 'bluetooth switched off in Settings');
    scanner.setRadio(makeRadio()).catch((err: Error) => log.error({ err: err.message }, 'bluetooth failed to start'));
  });
  pills.on('removed', (pillId: string) => brews.forgetPill(pillId));
  clock.on('trusted', ({ synced }: { synced: boolean }) => {
    log.info({ synced }, synced ? 'clock synced' : 'gave up waiting for the clock to sync; using it as it is');
    void webhooks.tick();
    scales.clockNowTrusted();
  });

  const app = await buildServer(
    {
      config,
      store,
      pills,
      brews,
      webhooks,
      alerts,
      push,
      maintenance,
      scanner,
      clock,
      settings,
      mqtt,
      channels,
      updates,
      system,
      tokens,
      screens,
      ispindel,
      kegs,
      scales,
      recorder,
      logs,
      version: VERSION,
      startedAt: Date.now(),
    },
    { logger: log },
  );

  clock.start();
  pills.start();
  webhooks.start();
  alerts.start();
  maintenance.start();
  updates.start();
  system.start();
  screens.start();
  ispindel.start();
  scales.start();
  void mqtt.start().catch((err: Error) => log.error({ err: err.message }, 'MQTT failed to start'));
  await scanner.start().catch((err: Error) => log.error({ err: err.message }, 'bluetooth failed to start'));
  try {
    await app.listen({ host: config.host, port: config.port });
  } catch (err) {
    // A machine without IPv6 can't listen on `::`; IPv4 alone will do.
    const code = (err as NodeJS.ErrnoException).code;
    if (config.host !== '::' || (code !== 'EAFNOSUPPORT' && code !== 'EADDRNOTAVAIL')) throw err;
    await app.listen({ host: '0.0.0.0', port: config.port });
  }
  log.info(
    {
      version: VERSION,
      config: configPath ?? '(development defaults)',
      dataDir: config.dataDir,
      pills: pills.list().length,
      ble: scanner.status.state,
    },
    'BrewHooker started',
  );
  // An ESP32 board says why it started, so a crash or a power dip shows in Settings → Logs.
  const started = machine.startedAfter;
  if (started) log[started.unexpected ? 'warn' : 'info'](started.crash ? { crash: started.crash } : {}, `started after ${started.reason}`);
  system.ready();
  repair.done();

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    log.info({ signal }, 'shutting down');
    clock.stop();
    pills.stop();
    alerts.stop();
    updates.stop();
    system.stop();
    screens.stop();
    ispindel.stop();
    scales.stop();
    for (const fake of fakes) await fake.stop();
    for (const fake of fakeIspindels) await fake.stop();
    for (const fake of fakeScales) await fake.stop();
    await webhooks.stop();
    await mqtt.stop().catch(() => undefined);
    await recorder.stop().catch(() => undefined);
    await scanner.stop().catch(() => undefined);
    await app.close().catch(() => undefined);
    await maintenance.stop();
    store.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err: unknown) => {
  console.error(err);
  if (dataDir && isDamageError(err)) {
    try {
      markForRepair(dataDir, { by: 'start', error: err instanceof Error ? err.message : String(err) });
      console.error('The database is damaged: BrewHooker repairs it when it next starts (as a service, in a few seconds).');
    } catch (e) {
      console.error(`Couldn't note that the database needs repairing: ${(e as Error).message}`);
    }
  }
  process.exit(1);
});

import { join } from 'node:path';
import type { FoundScale, UsbStatus } from '@rapthooker/shared';
import type { Config } from '../config.js';
import type { Store } from '../db.js';
import type { Logger } from '../log.js';
import type { PillService } from '../pills.js';
import { resolveScreen } from '../screens/discovery.js';
import type { EsptoolFlasher } from '../screens/usb/esptool.js';
import { UsbError } from '../screens/usb/types.js';
import type { WifiController } from '../screens/wifi/types.js';
import type { Settings } from '../settings.js';
import type { SystemService } from '../system.js';
import type { TokenService } from '../tokens.js';
import { browseScales } from './discovery.js';
import { FolderScaleFirmware, GitHubScaleFirmware, type ScaleFirmwareSource } from './firmware-source.js';
import { ScaleService } from './service.js';
import { MockScaleFirmware, MockScaleUsb, type FakeScale } from './simulator.js';
import type { ScaleUsb } from './usb.js';

export { ScaleError, ScaleService } from './service.js';

/**
 * Where the firmware for boards set up over USB comes from: a folder of images if RAPTHOOKER_SCALE_FIRMWARE names one
 * (a firmware checkout's bin/), pretend firmware in mock mode, else the firmware's releases on GitHub (kept in
 * <dataDir>/scale-firmware once downloaded).
 */
export function scaleFirmwareSource(config: Config, opts: { version: string; log: Logger; env?: NodeJS.ProcessEnv }): ScaleFirmwareSource {
  const folder = (opts.env ?? process.env).RAPTHOOKER_SCALE_FIRMWARE?.trim();
  if (folder) {
    opts.log.info({ folder }, 'scale firmware comes from a folder (RAPTHOOKER_SCALE_FIRMWARE)');
    return new FolderScaleFirmware(folder);
  }
  if (config.screens.usb === 'mock') return new MockScaleFirmware();
  return new GitHubScaleFirmware(join(config.dataDir, 'scale-firmware'), { version: opts.version, log: opts.log });
}

/** A hub that doesn't set boards up over USB (switched off in the config, or a test's). */
export class NoScaleUsb implements ScaleUsb {
  readonly name = 'none';
  constructor(private readonly reason: string) {}
  async status(): Promise<UsbStatus> {
    return { canSetUp: false, reason: this.reason, esptool: null, ports: [] };
  }
  identify(): never {
    throw new UsbError('failed', "This hub doesn't set boards up over USB");
  }
  write(): never {
    throw new UsbError('failed', "This hub doesn't set boards up over USB");
  }
  async ask(): Promise<Map<string, string>> {
    return new Map();
  }
  async exchange(): Promise<boolean> {
    return false;
  }
}

/**
 * Whether the hub's flasher can also talk to a scale over the USB ("?RBSCALE" and the set-up line). The ESP32 hub's
 * stands in for esptool and only flashes screens.
 */
function talksToScales(flasher: EsptoolFlasher): boolean {
  const f = flasher as Partial<ScaleUsb>;
  return typeof f.ask === 'function' && typeof f.exchange === 'function';
}

/**
 * The scales service, with the hub's Wi-Fi control (shared with screens and iSpindels) and USB (esptool, shared with
 * screens), or pretend scales and a pretend board in mock mode.
 */
export function createScales(deps: {
  config: Config;
  store: Store;
  pills: PillService;
  tokens: TokenService;
  settings: Settings;
  system: SystemService;
  wifi: WifiController;
  esptool: EsptoolFlasher | null;
  log: Logger;
  /** The hub's version (it says so when it asks GitHub for scale firmware). */
  version: string;
  wifiBusy?: () => boolean;
  /** The hub's clock can be believed (scales are only given its time once it can). */
  clockTrusted?: () => boolean;
  /** Where the pretend scales go (mock mode): the pretend Wi-Fi and network look for them there. */
  fakes?: FakeScale[];
}): { scales: ScaleService; fakes: FakeScale[] } {
  const { config, log } = deps;
  const fakes: FakeScale[] = deps.fakes ?? [];
  const usbMode = config.screens.usb;
  const usb: ScaleUsb =
    usbMode === 'mock'
      ? new MockScaleUsb(
          async (fake) => {
            await fake.start();
            fakes.push(fake);
          },
          { networks: { Brewery: 'hops-and-barley' }, logEveryMs: 15_000 },
        )
      : deps.esptool && talksToScales(deps.esptool)
        ? deps.esptool
        : new NoScaleUsb(deps.esptool ? 'unsupported' : 'off');
  const mock = config.screens.wifi === 'mock' || usbMode === 'mock';
  const { hubUrl } = config.screens;
  const scales = new ScaleService({
    store: deps.store,
    pills: deps.pills,
    tokens: deps.tokens,
    settings: deps.settings,
    wifi: deps.wifi,
    usb,
    firmware: scaleFirmwareSource(config, { version: deps.version, log }),
    addresses: hubUrl ? async () => [{ kind: 'lan', url: hubUrl }] : () => deps.system.addresses({ tailscale: false }),
    lookup: mock ? async (hostname) => fakes.find((f) => f.hostname === hostname && f.online)?.address ?? null : resolveScreen,
    browse: mock
      ? async () =>
          fakes
            .filter((f) => f.online)
            .map((f): FoundScale => ({
              id: f.id,
              model: f.model,
              firmware: f.firmware,
              api: f.api,
              ip: f.address,
              hostname: f.hostname,
              claimed: !!f.token,
              hub: f.hub,
            }))
      : () => browseScales(log),
    wifiBusy: deps.wifiBusy,
    clockTrusted: deps.clockTrusted,
    log,
    rawRetentionDays: config.rawRetentionDays,
  });
  return { scales, fakes };
}

import { existsSync, readFileSync } from 'node:fs';
import { cpus, hostname, totalmem } from 'node:os';
import type { HardwareFeatureId, HardwareFeatureNote, HubPlatform, HubSettings } from '@rapthooker/shared';
import { mdnsName } from './addresses.js';

/** What was chosen when a hub was set up on its own screen or from a phone. */
export interface SetupChoices {
  name?: string;
  units?: HubSettings['units'];
}

/**
 * What the hub runs on, as the machine describes itself, for Settings → Hardware. This is the computer's version (a
 * Raspberry Pi, another Linux machine, Docker, Windows or a Mac); the ESP32 build puts its own in this module's place.
 */
export interface Platform {
  platform: HubPlatform;
  model: string | null;
  os: string | null;
  cpu: string | null;
  memoryBytes: number | null;
  /** The name it answers to on the network: a computer's own hostname (avahi announces it on a Pi). */
  networkName: string | null;
  /** Saves a name to use from the next start, where the hub can change it; null where it can't (a computer). */
  setNetworkName: ((name: string) => void) | null;
  /** A name saved that's used from the next start. */
  networkNamePending: string | null;
  /** Its time zone ("Europe/Berlin"): a computer's own, which its owner sets there. */
  timeZone: string | null;
  /** Sets the time zone from now on, where the hub can (an ESP32 board); null where it can't (a computer). */
  setTimeZone: ((zone: string) => void) | null;
  /**
   * Empties the hub (its data and settings) and restarts it as new, where it can (an ESP32 board, before it goes to
   * someone else); null on a computer, whose owner does that there.
   */
  factoryReset: (() => void) | null;
  /**
   * The hub's own Wi-Fi hotspot, where its password can be set (an ESP32 board without a screen, whose hotspot comes on
   * when it's off its network); null where there's none (a computer) or it shows a new password each time (a screen).
   */
  hotspot: { ssid: string; defaultPassword: boolean; setPassword: (password: string) => void } | null;
  /**
   * Hands over the hub's name and units as they're chosen when it's set up on its own screen or from a phone (an ESP32
   * board), now and whenever they're chosen again; null on a computer.
   */
  onSetupChoices: ((apply: (choices: SetupChoices) => void) => void) | null;
  /**
   * The file a release has to have for this hub to update to it (an ESP32 board's firmware, attached a few minutes
   * after the release is published); null on a computer, which installs the release's archive.
   */
  updateAsset: ((version: string) => string) | null;
  /**
   * Why the machine itself last started (an ESP32 board: switched on, a restart, a crash, a power dip) and what's known
   * of a crash, for the hub's log; null on a computer, whose own logs say.
   */
  startedAfter: { reason: string; unexpected: boolean; crash: string | null } | null;
  /**
   * A small, slow board (an ESP32): heavy work, like fitting a running brew's fermentation curve, is done a slice at a
   * time so the hub keeps answering. False on a computer.
   */
  slow: boolean;
  /** Features this kind of machine hasn't got, whatever the settings. */
  missing: Partial<Record<HardwareFeatureId, HardwareFeatureNote>>;
}

interface Probe {
  exists: (path: string) => boolean;
  read: (path: string) => string;
  platform: NodeJS.Platform;
}

const readText = (path: string): string => {
  try {
    return existsSync(path) ? readFileSync(path, 'utf8') : '';
  } catch {
    return '';
  }
};

export function detectPlatform(probe: Probe = { exists: existsSync, read: readText, platform: process.platform }): Platform {
  const model =
    (probe.read('/proc/device-tree/model') || probe.read('/sys/firmware/devicetree/base/model')).replace(/\0/g, '').trim() || null;
  const docker = probe.exists('/.dockerenv');
  const platform: HubPlatform =
    probe.platform === 'win32'
      ? 'windows'
      : probe.platform === 'darwin'
        ? 'macos'
        : docker
          ? 'docker'
          : model?.startsWith('Raspberry Pi')
            ? 'raspberry-pi'
            : 'linux';
  const os = /^PRETTY_NAME="?([^"\n]*)"?/m.exec(probe.read('/etc/os-release'))?.[1] ?? null;
  let cpu: string | null = null;
  let memoryBytes: number | null = null;
  try {
    const list = cpus();
    cpu = list.length ? `${list.length} × ${list[0]!.model.trim()}` : null;
    memoryBytes = totalmem();
  } catch {
    // Not every machine says.
  }
  const missing: Platform['missing'] = { ownScreen: 'hardware' };
  // A container has no USB sticks or self-updates of its own: the image is updated instead.
  if (docker) Object.assign(missing, { usbBackups: 'hardware', selfUpdate: 'hardware' });
  if (platform === 'windows' || platform === 'macos') missing.usbBackups = 'hardware';
  return {
    platform,
    model,
    os: os ?? (probe.platform === 'linux' ? null : probe.platform),
    cpu,
    memoryBytes,
    networkName: (() => {
      try {
        return mdnsName(hostname());
      } catch {
        return null;
      }
    })(),
    setNetworkName: null,
    networkNamePending: null,
    timeZone: (() => {
      try {
        return Intl.DateTimeFormat().resolvedOptions().timeZone || null;
      } catch {
        return null;
      }
    })(),
    setTimeZone: null,
    factoryReset: null,
    hotspot: null,
    onSetupChoices: null,
    updateAsset: null,
    startedAfter: null,
    slow: false,
    missing,
  };
}

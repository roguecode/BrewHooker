import { HARDWARE_FEATURES, type BleStatus, type HardwareFeature, type HardwareFeatureNote, type HardwareInfo } from '@rapthooker/shared';
import type { Platform } from './platform.js';

/** What the hub's services can say about the machine, now. */
export interface HardwareState {
  ble: BleStatus;
  /** It can join screens' and iSpindels' hotspots (NetworkManager, netsh...), and why not. */
  wifi: { canSetUp: boolean; reason: string | null };
  /** It can put firmware on boards plugged into its USB (esptool). */
  usb: boolean;
  /** It can update itself (installed with the installer). */
  selfUpdate: boolean;
}

const feature = (id: HardwareFeature['id'], note: HardwareFeatureNote | null): HardwareFeature => ({ id, available: note === null, note });

/** Settings → Hardware: what the machine can do, from what it is and how its services are doing. */
export function hardwareInfo(p: Platform, state: HardwareState): HardwareInfo {
  const wifiNote: HardwareFeatureNote | null = state.wifi.canSetUp
    ? null
    : state.wifi.reason === 'off'
      ? 'off'
      : state.wifi.reason === 'unsupported-os'
        ? 'hardware'
        : 'setup';
  const live: Partial<Record<HardwareFeature['id'], HardwareFeatureNote | null>> = {
    bluetooth: state.ble.state === 'off' ? 'off' : state.ble.state === 'unavailable' ? 'hardware' : null,
    screenSetup: state.usb ? null : wifiNote,
    ispindelSetup: wifiNote,
    selfUpdate: state.selfUpdate ? null : 'setup',
  };
  return {
    platform: p.platform,
    model: p.model,
    os: p.os,
    cpu: p.cpu,
    memoryBytes: p.memoryBytes,
    networkName: p.networkName,
    networkNameEditable: p.setNetworkName !== null,
    networkNamePending: p.networkNamePending,
    timeZone: p.timeZone,
    timeZoneEditable: p.setTimeZone !== null,
    factoryResettable: p.factoryReset !== null,
    // What the machine can't do comes first; then what its services say.
    features: HARDWARE_FEATURES.map((id) => feature(id, p.missing[id] ?? live[id] ?? null)),
  };
}

import { closeSync, mkdtempSync, openSync, rmSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import pino from 'pino';
import { Store } from '../db.js';
import { IspindelService } from '../ispindel/service.js';
import type { PillService } from '../pills.js';
import { ScreenManager } from '../screens/manager.js';
import { NoUsb } from '../screens/usb/types.js';
import { NoWifi, type WifiController } from '../screens/wifi/types.js';
import type { Settings } from '../settings.js';
import type { TokenService } from '../tokens.js';

export const silent = pino({ level: 'silent' });

/** An iSpindel service with no Wi-Fi control (and no hotspots), for tests about other things. */
export function testIspindel(
  store: Store,
  tokens: TokenService,
  pills: PillService,
  opts: { wifi?: WifiController; addresses?: () => Promise<{ kind: 'lan'; url: string }[]>; fast?: boolean; now?: () => number } = {},
): IspindelService {
  return new IspindelService({
    store,
    tokens,
    pills,
    wifi: opts.wifi ?? new NoWifi('off'),
    addresses: opts.addresses ?? (async () => [{ kind: 'lan', url: 'http://192.168.1.20:8080' }]),
    screensBusy: () => false,
    log: silent,
    fast: opts.fast,
    now: opts.now,
  });
}

/** A screens service with no screens and no Wi-Fi control, for tests about other things. */
export function testScreens(store: Store, settings: Settings): ScreenManager {
  return new ScreenManager({
    store,
    settings,
    log: silent,
    wifi: new NoWifi('off'),
    usb: new NoUsb('off'),
    firmware: new Map(),
    addresses: async () => [],
    lookup: async () => null,
    browse: async () => [],
  });
}

export function tempStore(): { store: Store; dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'rapthooker-test-'));
  const store = new Store(join(dir, 'test.db'));
  return {
    store,
    dir,
    cleanup: () => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** A pill with readings and alert rules, the rules spread over a few pages of their own. */
export function fillStore(store: Store, readings = 200): void {
  store.savePill('pill-1', 'F0:0D:5E:ED:00:03', { name: 'Lager' }, 1);
  for (let i = 0; i < readings; i++) {
    store.addReading('pill-1', {
      ts: 1_800_000_000_000 + i * 60_000,
      sg: 1.05 - i / 1e5,
      temp: 12,
      velocity: null,
      battery: 90,
      rssi: -60,
      x: null,
      y: null,
      z: null,
      flags: 0,
    });
  }
  const rule = store.db.prepare('INSERT INTO alert_rules (id, json, created_at) VALUES (?, ?, ?)');
  for (let i = 0; i < 12; i++) {
    rule.run(`rule-${i}`, JSON.stringify({ name: `Too warm ${i}`, kind: 'temp_above', threshold: 20 + i, message: 'x'.repeat(400) }), i);
  }
}

/** Overwrites the start of a table's first page, as a failing SD card can: reading the table then fails. Close it first. */
export function damageTable(file: string, table: string): void {
  const db = new DatabaseSync(file);
  let at: number;
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const { rootpage } = db.prepare('SELECT rootpage FROM sqlite_master WHERE name = ?').get(table) as { rootpage: number };
    const { page_size } = db.prepare('PRAGMA page_size').get() as { page_size: number };
    at = (rootpage - 1) * page_size;
  } finally {
    db.close();
  }
  const fd = openSync(file, 'r+');
  try {
    writeSync(fd, Buffer.alloc(48, 0xa5), 0, 48, at);
  } finally {
    closeSync(fd);
  }
}

/** Real payloads captured from a RAPT Pill (manufacturer data after the company id). */
export const CAPTURED = {
  metricsFalling: '5054020001bc09485c929b4483d4ae291b3203f79e6400',
  metricsRising: '50540200013e7ddf07929b4483d26d291d31f6f7b36400',
  /** Lying on its side out of liquid: the gravity it works out from its tilt is meaningless (0.2057). */
  metricsOutOfLiquid: '5054020001434f6dd6900b434dbd57415dfed102346400',
  firmware: '4732303235303331395f3035353534325f62333738386261',
  deviceType: '50546450696c6c4731',
  /** A RAPT Bluetooth Thermometer's iBeacon (after Apple's company id), at rest: 15.3 °C by the RAPT app. */
  thermometerRest: '02154b6567b722314977852625b74c616e64481d400000',
  /** In warm water (32.4 °C) and iced water (0.0 °C) by the RAPT app. */
  thermometerWarm: '02154b6567b722314977852625b74c616e644c63400000',
  thermometerIced: '02154b6567b722314977852625b74c616e64444a400000',
};

/**
 * Real encrypted `PT B1` adverts from a RAPT Pressure Controller in regulator mode (issue #61): 28.1 °C then 28.0 °C,
 * both at 32.3 psi, by its thingName (which isn't here, and mustn't be). Its address, and the MAC in them, are made up.
 */
export const CAPTURED_PRESSURE_CONTROLLER = {
  address: '68:EE:8F:12:34:86',
  adverts: ['5054b168ee8f123484f3d5ffca669d83be98fd', '5054b168ee8f1234843c2dcf97a8edcaab0426'],
};

/**
 * Real posts from an iSpindel on firmware 6.5.1 (HTTP service), lying flat on a table. The first came straight after
 * it was set up (it says its interval is 1 then), the second 2.4 s later. Its User-Agent was ESP8266HTTPClient.
 */
export const CAPTURED_ISPINDEL = {
  afterSetup:
    '{"name":"2-yolandi_[SG]","ID":6592575,"token":"test-token","angle":87.64426,"temperature":16.5625,"temp_units":"C","battery":4.134515,"gravity":1.11283,"interval":1,"RSSI":-56}',
  flat: '{"name":"2-yolandi_[SG]","ID":6592575,"token":"test-token","angle":87.60577,"temperature":16.5625,"temp_units":"C","battery":4.129301,"gravity":1.112757,"interval":30,"RSSI":-53}',
};

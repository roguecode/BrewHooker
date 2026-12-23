import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ALERT_NOTE_MS, DEFAULT_HUB_SETTINGS } from '@rapthooker/shared';
import { ClockGuard } from '../clock.js';
import {
  COMPACT_AFTER_UPGRADE_KEY,
  IncompatibleDatabaseError,
  MIGRATION_HASHES_KEY,
  MIGRATIONS,
  MIN_SCHEMA_KEY,
  migrationHash,
  ROLLUP_MS,
  Store,
  tiltOf,
} from '../db.js';
import { keepPreUpdateCopy, PRE_UPDATE_KEEP } from '../backup/files.js';
import { Maintenance } from '../maintenance.js';
import { PillService } from '../pills.js';
import { Settings } from '../settings.js';
import { APPLE_COMPANY_ID, RAPT_COMPANY_ID, encodeRaptLaser, encodeRaptThermometer } from '../ble/rapt.js';
import { encodeTilt } from '../ble/tilt.js';
import { CAPTURED, silent } from './helpers.js';

/**
 * People's brewing history lives in this database: an update must never lose or change any of it. These tests start
 * from a database as a released version left it and check that this version keeps every row and value.
 */

let dir = '';
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = '';
});

const tempDir = () => (dir = mkdtempSync(join(tmpdir(), 'rapthooker-storage-')));

const PILL = '08b61f452f66';
const DAY = 86_400_000;
const T0 = Date.UTC(2026, 6, 1);

/**
 * A database as RaptHooker 0.2.0 and 0.3.0 (schema 3) left it, with something in every table. Keep it as it is when
 * adding a migration: it's what people's hubs have.
 */
function schema3Database(file: string): void {
  const db = new DatabaseSync(file);
  for (const sql of MIGRATIONS.slice(0, 3)) db.exec(sql);
  db.exec('PRAGMA user_version = 3');
  const pill = {
    name: 'Hazy IPA',
    color: '#a78bfa',
    archived: false,
    offsets: { gravity: -0.001, temperature: 0.4 },
    model: { gravitySource: 'pill', tiltPoints: [], velocitySource: 'pill', velocityHours: 24, smoothing: 'off' },
    order: 0,
    info: { firmware: '20250319_055542_b3788ba', deviceType: 'PillG1', payloadVersion: 2 },
  };
  db.prepare('INSERT INTO pills (id, address, json, created_at) VALUES (?, ?, ?, ?)').run(
    PILL,
    '08:B6:1F:45:2F:66',
    JSON.stringify(pill),
    T0,
  );
  const reading = db.prepare(
    'INSERT INTO readings (pill_id, ts, sg, temp, velocity, battery, rssi, x, y, z, flags) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  reading.run(PILL, T0 + 60_000, 1.0546, 20.06, -2.5, 87.5, -61, 410.5, -12.25, 920.0625, 0);
  reading.run(PILL, T0 + 120_000, 1.0544, 20.1, null, 87.5, null, 411, -12, 920, 0);
  // Out of the liquid: kept, but flagged.
  reading.run(PILL, T0 + 180_000, 0.2, 21.3, null, 87, -70, 1000, 0, 5, 1);
  // Older readings were pruned: only their 15-minute averages are left.
  db.prepare(
    `INSERT INTO rollups (pill_id, bucket, n, sg, temp, velocity, velocity_n, battery, rssi, rssi_n, x, y, z, sg_all, sg_n)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(PILL, T0 - DAY, 4, 3 * 1.06, 4 * 19.5, -7.5, 3, 4 * 90, -240, 4, 4 * 400, 4 * -10, 4 * 925, 3 * 1.06 + 0.3, 3);
  db.prepare('INSERT INTO brews (id, pill_id, started_at, ended_at, json, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
    'brew1',
    PILL,
    T0 - DAY,
    null,
    JSON.stringify({ name: 'Hazy IPA #4', style: 'NEIPA', notes: '', og: null, targetFg: 1.012 }),
    T0 - DAY,
  );
  db.prepare('INSERT INTO brew_events (id, brew_id, at, kind, text) VALUES (?, ?, ?, ?, ?)').run('ev1', 'brew1', T0, 'dryhop', 'Citra');
  db.prepare('INSERT INTO webhooks (id, json, created_at, updated_at) VALUES (?, ?, ?, ?)').run('hook1', '{"name":"Brewfather"}', T0, T0);
  db.prepare(
    `INSERT INTO webhook_state (webhook_id, pill_id, last_sent_at, last_reading_ts, last_ok, failures, retry_at, last_gravity, last_temp, cursor_ts)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run('hook1', PILL, T0, T0 + 60_000, 1, 0, null, 1.0546, 20.06, T0 + 60_000);
  db.prepare(
    `INSERT INTO webhook_deliveries (webhook_id, pill_id, at, ok, status, duration_ms, method, url, request_body, response_body, error, test)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run('hook1', PILL, T0, 1, 200, 120, 'POST', 'https://example.com/hook', '{}', 'ok', null, 0);
  db.prepare('INSERT INTO alert_rules (id, json, created_at) VALUES (?, ?, ?)').run('rule1', '{"kind":"battery_below"}', T0);
  db.prepare('INSERT INTO alert_state (rule_id, pill_id, active, last_fired_at) VALUES (?, ?, ?, ?)').run('rule1', PILL, 1, T0);
  db.prepare('INSERT INTO alert_events (rule_id, rule_name, pill_id, at, kind, message, value) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    'rule1',
    'Battery low',
    PILL,
    T0,
    'fired',
    'Battery at 9%',
    9,
  );
  db.prepare('INSERT INTO push_subs (endpoint, json, user, created_at) VALUES (?, ?, ?, ?)').run('https://push.example', '{}', 'owner', T0);
  db.prepare('INSERT INTO api_tokens (id, name, scope, hash, hint, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    'tok1',
    'Home Assistant',
    'read',
    'hash',
    'abcd',
    T0,
    null,
  );
  db.prepare('INSERT INTO channels (id, json, created_at, last_at, last_ok, last_error) VALUES (?, ?, ?, ?, ?, ?)').run(
    'ch1',
    '{"kind":"ntfy"}',
    T0,
    null,
    null,
    null,
  );
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('hub', '{"name":"Brewery"}');
  db.close();
}

type Rows = Record<string, Record<string, unknown>[]>;

const THERMO = 'd02625b44895';

/**
 * A database as RaptHooker 0.7.0 and 0.8.0 (schema 5) left it: schema 3's, upgraded, plus a RAPT Thermometer with a
 * reading and its rollup (NULLs, and the *_missing counts from v4) and a screen. Keep it as it is when adding a
 * migration.
 */
function schema5Database(file: string): void {
  schema3Database(file);
  const db = new DatabaseSync(file);
  for (const sql of MIGRATIONS.slice(3, 5)) db.exec(sql);
  db.exec('PRAGMA user_version = 5');
  db.prepare('INSERT INTO pills (id, address, json, created_at) VALUES (?, ?, ?, ?)').run(
    THERMO,
    'D0:26:25:B4:48:95',
    JSON.stringify({
      kind: 'thermometer',
      name: 'Fridge',
      color: '#f472b6',
      archived: false,
      offsets: { gravity: 0, temperature: 0.2 },
      model: { gravitySource: 'pill', tiltPoints: [], velocitySource: 'pill', velocityHours: 24, smoothing: 'off' },
      order: 1,
      info: { firmware: null, deviceType: null, payloadVersion: null },
      exclusions: [{ id: 'x1', from: T0, to: T0 + 60_000, createdAt: T0 }],
    }),
    T0,
  );
  // What 0.8.0 runs for a reading (here a thermometer's).
  db.prepare(
    'INSERT OR IGNORE INTO readings (pill_id, ts, sg, temp, velocity, battery, rssi, x, y, z, flags) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(THERMO, T0 + 60_000, null, 15.3, null, null, -48, null, null, null, 0);
  db.prepare(
    `INSERT INTO rollups (pill_id, bucket, n, sg, sg_n, sg_all, sg_missing, temp, temp_missing, velocity, velocity_n, battery,
       battery_missing, rssi, rssi_n, x, y, z, xyz_missing)
     VALUES (?, ?, 1, 0, 0, 0, 1, ?, 0, 0, 0, 0, 1, ?, 1, 0, 0, 0, 1)`,
  ).run(THERMO, T0, 15.3, -48);
  db.prepare('INSERT INTO screens (id, json, created_at) VALUES (?, ?, ?)').run(
    'f008d11c1802',
    '{"name":"Kitchen","token":"k","model":"sdpro-240"}',
    T0,
  );
  db.close();
}

/**
 * A database as RaptHooker 0.9.0 and 0.9.1 (schema 9) left it: schema 5's, upgraded, plus a keg and a planned dry hop
 * (an event with an end, left off the charts). Keep it as it is when adding a migration.
 */
function schema9Database(file: string): void {
  schema5Database(file);
  const db = new DatabaseSync(file);
  for (const sql of MIGRATIONS.slice(5, 9)) db.exec(sql);
  db.exec('PRAGMA user_version = 9');
  // What 0.9.1 runs to add an event.
  db.prepare(
    `INSERT INTO brew_events (id, brew_id, at, end_at, kind, text, hidden) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET
       at = excluded.at, end_at = excluded.end_at, kind = excluded.kind, text = excluded.text, hidden = excluded.hidden`,
  ).run('ev9', 'brew1', T0 + 60_000, T0 + 3 * DAY, 'dry_hop', 'Mosaic', 1);
  db.prepare('INSERT INTO kegs (id, pill_id, json, kegged_at, ended_at, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
    'keg1',
    THERMO,
    '{"name":"Pale ale","abv":5.2}',
    T0,
    null,
    T0,
  );
  db.close();
}

/** What 0.10.0 runs to record an alert going off or clearing (and to keep the latest 500). */
function addAlertEvent010(
  db: DatabaseSync,
  ruleId: string,
  ruleName: string,
  at: number,
  kind: string,
  message: string,
  value: number | null,
) {
  db.prepare('INSERT INTO alert_events (rule_id, rule_name, pill_id, at, kind, message, value) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    ruleId,
    ruleName,
    PILL,
    at,
    kind,
    message,
    value,
  );
  db.prepare('DELETE FROM alert_events WHERE id <= (SELECT id FROM alert_events ORDER BY id DESC LIMIT 1 OFFSET 500)').run();
}

/**
 * A database as RaptHooker 0.10.0 (schema 10) left it: schema 9's, upgraded, plus a brew's own alert that went off, a
 * profile, a planned dry hop that reminded, and alerts that went off and cleared. Keep it as it is when adding a migration.
 */
function schema10Database(file: string): void {
  schema9Database(file);
  const db = new DatabaseSync(file);
  for (const sql of MIGRATIONS.slice(9, 10)) db.exec(sql);
  db.exec('PRAGMA user_version = 10');
  db.prepare(
    'INSERT INTO brew_alerts (id, brew_id, json, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET json = excluded.json',
  ).run('ba1', 'brew1', '{"name":"Dry hop","kind":"attenuation_reached","threshold":50,"message":"Add the dry hops"}', T0);
  db.prepare('INSERT INTO brew_profiles (id, json, created_at) VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET json = excluded.json').run(
    'prof1',
    '{"name":"NEIPA","notes":"","alerts":[],"events":[]}',
    T0,
  );
  db.prepare(
    `INSERT INTO brew_events (id, brew_id, at, end_at, kind, text, hidden, remind, reminded_at, reminded_end, alert_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET
       at = excluded.at, end_at = excluded.end_at, kind = excluded.kind, text = excluded.text, hidden = excluded.hidden,
       remind = excluded.remind, reminded_at = excluded.reminded_at, reminded_end = excluded.reminded_end`,
  ).run('ev10', 'brew1', T0 + 2 * DAY, null, 'dry_hop', 'Citra', 0, 1, T0 + 2 * DAY, null, null);
  db.prepare(
    `INSERT INTO alert_state (rule_id, pill_id, active, last_fired_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (rule_id, pill_id) DO UPDATE SET active = excluded.active, last_fired_at = excluded.last_fired_at`,
  ).run('ba1', PILL, 1, T0 + DAY);
  addAlertEvent010(db, 'ba1', 'Dry hop', T0 + DAY, 'fired', 'Add the dry hops — Hazy IPA #4 is 50% attenuated', 50);
  addAlertEvent010(db, 'rule1', 'Battery low', T0 + DAY, 'resolved', 'Back to normal: Battery at 20%', 20);
  addAlertEvent010(db, 'reminder:ev10', 'Hazy IPA #4: Dry hop', T0 + 2 * DAY, 'fired', 'Time for the dry hop: Citra', null);
  db.close();
}

/** What 0.11.0 and 0.12.0 run to record an alert going off or clearing, with the brew it went off in. */
function addAlertEvent011(
  db: DatabaseSync,
  ruleId: string,
  ruleName: string,
  at: number,
  kind: string,
  message: string,
  value: number | null,
  brewId: string | null,
): number {
  const res = db
    .prepare('INSERT INTO alert_events (rule_id, rule_name, pill_id, at, kind, message, value, brew_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(ruleId, ruleName, PILL, at, kind, message, value, brewId);
  db.prepare('DELETE FROM alert_events WHERE id <= (SELECT id FROM alert_events ORDER BY id DESC LIMIT 1 OFFSET 500)').run();
  return Number(res.lastInsertRowid);
}

/** What 0.11.0 and 0.12.0 run to acknowledge alerts that went off. */
const ACK_011 = "UPDATE alert_events SET acked_at = ? WHERE kind = 'fired' AND acked_at IS NULL AND id IN (?) RETURNING id";

/**
 * A database as RaptHooker 0.11.0 and 0.12.0 (schema 11) left it: schema 10's, upgraded, plus a brew's alert that went
 * off and noted itself on the brew's timeline (acknowledged), and an alert waiting to be acknowledged. Keep it as it is
 * when adding a migration.
 */
function schema11Database(file: string): void {
  schema10Database(file);
  const db = new DatabaseSync(file);
  for (const sql of MIGRATIONS.slice(10, 11)) db.exec(sql);
  db.exec('PRAGMA user_version = 11');
  const text = 'Dry hop: Add the dry hops — Hazy IPA #4 is 60% attenuated';
  const fired = addAlertEvent011(db, 'ba1', 'Dry hop', T0 + 3 * DAY, 'fired', text.slice('Dry hop: '.length), 60, 'brew1');
  db.prepare(
    `INSERT INTO brew_events (id, brew_id, at, end_at, kind, text, hidden, remind, reminded_at, reminded_end, alert_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET
       at = excluded.at, end_at = excluded.end_at, kind = excluded.kind, text = excluded.text, hidden = excluded.hidden,
       remind = excluded.remind, reminded_at = excluded.reminded_at, reminded_end = excluded.reminded_end`,
  ).run('ev11', 'brew1', T0 + 3 * DAY + 1, null, 'note', text, 1, 0, T0 + 3 * DAY + 1, null, 'ba1');
  db.prepare(ACK_011).all(T0 + 3 * DAY, fired);
  addAlertEvent011(db, 'rule1', 'Battery low', T0 + 4 * DAY, 'fired', 'Battery at 9%', 9, null);
  db.close();
}

/** What 0.12.1 runs to start, change, end or resume a brew. */
const SAVE_BREW_0121 = `INSERT INTO brews (id, pill_id, started_at, ended_at, json, created_at) VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT (id) DO UPDATE SET started_at = excluded.started_at, ended_at = excluded.ended_at, json = excluded.json`;

/**
 * A database as RaptHooker 0.12.1 (schema 12) left it: schema 11's, upgraded, plus an alert taken off the charts and a
 * finished brew with its stats. Keep it as it is when adding a migration.
 */
function schema12Database(file: string): void {
  schema11Database(file);
  const db = new DatabaseSync(file);
  for (const sql of MIGRATIONS.slice(11, 12)) db.exec(sql);
  db.exec('PRAGMA user_version = 12');
  const fired = db.prepare("SELECT id FROM alert_events WHERE rule_id = 'ba1' AND kind = 'fired' ORDER BY id DESC").get() as { id: number };
  db.prepare('UPDATE alert_events SET hidden = ? WHERE id = ?').run(1, fired.id);
  const stats = { og: 1.048, ogAuto: false, startGravity: 1.047, gravity: 1.013, abv: 4.59, attenuation: 72.9, readings: 2000 };
  db.prepare(SAVE_BREW_0121).run(
    'brew2',
    PILL,
    T0 - 30 * DAY,
    T0 - 10 * DAY,
    JSON.stringify({ name: 'Pils', style: 'Czech Pils', notes: '', og: 1.048, targetFg: 1.012, stats }),
    T0 - 30 * DAY,
  );
  db.close();
}

/** What 0.11.0 to 0.12.1 run to record a reading: their own column lists, which know nothing of a scale's weight. */
function addReading0121(
  db: DatabaseSync,
  pillId: string,
  r: { ts: number; sg: number | null; temp: number | null; battery: number | null; rssi: number | null; distance?: number | null },
) {
  db.prepare(
    'INSERT OR IGNORE INTO readings (pill_id, ts, sg, temp, velocity, battery, rssi, x, y, z, tilt, voltage, distance, flags) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(pillId, r.ts, r.sg, r.temp, null, r.battery, r.rssi, null, null, null, null, null, r.distance ?? null, 0);
  const missing = (v: number | null): [number, number] => (v === null ? [0, 1] : [v, 0]);
  const sum = (v: number | null | undefined): [number, number] => (v === null || v === undefined ? [0, 0] : [v, 1]);
  db.prepare(
    `INSERT INTO rollups (pill_id, bucket, n, sg, sg_n, sg_all, sg_missing, temp, temp_missing, velocity, velocity_n, battery,
       battery_missing, rssi, rssi_n, x, y, z, xyz_missing, tilt, tilt_n, voltage, voltage_n, distance, distance_n)
     VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (pill_id, bucket) DO UPDATE SET
       n = n + 1, sg = sg + excluded.sg, sg_n = sg_n + excluded.sg_n, sg_all = sg_all + excluded.sg_all,
       sg_missing = sg_missing + excluded.sg_missing, temp = temp + excluded.temp, temp_missing = temp_missing + excluded.temp_missing,
       velocity = velocity + excluded.velocity, velocity_n = velocity_n + excluded.velocity_n,
       battery = battery + excluded.battery, battery_missing = battery_missing + excluded.battery_missing,
       rssi = rssi + excluded.rssi, rssi_n = rssi_n + excluded.rssi_n,
       x = x + excluded.x, y = y + excluded.y, z = z + excluded.z, xyz_missing = xyz_missing + excluded.xyz_missing,
       tilt = tilt + excluded.tilt, tilt_n = tilt_n + excluded.tilt_n, voltage = voltage + excluded.voltage,
       voltage_n = voltage_n + excluded.voltage_n, distance = distance + excluded.distance, distance_n = distance_n + excluded.distance_n`,
  ).run(
    pillId,
    r.ts - (r.ts % ROLLUP_MS),
    ...sum(r.sg),
    ...missing(r.sg),
    ...missing(r.temp),
    0,
    0,
    ...missing(r.battery),
    ...sum(r.rssi),
    0,
    0,
    0,
    1,
    0,
    0,
    0,
    0,
    ...sum(r.distance),
  );
}

/** What 0.13.0 runs to store each reading, and to add it to its 15-minute bucket (copied from its tag). */
const ADD_READING_0130 =
  'INSERT OR IGNORE INTO readings (pill_id, ts, sg, temp, velocity, battery, rssi, x, y, z, tilt, voltage, distance, flags) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';
const ADD_ROLLUP_0130 = `
  INSERT INTO rollups (pill_id, bucket, n, sg, sg_n, sg_all, sg_missing, temp, temp_missing, velocity, velocity_n, battery,
    battery_missing, rssi, rssi_n, x, y, z, xyz_missing, tilt, tilt_n, voltage, voltage_n, distance, distance_n)
  VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT (pill_id, bucket) DO UPDATE SET
    n = n + 1, sg = sg + excluded.sg, sg_n = sg_n + excluded.sg_n, sg_all = sg_all + excluded.sg_all,
    sg_missing = sg_missing + excluded.sg_missing, temp = temp + excluded.temp, temp_missing = temp_missing + excluded.temp_missing,
    velocity = velocity + excluded.velocity, velocity_n = velocity_n + excluded.velocity_n,
    battery = battery + excluded.battery, battery_missing = battery_missing + excluded.battery_missing,
    rssi = rssi + excluded.rssi, rssi_n = rssi_n + excluded.rssi_n,
    x = x + excluded.x, y = y + excluded.y, z = z + excluded.z, xyz_missing = xyz_missing + excluded.xyz_missing,
    tilt = tilt + excluded.tilt, tilt_n = tilt_n + excluded.tilt_n, voltage = voltage + excluded.voltage,
    voltage_n = voltage_n + excluded.voltage_n, distance = distance + excluded.distance, distance_n = distance_n + excluded.distance_n`;
/** What 0.13.0 reads readings back with. */
const READINGS_0130 =
  'SELECT ts, sg, temp, velocity, battery, rssi, x, y, z, tilt, voltage, distance, flags FROM readings WHERE pill_id = ? ORDER BY ts';

const CHAMBER = 'e0e2e696b612';

/**
 * A database as RaptHooker 0.13.0 (schema 13) left it: schema 12's, upgraded, plus a final gravity typed in for the
 * finished brew and a Fermentation Chamber with a reading. Keep it as it is when adding a migration.
 */
function schema13Database(file: string): void {
  schema12Database(file);
  const db = new DatabaseSync(file);
  for (const sql of MIGRATIONS.slice(12, 13)) db.exec(sql);
  db.exec('PRAGMA user_version = 13');
  db.prepare('UPDATE brews SET fg = ? WHERE id = ?').run(1.0115, 'brew2');
  db.prepare('INSERT INTO pills (id, address, json, created_at) VALUES (?, ?, ?, ?)').run(
    CHAMBER,
    'E0:E2:E6:96:B6:12',
    JSON.stringify({
      kind: 'ferm-chamber',
      name: 'Lager Chamber',
      color: '#22d3ee',
      offsets: { gravity: 0, temperature: 0 },
      info: { firmware: '2.0.4', deviceType: 'RAPT Fermentation Chamber', payloadVersion: null },
      thingName: 'FermentationChamber-00000000-1111-4222-8333-444444444444',
      probeOnly: false,
      linkedPillId: null,
      chamberPillIds: [PILL],
    }),
    T0,
  );
  db.prepare(ADD_READING_0130).run(CHAMBER, T0 + 1000, null, 4.2, null, null, -64, null, null, null, null, null, null, 0);
  db.prepare(ADD_ROLLUP_0130).run(CHAMBER, T0, 0, 0, 0, 1, 4.2, 0, 0, 0, 0, 1, -64, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0);
  db.close();
}

/** Every row of every table, as these columns (all of them, unless given). */
function dump(db: DatabaseSync, columns?: Record<string, string[]>): { rows: Rows; columns: Record<string, string[]> } {
  const tables = (
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]
  )
    .map((t) => t.name)
    .filter((t) => !columns || t in columns);
  const rows: Rows = {};
  const cols: Record<string, string[]> = {};
  for (const table of tables) {
    cols[table] = columns?.[table] ?? (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
    const list = cols[table]!.map((c) => `"${c}"`).join(', ');
    rows[table] = db.prepare(`SELECT ${list} FROM ${table} ORDER BY ${cols[table]!.map((_, i) => i + 1).join(', ')}`).all() as Record<
      string,
      unknown
    >[];
  }
  return { rows, columns: cols };
}

/** A meta row an upgrade adds for itself (it wasn't there before): every row that was there must stay as it was. */
function addedBookkeeping(row: Record<string, unknown>, before: Record<string, unknown>[]): boolean {
  return (row.key === COMPACT_AFTER_UPGRADE_KEY || row.key === MIGRATION_HASHES_KEY) && !before.some((b) => b.key === row.key);
}

describe('upgrading the database', () => {
  it('names only a hub whose database is created now BrewHooker, saving nothing but the name', () => {
    const file = join(tempDir(), 'rapthooker.db');
    const fresh = new Store(file);
    expect(fresh.created).toBe(true);
    const settings = new Settings(fresh);
    settings.nameNewHub();
    expect(JSON.parse(fresh.getMeta('hub')!)).toEqual({ name: 'BrewHooker' });
    expect(settings.hub()).toEqual({ ...DEFAULT_HUB_SETTINGS, name: 'BrewHooker' });
    fresh.close();
    const reopened = new Store(file);
    expect(reopened.created).toBe(false);
    reopened.close();

    const old = join(dir, 'old.db');
    schema11Database(old);
    const raw = new DatabaseSync(old);
    raw.exec("DELETE FROM meta WHERE key = 'hub'");
    raw.close();
    const upgraded = new Store(old);
    try {
      expect(upgraded.created).toBe(false);
      expect(new Settings(upgraded).hub().name).toBe('RaptHooker');
      expect(upgraded.getMeta('hub')).toBeNull();
    } finally {
      upgraded.close();
    }
  });

  it('keeps every row and value a released version stored', () => {
    const file = join(tempDir(), 'rapthooker.db');
    schema3Database(file);
    const raw = new DatabaseSync(file);
    const before = dump(raw);
    raw.close();
    expect(Object.values(before.rows).every((rows) => rows.length > 0)).toBe(true);

    const store = new Store(file);
    try {
      expect(store.schemaVersion).toBe(MIGRATIONS.length);
      const after = dump(store.db, before.columns);
      expect(Object.keys(after.rows).sort()).toEqual(Object.keys(before.rows).sort());
      for (const table of Object.keys(before.rows)) {
        // An upgrade may add bookkeeping to meta; everything that was there stays as it was.
        const rows = table === 'meta' ? after.rows[table]!.filter((r) => !addedBookkeeping(r, before.rows.meta!)) : after.rows[table];
        expect(rows, table).toEqual(before.rows[table]);
      }
      expect(JSON.parse(store.getMeta(MIGRATION_HASHES_KEY)!)).toEqual([null, null, null, ...MIGRATIONS.slice(3).map(migrationHash)]);
    } finally {
      store.close();
    }
  });

  it('averages the old 15-minute buckets as before', () => {
    const file = join(tempDir(), 'rapthooker.db');
    schema3Database(file);
    const store = new Store(file);
    try {
      const h = store.history(PILL, T0 - 2 * DAY, T0 - DAY + ROLLUP_MS, {
        maxPoints: 10,
        gapMs: DAY,
        offsets: { gravity: 0, temperature: 0 },
      });
      const i = h.ts.length - 1;
      expect(h.gravity[i]).toBeCloseTo(1.06, 6);
      expect(h.temperature[i]).toBeCloseTo(19.5, 6);
      expect(h.battery[i]).toBeCloseTo(90, 6);
      expect(h.velocity[i]).toBeCloseTo(-2.5, 6);
      expect(h.rssi[i]).toBe(-60);
      expect(h.tilt[i]).not.toBeNull();
      expect(h.implausible[i]).toBe(false);
      expect(store.prunedRollups(PILL, T0 - 2 * DAY, T0)).toEqual([
        { bucket: T0 - DAY, n: 3, sg: expect.closeTo(1.06, 6), temp: 19.5, x: 400, y: -10, z: 925, tilt: null },
      ]);
    } finally {
      store.close();
    }
  });

  it("stores a development build's thermometer readings without the zeros", () => {
    const file = join(tempDir(), 'rapthooker.db');
    schema3Database(file);
    const db = new DatabaseSync(file);
    db.prepare('INSERT INTO pills (id, address, json, created_at) VALUES (?, ?, ?, ?)').run(
      'thermo',
      'D0:26:25:B4:48:95',
      JSON.stringify({ kind: 'thermometer', name: 'Fridge', color: '#f472b6', offsets: { gravity: 0, temperature: 0 }, info: {} }),
      T0,
    );
    db.prepare(
      'INSERT INTO readings (pill_id, ts, sg, temp, velocity, battery, rssi, x, y, z, flags) VALUES (?, ?, 0, ?, NULL, 0, ?, 0, 0, 0, 2)',
    ).run('thermo', T0, 15.3, -48);
    db.prepare(
      `INSERT INTO rollups (pill_id, bucket, n, sg, temp, velocity, velocity_n, battery, rssi, rssi_n, x, y, z, sg_all, sg_n)
       VALUES ('thermo', ?, 1, 0, 15.3, 0, 0, 0, -48, 1, 0, 0, 0, 0, 0)`,
    ).run(T0);
    db.close();
    const store = new Store(file);
    try {
      expect(store.latestReadings('thermo', 1)[0]).toEqual({
        ts: T0,
        sg: null,
        temp: 15.3,
        velocity: null,
        battery: null,
        rssi: -48,
        x: null,
        y: null,
        z: null,
        // Added by v6 (iSpindels): NULL for everything recorded before.
        tilt: null,
        voltage: null,
        // Added by v7 (Laser Levels): NULL too.
        distance: null,
        // Added by v14 (Pressure Controllers): NULL too.
        pressure: null,
        // Added by v15 (scales): NULL too.
        weight: null,
        flags: 0,
      });
      expect(
        store.db.prepare("SELECT n, temp_missing, battery_missing, xyz_missing, sg_missing FROM rollups WHERE pill_id = 'thermo'").get(),
      ).toEqual({ n: 1, temp_missing: 0, battery_missing: 1, xyz_missing: 1, sg_missing: 1 });
      // The pill's readings are as they were.
      expect(store.latestReadings(PILL, 1)[0]).toMatchObject({ sg: 0.2, battery: 87, x: 1000, flags: 1 });
    } finally {
      store.close();
    }
  });

  it('adds an empty screens table and nothing else changes for the version from before', () => {
    const file = join(tempDir(), 'rapthooker.db');
    schema3Database(file);
    const store = new Store(file);
    try {
      const cols = (store.db.prepare('PRAGMA table_info(screens)').all() as { name: string }[]).map((c) => c.name);
      expect(cols).toEqual(['id', 'json', 'created_at']);
      expect(store.db.prepare('SELECT COUNT(*) AS n FROM screens').get()).toEqual({ n: 0 });
      store.db
        .prepare('INSERT INTO screens (id, json, created_at) VALUES (?, ?, ?)')
        .run('f008d11c1802', '{"name":"Kitchen","token":"k"}', T0);
    } finally {
      store.close();
    }
    // A version from before (schema 4) doesn't know the table: opening and recording works as before.
    const db = new DatabaseSync(file);
    db.prepare(
      'INSERT OR IGNORE INTO readings (pill_id, ts, sg, temp, velocity, battery, rssi, x, y, z, flags) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(PILL, T0 + 5000, 1.05, 20, 0, 90, -60, 1, 2, 3, 0);
    expect(db.prepare('SELECT json FROM screens').get()).toEqual({ json: '{"name":"Kitchen","token":"k"}' });
    db.close();
  });

  it('stays right when the version from before is put back and records into it', () => {
    const file = join(tempDir(), 'rapthooker.db');
    schema3Database(file);
    new Store(file).close();
    // What 0.3.0 runs for each reading (the installer puts it back if an update doesn't start).
    const db = new DatabaseSync(file);
    db.prepare(
      'INSERT OR IGNORE INTO readings (pill_id, ts, sg, temp, velocity, battery, rssi, x, y, z, flags) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(PILL, T0 - DAY + 1000, 1.05, 21.5, -2.5, 86, -50, 400, -10, 925, 0);
    db.prepare(
      `INSERT INTO rollups (pill_id, bucket, n, sg, sg_n, sg_all, temp, velocity, velocity_n, battery, rssi, rssi_n, x, y, z)
       VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (pill_id, bucket) DO UPDATE SET
         n = n + 1, sg = sg + excluded.sg, sg_n = sg_n + excluded.sg_n, sg_all = sg_all + excluded.sg_all, temp = temp + excluded.temp,
         velocity = velocity + excluded.velocity, velocity_n = velocity_n + excluded.velocity_n,
         battery = battery + excluded.battery, rssi = rssi + excluded.rssi, rssi_n = rssi_n + excluded.rssi_n,
         x = x + excluded.x, y = y + excluded.y, z = z + excluded.z`,
    ).run(PILL, T0 - DAY, 1.05, 1, 1.05, 21.5, -2.5, 1, 86, -50, 1, 400, -10, 925);
    db.close();

    const store = new Store(file);
    try {
      const h = store.history(PILL, T0 - 2 * DAY, T0 - DAY + ROLLUP_MS, {
        maxPoints: 10,
        gapMs: DAY,
        offsets: { gravity: 0, temperature: 0 },
      });
      const i = h.ts.length - 1;
      expect(h.temperature[i]).toBeCloseTo((4 * 19.5 + 21.5) / 5, 6);
      expect(h.battery[i]).toBeCloseTo((4 * 90 + 86) / 5, 6);
      expect(h.gravity[i]).toBeCloseTo((3 * 1.06 + 1.05) / 4, 6);
    } finally {
      store.close();
    }
  });

  it('keeps a copy from before the upgrade, and only the newest few', () => {
    const data = tempDir();
    const file = join(data, 'rapthooker.db');
    schema3Database(file);
    // Older copies, named by a clock that was running ahead: the one about to be made must still be kept.
    ['01', '02', '03', '04'].forEach((day, i) => {
      const old = join(data, `pre-update-2030-01-${day}T00-00-00.db`);
      writeFileSync(old, 'old');
      utimesSync(old, new Date(2026, 0, 1 + i), new Date(2026, 0, 1 + i));
    });
    const upgrades: [number, number][] = [];
    const store = new Store(file, {
      beforeUpgrade: (copyTo, from, to) => {
        upgrades.push([from, to]);
        return keepPreUpdateCopy(data, copyTo, new Date(2026, 9, 26, 1, 2, 3));
      },
    });
    // The write-ahead log the upgrade filled is emptied, and the hub is told to see about compacting.
    expect(statSync(`${file}-wal`).size).toBe(0);
    expect(store.getMeta(COMPACT_AFTER_UPGRADE_KEY)).toBe(String(MIGRATIONS.length));
    store.close();
    expect(upgrades).toEqual([[3, MIGRATIONS.length]]);
    const copies = readdirSync(data)
      .filter((f) => f.startsWith('pre-update-'))
      .sort();
    expect(copies).toEqual(['pre-update-2026-10-26T01-02-03.db', 'pre-update-2030-01-03T00-00-00.db', 'pre-update-2030-01-04T00-00-00.db']);
    expect(copies).toHaveLength(PRE_UPDATE_KEEP);
    // The copy is the data as it was, in one file that opens anywhere.
    const copy = join(data, 'pre-update-2026-10-26T01-02-03.db');
    expect(existsSync(`${copy}-wal`)).toBe(false);
    const old = new DatabaseSync(copy, { readOnly: true });
    expect(old.prepare('PRAGMA user_version').get()).toEqual({ user_version: 3 });
    expect(old.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'delete' });
    expect(old.prepare('SELECT COUNT(*) AS n FROM readings').get()).toEqual({ n: 3 });
    old.close();

    // It's listed with the backups, to download or restore.
    const other = new Store(join(data, 'other.db'));
    const m = new Maintenance(other, silent, {
      backupDir: join(data, 'backups'),
      backupTime: '03:15',
      keep: 7,
      rawRetentionDays: 0,
      dataDir: data,
    });
    expect(m.files()).toContainEqual(expect.objectContaining({ name: 'pre-update-2026-10-26T01-02-03.db', kind: 'pre-update' }));
    expect(m.fileByName('pre-update-2026-10-26T01-02-03.db')).toBe(copy);
    other.close();

    // Nothing to upgrade, or nothing yet to keep: no copy.
    let asked = 0;
    new Store(file, { beforeUpgrade: () => void asked++ }).close();
    const fresh = new Store(join(data, 'new.db'), { beforeUpgrade: () => void asked++ });
    expect(fresh.getMeta(COMPACT_AFTER_UPGRADE_KEY)).toBeNull();
    fresh.close();
    expect(asked).toBe(0);
  });

  it('leaves the database exactly as it was if the upgrade fails, without a copy left over', () => {
    const data = tempDir();
    const file = join(data, 'rapthooker.db');
    schema3Database(file);
    // Something in the way of migration 4's last steps, after it has already replaced the readings table.
    const db = new DatabaseSync(file);
    db.exec('ALTER TABLE rollups ADD COLUMN xyz_missing INTEGER');
    db.close();
    expect(() => new Store(file, { beforeUpgrade: (copyTo) => keepPreUpdateCopy(data, copyTo) })).toThrow(/xyz_missing/);
    expect(readdirSync(data).filter((f) => f.startsWith('pre-update-'))).toEqual([]);
    const after = new DatabaseSync(file, { readOnly: true });
    expect(after.prepare('PRAGMA user_version').get()).toEqual({ user_version: 3 });
    expect(after.prepare('SELECT COUNT(*) AS n FROM readings').get()).toEqual({ n: 3 });
    // The original readings table, NOT NULL and all, and none of the new rollup columns.
    const notNull = (after.prepare('PRAGMA table_info(readings)').all() as { name: string; notnull: number }[]).find(
      (c) => c.name === 'sg',
    );
    expect(notNull?.notnull).toBe(1);
    expect((after.prepare('PRAGMA table_info(rollups)').all() as { name: string }[]).map((c) => c.name)).not.toContain('sg_missing');
    after.close();
  });

  it("leaves the database as it was if a copy can't be kept", () => {
    const data = tempDir();
    const file = join(data, 'rapthooker.db');
    schema3Database(file);
    expect(
      () =>
        new Store(file, {
          beforeUpgrade: (copyTo) => keepPreUpdateCopy(join(data, 'missing', 'folder'), copyTo),
        }),
    ).toThrow(/Couldn't keep a copy of the data before upgrading it/);
    const db = new DatabaseSync(file, { readOnly: true });
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 3 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM readings').get()).toEqual({ n: 3 });
    db.close();
    expect(readdirSync(data).filter((f) => f.includes('partial'))).toEqual([]);
  });
});

describe('upgrading a database from 0.7.0 and 0.8.0 (schema 5)', () => {
  it('keeps every row and value, and adds empty columns for what iSpindels and Laser Levels send', () => {
    const file = join(tempDir(), 'rapthooker.db');
    schema5Database(file);
    const raw = new DatabaseSync(file);
    const before = dump(raw);
    raw.close();
    expect(Object.values(before.rows).every((rows) => rows.length > 0)).toBe(true);

    const store = new Store(file);
    try {
      expect(store.schemaVersion).toBe(MIGRATIONS.length);
      const after = dump(store.db, before.columns);
      for (const table of Object.keys(before.rows)) {
        const rows = table === 'meta' ? after.rows[table]!.filter((r) => !addedBookkeeping(r, before.rows.meta!)) : after.rows[table];
        expect(rows, table).toEqual(before.rows[table]);
      }
      expect(JSON.parse(store.getMeta(MIGRATION_HASHES_KEY)!)).toEqual([
        null,
        null,
        null,
        null,
        null,
        ...MIGRATIONS.slice(5).map(migrationHash),
      ]);
      expect(store.db.prepare('SELECT COUNT(*) AS n FROM readings WHERE tilt IS NOT NULL OR voltage IS NOT NULL').get()).toEqual({ n: 0 });
      expect(
        store.db.prepare('SELECT TOTAL(tilt) AS t, TOTAL(tilt_n) AS tn, TOTAL(voltage) AS v, TOTAL(voltage_n) AS vn FROM rollups').get(),
      ).toEqual({
        t: 0,
        tn: 0,
        v: 0,
        vn: 0,
      });
      expect(store.db.prepare('SELECT COUNT(*) AS n FROM readings WHERE distance IS NOT NULL').get()).toEqual({ n: 0 });
      expect(store.db.prepare('SELECT TOTAL(distance) AS d, TOTAL(distance_n) AS dn FROM rollups').get()).toEqual({ d: 0, dn: 0 });
      // v8: kegs, empty.
      expect(store.db.prepare('SELECT COUNT(*) AS n FROM kegs').get()).toEqual({ n: 0 });
      // v9: every brew event is a moment, shown on the charts.
      expect(store.db.prepare('SELECT id, end_at, hidden FROM brew_events').all()).toEqual([{ id: 'ev1', end_at: null, hidden: 0 }]);
    } finally {
      store.close();
    }
  });

  it('stays right when 0.8.0 is put back and records into it', () => {
    const file = join(tempDir(), 'rapthooker.db');
    schema5Database(file);
    new Store(file).close();
    // What 0.8.0 runs for each reading: it doesn't know the new columns.
    const db = new DatabaseSync(file);
    db.prepare(
      'INSERT OR IGNORE INTO readings (pill_id, ts, sg, temp, velocity, battery, rssi, x, y, z, flags) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(PILL, T0 - DAY + 1000, 1.05, 21.5, -2.5, 86, -50, 400, -10, 925, 0);
    db.prepare(
      `INSERT INTO rollups (pill_id, bucket, n, sg, sg_n, sg_all, sg_missing, temp, temp_missing, velocity, velocity_n, battery,
         battery_missing, rssi, rssi_n, x, y, z, xyz_missing)
       VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (pill_id, bucket) DO UPDATE SET
         n = n + 1, sg = sg + excluded.sg, sg_n = sg_n + excluded.sg_n, sg_all = sg_all + excluded.sg_all,
         sg_missing = sg_missing + excluded.sg_missing, temp = temp + excluded.temp, temp_missing = temp_missing + excluded.temp_missing,
         velocity = velocity + excluded.velocity, velocity_n = velocity_n + excluded.velocity_n,
         battery = battery + excluded.battery, battery_missing = battery_missing + excluded.battery_missing,
         rssi = rssi + excluded.rssi, rssi_n = rssi_n + excluded.rssi_n,
         x = x + excluded.x, y = y + excluded.y, z = z + excluded.z, xyz_missing = xyz_missing + excluded.xyz_missing`,
    ).run(PILL, T0 - DAY, 1.05, 1, 1.05, 0, 21.5, 0, -2.5, 1, 86, 0, -50, 1, 400, -10, 925, 0);
    db.close();

    const store = new Store(file);
    try {
      expect(store.latestReadings(PILL, 1)[0]).toMatchObject({ sg: 0.2, tilt: null, voltage: null, distance: null });
      const h = store.history(PILL, T0 - 2 * DAY, T0 - DAY + ROLLUP_MS, {
        maxPoints: 10,
        gapMs: DAY,
        offsets: { gravity: 0, temperature: 0 },
      });
      const i = h.ts.length - 1;
      expect(h.temperature[i]).toBeCloseTo((4 * 19.5 + 21.5) / 5, 6);
      expect(h.gravity[i]).toBeCloseTo((3 * 1.06 + 1.05) / 4, 6);
      // The pill's tilt is still from its accelerometer.
      expect(h.tilt[i]).toBeCloseTo(tiltOf(400, -10, 925)!, 6);
    } finally {
      store.close();
    }
  });

  it("keeps a brew event's end, and whether it's hidden, when 0.8.0 is put back and changes events", () => {
    const file = join(tempDir(), 'rapthooker.db');
    schema5Database(file);
    const store = new Store(file);
    store.saveBrewEvent({
      id: 'ev2',
      brew_id: 'brew1',
      at: T0 + 60_000,
      end_at: T0 + DAY,
      kind: 'dry_hop',
      text: 'Mosaic',
      hidden: 1,
      remind: 0,
      reminded_at: null,
      reminded_end: null,
      alert_id: null,
    });
    store.close();
    // What 0.8.0 runs to add or change an event, and to list them: it doesn't know the new columns.
    const db = new DatabaseSync(file);
    const save = db.prepare(
      `INSERT INTO brew_events (id, brew_id, at, kind, text) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET at = excluded.at, kind = excluded.kind, text = excluded.text`,
    );
    save.run('ev2', 'brew1', T0 + 120_000, 'dry_hop', 'Mosaic, 50 g');
    save.run('ev3', 'brew1', T0 + 180_000, 'note', 'Krausen dropped');
    expect(db.prepare('SELECT id, brew_id, at, kind, text FROM brew_events WHERE brew_id = ? ORDER BY at, id').all('brew1')).toHaveLength(
      3,
    );
    db.close();

    const again = new Store(file);
    try {
      const none = { remind: 0, reminded_at: null, reminded_end: null, alert_id: null };
      expect(again.listBrewEvents('brew1')).toEqual([
        { id: 'ev1', brew_id: 'brew1', at: T0, end_at: null, kind: 'dryhop', text: 'Citra', hidden: 0, ...none },
        { id: 'ev2', brew_id: 'brew1', at: T0 + 120_000, end_at: T0 + DAY, kind: 'dry_hop', text: 'Mosaic, 50 g', hidden: 1, ...none },
        { id: 'ev3', brew_id: 'brew1', at: T0 + 180_000, end_at: null, kind: 'note', text: 'Krausen dropped', hidden: 0, ...none },
      ]);
    } finally {
      again.close();
    }
  });

  it("keeps an iSpindel's tilt and voltage in its 15-minute averages, for when its readings are gone", () => {
    const store = new Store(join(tempDir(), 'rapthooker.db'));
    try {
      const id = 'ispindel-64983f';
      const reading = { velocity: null, rssi: -60, x: null, y: null, z: null, flags: 0 };
      store.addReading(id, { ...reading, ts: T0 + 1000, sg: 1.05, temp: 20, battery: 85, tilt: 50, voltage: 4.0 });
      store.addReading(id, { ...reading, ts: T0 + 2000, sg: 1.049, temp: 20.2, battery: 86, tilt: 52, voltage: 4.02 });
      expect(store.db.prepare('SELECT n, tilt, tilt_n, voltage, voltage_n, xyz_missing FROM rollups WHERE pill_id = ?').get(id)).toEqual({
        n: 2,
        tilt: 102,
        tilt_n: 2,
        voltage: expect.closeTo(8.02, 6),
        voltage_n: 2,
        xyz_missing: 2,
      });
      expect(store.latestReadings(id, 1)[0]).toMatchObject({ tilt: 52, voltage: 4.02 });
      store.pruneRaw(T0 + DAY);
      expect(store.prunedRollups(id, T0 - DAY, T0 + DAY)).toEqual([
        { bucket: T0, n: 2, sg: expect.closeTo(1.0495, 6), temp: expect.closeTo(20.1, 6), x: null, y: null, z: null, tilt: 51 },
      ]);
      const h = store.history(id, T0 - DAY, T0 + DAY, {
        maxPoints: 10,
        gapMs: DAY,
        offsets: { gravity: 0, temperature: 0 },
        rawFrom: T0 + DAY,
      });
      expect(h.tilt.filter((v) => v !== null)).toEqual([51]);
      // Only a device that measures the distance down to the beer gets it.
      expect(h.distance).toBeUndefined();
    } finally {
      store.close();
    }
  });

  it("keeps a Laser Level's distance in its 15-minute averages, for when its readings are gone", () => {
    const store = new Store(join(tempDir(), 'rapthooker.db'));
    try {
      const id = 'f00d5eed0030';
      const reading = { sg: null, velocity: null, rssi: -61, x: null, y: null, z: null, flags: 0 };
      store.addReading(id, { ...reading, ts: T0 + 1000, temp: 3.5, battery: 86, distance: 300 });
      store.addReading(id, { ...reading, ts: T0 + 2000, temp: 3.6, battery: 86, distance: 310 });
      expect(store.db.prepare('SELECT n, distance, distance_n, sg_missing FROM rollups WHERE pill_id = ?').get(id)).toEqual({
        n: 2,
        distance: 610,
        distance_n: 2,
        sg_missing: 2,
      });
      expect(store.latestReadings(id, 1)[0]).toMatchObject({ distance: 310, sg: null, tilt: null });
      store.pruneRaw(T0 + DAY);
      const h = store.history(id, T0 - DAY, T0 + DAY, {
        maxPoints: 10,
        gapMs: DAY,
        offsets: { gravity: 0, temperature: 0 },
        rawFrom: T0 + DAY,
      });
      expect(h.distance?.filter((v) => v !== null)).toEqual([305]);
      expect(h.gravity.filter((v) => v !== null)).toEqual([]);
    } finally {
      store.close();
    }
  });
});

describe('upgrading a database from 0.9.0 and 0.9.1 (schema 9)', () => {
  it('keeps every row and value, and adds empty brew alerts and profiles and events that remind of nothing', () => {
    const file = join(tempDir(), 'rapthooker.db');
    schema9Database(file);
    const raw = new DatabaseSync(file);
    const before = dump(raw);
    raw.close();
    expect(Object.values(before.rows).every((rows) => rows.length > 0)).toBe(true);

    const store = new Store(file);
    try {
      expect(store.schemaVersion).toBe(MIGRATIONS.length);
      const after = dump(store.db, before.columns);
      for (const table of Object.keys(before.rows)) {
        const rows = table === 'meta' ? after.rows[table]!.filter((r) => !addedBookkeeping(r, before.rows.meta!)) : after.rows[table];
        expect(rows, table).toEqual(before.rows[table]);
      }
      // v10: brew alerts and profiles, empty; no event reminds of anything.
      expect(store.db.prepare('SELECT COUNT(*) AS n FROM brew_alerts').get()).toEqual({ n: 0 });
      expect(store.db.prepare('SELECT COUNT(*) AS n FROM brew_profiles').get()).toEqual({ n: 0 });
      expect(store.db.prepare('SELECT id, remind, reminded_at, reminded_end, alert_id FROM brew_events ORDER BY id').all()).toEqual([
        { id: 'ev1', remind: 0, reminded_at: null, reminded_end: null, alert_id: null },
        { id: 'ev9', remind: 0, reminded_at: null, reminded_end: null, alert_id: null },
      ]);
      expect(store.dueReminders(T0 + 3 * DAY, DAY)).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("keeps an event's reminder when 0.9.1 is put back and changes events, and reminds again of a time it moved", () => {
    const file = join(tempDir(), 'rapthooker.db');
    schema9Database(file);
    const store = new Store(file);
    const planned = {
      brew_id: 'brew1',
      end_at: null,
      kind: 'dry_hop',
      text: 'Citra',
      hidden: 0,
      remind: 1,
      reminded_end: null,
      alert_id: null,
    };
    store.saveBrewEvent({ ...planned, id: 'ev10', at: T0 + 2 * DAY, reminded_at: null });
    store.saveBrewEvent({ ...planned, id: 'ev11', at: T0 + DAY, reminded_at: T0 + DAY });
    store.close();
    // What 0.9.1 runs to add or change an event, and to list them: it doesn't know the new columns.
    const db = new DatabaseSync(file);
    const save = db.prepare(
      `INSERT INTO brew_events (id, brew_id, at, end_at, kind, text, hidden) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET
         at = excluded.at, end_at = excluded.end_at, kind = excluded.kind, text = excluded.text, hidden = excluded.hidden`,
    );
    save.run('ev10', 'brew1', T0 + 2 * DAY, null, 'dry_hop', 'Citra, 100 g', 0);
    save.run('ev11', 'brew1', T0 + 4 * DAY, null, 'dry_hop', 'Citra', 0);
    save.run('ev12', 'brew1', T0 + 4 * DAY, null, 'note', 'Gravity sample', 0);
    expect(
      db.prepare('SELECT id, brew_id, at, end_at, kind, text, hidden FROM brew_events WHERE brew_id = ? ORDER BY at, id').all('brew1'),
    ).toHaveLength(5);
    db.close();

    const again = new Store(file);
    try {
      expect(again.getBrewEvent('ev10')).toMatchObject({ text: 'Citra, 100 g', remind: 1, reminded_at: null });
      // It went out for the old time: the new one is due again.
      expect(again.getBrewEvent('ev11')).toMatchObject({ at: T0 + 4 * DAY, remind: 1, reminded_at: T0 + DAY });
      // One 0.9.1 added doesn't remind.
      expect(again.getBrewEvent('ev12')).toMatchObject({ remind: 0, reminded_at: null, reminded_end: null });
      expect(again.dueReminders(T0 + 4 * DAY, DAY).map((r) => r.id)).toEqual(['ev11']);
    } finally {
      again.close();
    }
  });

  it("leaves a brew's alerts behind when 0.9.1 is put back and deletes the brew, and deletes them with the brew itself", () => {
    const file = join(tempDir(), 'rapthooker.db');
    schema9Database(file);
    const store = new Store(file);
    store.saveBrewAlert({ id: 'ba1', brew_id: 'brew1', json: '{"kind":"fermentation_started","threshold":3}', created_at: T0 });
    store.saveAlertState('ba1', PILL, true, T0);
    store.saveProfile('prof1', { name: 'NEIPA', alerts: [], events: [] }, T0);
    store.close();
    // What 0.9.1 runs to delete a brew: it doesn't know brew_alerts, so they stay (and do nothing without their brew).
    const db = new DatabaseSync(file);
    db.prepare('DELETE FROM brew_events WHERE brew_id = ?').run('brew1');
    db.prepare('DELETE FROM brews WHERE id = ?').run('brew1');
    expect(db.prepare('SELECT COUNT(*) AS n FROM brew_alerts').get()).toEqual({ n: 1 });
    db.close();

    const again = new Store(file);
    try {
      expect(again.listBrewAlertRows()).toHaveLength(1);
      expect(again.listProfileRows()).toEqual([{ id: 'prof1', json: '{"name":"NEIPA","alerts":[],"events":[]}', created_at: T0 }]);
      again.db
        .prepare('INSERT INTO brews (id, pill_id, started_at, ended_at, json, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run('brew2', PILL, T0, null, '{"name":"Two"}', T0);
      again.saveBrewAlert({ id: 'ba2', brew_id: 'brew2', json: '{"kind":"brew_day","threshold":3}', created_at: T0 });
      again.saveAlertState('ba2', PILL, true, T0);
      again.deleteBrew('brew2');
      expect(again.listBrewAlertRows().map((r) => r.id)).toEqual(['ba1']);
      expect(again.alertStates().map((s) => s.rule_id)).not.toContain('ba2');
    } finally {
      again.close();
    }
  });
});

describe('upgrading a database from 0.10.0 (schema 10)', () => {
  it('keeps every row and value, and counts every alert from before as acknowledged when it went off', () => {
    const file = join(tempDir(), 'rapthooker.db');
    schema10Database(file);
    const raw = new DatabaseSync(file);
    const before = dump(raw);
    raw.close();
    expect(Object.values(before.rows).every((rows) => rows.length > 0)).toBe(true);

    const store = new Store(file);
    try {
      expect(store.schemaVersion).toBe(MIGRATIONS.length);
      const after = dump(store.db, before.columns);
      for (const table of Object.keys(before.rows)) {
        const rows = table === 'meta' ? after.rows[table]!.filter((r) => !addedBookkeeping(r, before.rows.meta!)) : after.rows[table];
        expect(rows, table).toEqual(before.rows[table]);
      }
      // v11: alerts that went off count as seen when they did; one that cleared needs nothing. None knows its brew.
      expect(store.db.prepare('SELECT rule_id, kind, at, acked_at, brew_id FROM alert_events ORDER BY id').all()).toEqual([
        { rule_id: 'rule1', kind: 'fired', at: T0, acked_at: T0, brew_id: null },
        { rule_id: 'ba1', kind: 'fired', at: T0 + DAY, acked_at: T0 + DAY, brew_id: null },
        { rule_id: 'rule1', kind: 'resolved', at: T0 + DAY, acked_at: null, brew_id: null },
        { rule_id: 'reminder:ev10', kind: 'fired', at: T0 + 2 * DAY, acked_at: T0 + 2 * DAY, brew_id: null },
      ]);
      expect(store.listAlertEvents(50, undefined, true)).toEqual([]);
      expect(store.pillsWithUnackedAlerts().size).toBe(0);
      expect(store.ackSettledAlertEvents(T0 + 3 * DAY)).toEqual([]);
    } finally {
      store.close();
    }
  });

  it('has alerts 0.10.0 records when put back wait to be acknowledged, until the brew they went off in ends', () => {
    const file = join(tempDir(), 'rapthooker.db');
    schema10Database(file);
    new Store(file).close();
    // 0.10.0 put back: it records alerts with its own SQL, and reads them back.
    const db = new DatabaseSync(file);
    addAlertEvent010(db, 'ba1', 'Too warm', T0 + 3 * DAY, 'fired', 'Hazy IPA #4 is at 23.0 °C', 23);
    expect(db.prepare('SELECT * FROM alert_events ORDER BY id DESC LIMIT ?').all(1)).toMatchObject([
      { rule_name: 'Too warm', acked_at: null, brew_id: null },
    ]);
    db.close();

    const store = new Store(file);
    let during: number;
    try {
      const waiting = store.listAlertEvents(50, undefined, true);
      expect(waiting).toMatchObject([{ rule_name: 'Too warm', at: T0 + 3 * DAY }]);
      during = Number(waiting[0]!.id);
      expect([...store.pillsWithUnackedAlerts()]).toEqual([PILL]);
      // Its brew is still running.
      expect(store.ackSettledAlertEvents(T0 + 3 * DAY)).toEqual([]);
    } finally {
      store.close();
    }

    // 0.10.0 ends the brew, then records another alert after it.
    const old = new DatabaseSync(file);
    old
      .prepare(
        `INSERT INTO brews (id, pill_id, started_at, ended_at, json, created_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET started_at = excluded.started_at, ended_at = excluded.ended_at, json = excluded.json`,
      )
      .run('brew1', PILL, T0 - DAY, T0 + 4 * DAY, '{"name":"Hazy IPA #4"}', T0 - DAY);
    addAlertEvent010(old, 'rule1', 'Battery low', T0 + 5 * DAY, 'fired', 'Battery at 9%', 9);
    old.close();

    const again = new Store(file);
    try {
      // What went off in the brew is done with; what came after still waits.
      expect(again.ackSettledAlertEvents(T0 + 5 * DAY)).toEqual([during]);
      expect(again.listAlertEvents(50, undefined, true)).toMatchObject([{ rule_name: 'Battery low', at: T0 + 5 * DAY, acked_at: null }]);
    } finally {
      again.close();
    }
  });

  it("acknowledges alerts one by one or all at once, those of a brew that's over, and a removed device's", () => {
    const file = join(tempDir(), 'rapthooker.db');
    schema10Database(file);
    const store = new Store(file);
    try {
      const add = (ruleId: string, at: number, brewId: string | null, pillId = PILL, kind = 'fired') =>
        store.addAlertEvent({ ruleId, ruleName: ruleId, pillId, at, kind, message: '', value: null, brewId });
      const a = add('too-warm', T0 + 3 * DAY, 'brew1');
      const b = add('battery', T0 + 3 * DAY, null);
      const c = add('quiet', T0 + 3 * DAY, null, THERMO);
      const cleared = add('too-warm', T0 + 3 * DAY, 'brew1', PILL, 'resolved');
      expect(store.listAlertEvents(50, undefined, true).map((r) => Number(r.id))).toEqual([c, b, a]);
      expect(store.ackAlertEvents([b, cleared], T0 + 4 * DAY)).toEqual([b]);
      expect(store.ackAlertEvents([b], T0 + 5 * DAY)).toEqual([]);
      expect(store.db.prepare('SELECT acked_at FROM alert_events WHERE id = ?').get(b)).toEqual({ acked_at: T0 + 4 * DAY });

      // A brew that's deleted (by this version or another) takes its alerts' need for attention with it.
      store.deleteBrew('brew1');
      expect(store.ackSettledAlertEvents(T0 + 4 * DAY)).toEqual([a]);
      store.deletePill(THERMO);
      expect(store.listAlertEvents(50, undefined, true)).toEqual([]);

      const d = add('battery', T0 + 6 * DAY, null);
      const e = add('battery', T0 + 6 * DAY, null);
      expect(store.ackAlertEvents('all', T0 + 7 * DAY)).toEqual([d, e]);
    } finally {
      store.close();
    }
  });
});

describe('upgrading a database from 0.11.0 and 0.12.0 (schema 11)', () => {
  it('keeps every row and value, with every alert on the charts', () => {
    const file = join(tempDir(), 'rapthooker.db');
    schema11Database(file);
    const raw = new DatabaseSync(file);
    const before = dump(raw);
    raw.close();
    expect(Object.values(before.rows).every((rows) => rows.length > 0)).toBe(true);

    const store = new Store(file);
    try {
      expect(store.schemaVersion).toBe(MIGRATIONS.length);
      const after = dump(store.db, before.columns);
      for (const table of Object.keys(before.rows)) {
        const rows = table === 'meta' ? after.rows[table]!.filter((r) => !addedBookkeeping(r, before.rows.meta!)) : after.rows[table];
        expect(rows, table).toEqual(before.rows[table]);
      }
      // v12: nothing was taken off the charts.
      expect(store.db.prepare('SELECT DISTINCT hidden FROM alert_events').all()).toEqual([{ hidden: 0 }]);
    } finally {
      store.close();
    }
  });

  it("finds the alert that noted itself on a brew's timeline, and keeps it off the charts when 0.12.0 is put back", () => {
    const file = join(tempDir(), 'rapthooker.db');
    schema11Database(file);
    const store = new Store(file);
    let dryHop: number;
    try {
      dryHop = store.alertEventOfNote('ba1', PILL, T0 + 3 * DAY + 1)!;
      expect(store.getAlertEvent(dryHop)).toMatchObject({ rule_id: 'ba1', at: T0 + 3 * DAY, kind: 'fired', hidden: 0 });
      // Another rule's, another device's, one that cleared, or one too far off, isn't it.
      expect(store.alertEventOfNote('rule1', PILL, T0 + DAY)).toBeNull();
      expect(store.alertEventOfNote('ba1', THERMO, T0 + 3 * DAY)).toBeNull();
      expect(store.alertEventOfNote('ba1', PILL, T0 + 3 * DAY + ALERT_NOTE_MS + 1)).toBeNull();
      // Going off again moments later, the closest is it.
      const again = store.addAlertEvent({
        ruleId: 'ba1',
        ruleName: 'Dry hop',
        pillId: PILL,
        at: T0 + 3 * DAY + 4000,
        kind: 'fired',
        message: '',
        value: null,
      });
      expect(store.alertEventOfNote('ba1', PILL, T0 + 3 * DAY + 3000)).toBe(again);
      expect(store.alertEventOfNote('ba1', PILL, T0 + 3 * DAY + 1)).toBe(dryHop);

      expect(store.setAlertEventHidden(dryHop, true)).toBe(true);
      expect(store.setAlertEventHidden(999_999, true)).toBe(false);
    } finally {
      store.close();
    }

    // 0.12.0 put back: it records an alert, acknowledges what went off, and lists them.
    const old = new DatabaseSync(file);
    const battery = addAlertEvent011(old, 'rule1', 'Battery low', T0 + 5 * DAY, 'fired', 'Battery at 8%', 8, null);
    old.prepare(ACK_011).all(T0 + 5 * DAY, dryHop);
    old.prepare(ACK_011).all(T0 + 5 * DAY, battery);
    expect(old.prepare('SELECT * FROM alert_events ORDER BY id DESC LIMIT ?').all(1)).toMatchObject([
      { rule_name: 'Battery low', acked_at: T0 + 5 * DAY, brew_id: null },
    ]);
    old.close();

    const reopened = new Store(file);
    try {
      // What was taken off stays off; what 0.12.0 recorded is on the charts.
      expect(reopened.getAlertEvent(dryHop)).toMatchObject({ hidden: 1, acked_at: T0 + 3 * DAY });
      expect(reopened.getAlertEvent(battery)).toMatchObject({ hidden: 0, acked_at: T0 + 5 * DAY });
      expect(reopened.setAlertEventHidden(dryHop, false)).toBe(true);
      expect(reopened.getAlertEvent(dryHop)).toMatchObject({ hidden: 0 });
    } finally {
      reopened.close();
    }
  });
});

describe('upgrading a database from 0.12.1 (schema 12)', () => {
  it('keeps every row and value, without a final gravity typed in for any brew', () => {
    const file = join(tempDir(), 'rapthooker.db');
    schema12Database(file);
    const raw = new DatabaseSync(file);
    const before = dump(raw);
    raw.close();
    expect(Object.values(before.rows).every((rows) => rows.length > 0)).toBe(true);

    const store = new Store(file);
    try {
      expect(store.schemaVersion).toBe(MIGRATIONS.length);
      const after = dump(store.db, before.columns);
      for (const table of Object.keys(before.rows)) {
        const rows = table === 'meta' ? after.rows[table]!.filter((r) => !addedBookkeeping(r, before.rows.meta!)) : after.rows[table];
        expect(rows, table).toEqual(before.rows[table]);
      }
      // v13: every brew takes its final gravity from the pill, as before.
      expect(store.db.prepare('SELECT id, fg FROM brews ORDER BY id').all()).toEqual([
        { id: 'brew1', fg: null },
        { id: 'brew2', fg: null },
      ]);
    } finally {
      store.close();
    }
  });

  it("keeps a brew's typed final gravity when 0.12.1 is put back and changes or ends the brew, and one it starts has none", () => {
    const file = join(tempDir(), 'rapthooker.db');
    schema12Database(file);
    const store = new Store(file);
    try {
      store.saveBrew({ ...store.getBrewRow('brew1')!, fg: 1.011 });
      store.saveBrew({ ...store.getBrewRow('brew2')!, fg: 1.0105 });
    } finally {
      store.close();
    }

    // 0.12.1 put back: it renames one brew, ends the other, and starts a new one.
    const old = new DatabaseSync(file);
    const brew1 = old.prepare('SELECT * FROM brews WHERE id = ?').get('brew1') as { started_at: number; created_at: number };
    old.prepare(SAVE_BREW_0121).run('brew1', PILL, brew1.started_at, T0 + 5 * DAY, '{"name":"Hazy IPA #4","stats":{}}', brew1.created_at);
    old.prepare(SAVE_BREW_0121).run('brew2', PILL, T0 - 30 * DAY, T0 - 10 * DAY, '{"name":"Pils (lagered)"}', T0 - 30 * DAY);
    old.prepare(SAVE_BREW_0121).run('brew3', THERMO, T0 + 6 * DAY, null, '{"name":"Saison"}', T0 + 6 * DAY);
    old.close();

    const reopened = new Store(file);
    try {
      expect(reopened.db.prepare('SELECT id, ended_at, json, fg FROM brews ORDER BY id').all()).toEqual([
        { id: 'brew1', ended_at: T0 + 5 * DAY, json: '{"name":"Hazy IPA #4","stats":{}}', fg: 1.011 },
        { id: 'brew2', ended_at: T0 - 10 * DAY, json: '{"name":"Pils (lagered)"}', fg: 1.0105 },
        { id: 'brew3', ended_at: null, json: '{"name":"Saison"}', fg: null },
      ]);
    } finally {
      reopened.close();
    }
  });
});

/** What 0.13.1-pressure.1 and .2 run to store a reading with a pressure, and to add it to its 15-minute bucket (from their tags). */
const ADD_READING_PRESSURE =
  'INSERT OR IGNORE INTO readings (pill_id, ts, sg, temp, velocity, battery, rssi, x, y, z, tilt, voltage, distance, pressure, flags) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';
const ADD_ROLLUP_PRESSURE = `
  INSERT INTO rollups (pill_id, bucket, n, sg, sg_n, sg_all, sg_missing, temp, temp_missing, velocity, velocity_n, battery,
    battery_missing, rssi, rssi_n, x, y, z, xyz_missing, tilt, tilt_n, voltage, voltage_n, distance, distance_n, pressure, pressure_n)
  VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT (pill_id, bucket) DO UPDATE SET
    n = n + 1, sg = sg + excluded.sg, sg_n = sg_n + excluded.sg_n, sg_all = sg_all + excluded.sg_all,
    sg_missing = sg_missing + excluded.sg_missing, temp = temp + excluded.temp, temp_missing = temp_missing + excluded.temp_missing,
    velocity = velocity + excluded.velocity, velocity_n = velocity_n + excluded.velocity_n,
    battery = battery + excluded.battery, battery_missing = battery_missing + excluded.battery_missing,
    rssi = rssi + excluded.rssi, rssi_n = rssi_n + excluded.rssi_n,
    x = x + excluded.x, y = y + excluded.y, z = z + excluded.z, xyz_missing = xyz_missing + excluded.xyz_missing,
    tilt = tilt + excluded.tilt, tilt_n = tilt_n + excluded.tilt_n, voltage = voltage + excluded.voltage,
    voltage_n = voltage_n + excluded.voltage_n, distance = distance + excluded.distance, distance_n = distance_n + excluded.distance_n,
    pressure = pressure + excluded.pressure, pressure_n = pressure_n + excluded.pressure_n`;

describe('a database from the 0.13.1 pressure betas (schema 14)', () => {
  const PRESSURE = '68ee8f123486';
  const SCALE = 'scale-3c84279a1b2c-0';
  const addPressure = (db: DatabaseSync, ts: number, kPa: number) => {
    db.prepare(ADD_READING_PRESSURE).run(PRESSURE, ts, null, 28.1, null, null, -76, null, null, null, null, null, null, kPa, 0);
    db.prepare(ADD_ROLLUP_PRESSURE).run(PRESSURE, T0, 0, 0, 0, 1, 28.1, 0, 0, 0, 0, 1, -76, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, kPa, 1);
  };

  it('keeps every row and value, the pressures too, and stays right when the beta is put back and records into it', () => {
    const file = join(tempDir(), 'rapthooker.db');
    schema12Database(file);
    const db = new DatabaseSync(file);
    const ran = MIGRATIONS.slice(12, 14);
    for (const sql of ran) db.exec(sql);
    db.exec('PRAGMA user_version = 14');
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run(
      MIGRATION_HASHES_KEY,
      JSON.stringify([...Array.from({ length: 12 }, () => null), ...ran.map(migrationHash)]),
    );
    addPressure(db, T0 + 1000, 222.701);
    const before = dump(db);
    db.close();

    const store = new Store(file);
    try {
      expect(store.schemaVersion).toBe(MIGRATIONS.length);
      const after = dump(store.db, before.columns);
      for (const table of Object.keys(before.rows)) {
        const same = (rows: Record<string, unknown>[]) =>
          rows.filter((r) => r.key !== MIGRATION_HASHES_KEY && r.key !== COMPACT_AFTER_UPGRADE_KEY);
        expect(same(after.rows[table]!), table).toEqual(same(before.rows[table]!));
      }
      store.addReading(SCALE, {
        ts: T0 + 1000,
        sg: null,
        temp: null,
        velocity: null,
        battery: null,
        rssi: -58,
        x: null,
        y: null,
        z: null,
        weight: 13_000,
        flags: 0,
      });
    } finally {
      store.close();
    }

    // The beta put back: its migrations are the first 14 here, and its own SQL still works.
    const beta = new DatabaseSync(file);
    const noted = JSON.parse((beta.prepare('SELECT value FROM meta WHERE key = ?').get(MIGRATION_HASHES_KEY) as { value: string }).value);
    expect(noted[13]).toBe(migrationHash(MIGRATIONS[13]!));
    addPressure(beta, T0 + 61_000, 230.285);
    beta.close();

    const again = new Store(file);
    try {
      expect(again.db.prepare('SELECT ts, pressure, weight FROM readings WHERE pill_id = ? ORDER BY ts').all(PRESSURE)).toEqual([
        { ts: T0 + 1000, pressure: 222.701, weight: null },
        { ts: T0 + 61_000, pressure: 230.285, weight: null },
      ]);
      expect(again.db.prepare('SELECT n, pressure_n, weight, weight_n FROM rollups WHERE pill_id = ?').get(PRESSURE)).toEqual({
        n: 2,
        pressure_n: 2,
        weight: 0,
        weight_n: 0,
      });
      expect(again.db.prepare('SELECT pressure, pressure_n, weight, weight_n FROM rollups WHERE pill_id = ?').get(SCALE)).toEqual({
        pressure: 0,
        pressure_n: 0,
        weight: 13_000,
        weight_n: 1,
      });
    } finally {
      again.close();
    }
  });
});

describe("RogueBrew Scales' weights and tables (v15), on a database 0.12.1 left", () => {
  const SCALE = 'scale-3c84279a1b2c-0';

  it('keeps every row and value, and adds an empty weight column and empty tables for scales', () => {
    const file = join(tempDir(), 'rapthooker.db');
    schema12Database(file);
    const raw = new DatabaseSync(file);
    const before = dump(raw);
    raw.close();

    const store = new Store(file);
    try {
      expect(store.schemaVersion).toBe(MIGRATIONS.length);
      const after = dump(store.db, before.columns);
      expect(Object.keys(after.rows).sort()).toEqual(Object.keys(before.rows).sort());
      for (const table of Object.keys(before.rows)) {
        const rows = table === 'meta' ? after.rows[table]!.filter((r) => !addedBookkeeping(r, before.rows.meta!)) : after.rows[table];
        expect(rows, table).toEqual(before.rows[table]);
      }
      // v15: no reading had a weight, and no 15-minute average counts one.
      expect(store.db.prepare('SELECT COUNT(*) AS n FROM readings').get()).not.toEqual({ n: 0 });
      expect(store.db.prepare('SELECT COUNT(*) AS n FROM readings WHERE weight IS NOT NULL').get()).toEqual({ n: 0 });
      expect(store.db.prepare('SELECT COUNT(*) AS n FROM rollups WHERE weight != 0 OR weight_n != 0').get()).toEqual({ n: 0 });
      expect(store.listScaleBoardRows()).toEqual([]);
      expect(store.listScaleEvents(PILL, 10)).toEqual([]);
      const h = store.history(PILL, T0 - 2 * DAY, T0 + 4 * DAY, { maxPoints: 1000, gapMs: DAY, offsets: { gravity: 0, temperature: 0 } });
      expect(h.weight).toBeUndefined();
    } finally {
      store.close();
    }
  });

  it('stays right when 0.12.1 is put back and records into it, next to a scale this version recorded', () => {
    const file = join(tempDir(), 'rapthooker.db');
    schema12Database(file);
    const store = new Store(file);
    const scaleReading = { sg: null, temp: null, velocity: null, battery: null, rssi: -58, x: null, y: null, z: null, flags: 0 };
    store.addReading(SCALE, { ...scaleReading, ts: T0 + 4 * DAY, weight: 13_150.2 });
    store.saveScaleBoard('3c84279a1b2c', { name: 'Keezer', token: 'k' }, T0);
    store.addScaleEvent(SCALE, T0 + 4 * DAY, 'pour', { g: 573 });
    store.close();

    // 0.12.1 put back: it records a pill's reading with its own SQL, into the same 15-minute bucket.
    const db = new DatabaseSync(file);
    addReading0121(db, PILL, { ts: T0 + 4 * DAY + 1000, sg: 1.0118, temp: 18.4, battery: 80, rssi: -60 });
    addReading0121(db, PILL, { ts: T0 + 4 * DAY + 2000, sg: 1.0117, temp: 18.3, battery: 80, rssi: -61 });
    expect(db.prepare('SELECT weight FROM readings WHERE pill_id = ? AND ts > ?').all(PILL, T0 + 4 * DAY)).toEqual([
      { weight: null },
      { weight: null },
    ]);
    db.close();

    const again = new Store(file);
    try {
      // The pill's readings count as having no weight; the scale's keeps its own.
      expect(again.db.prepare('SELECT n, weight, weight_n FROM rollups WHERE pill_id = ? AND bucket = ?').get(PILL, T0 + 4 * DAY)).toEqual({
        n: 2,
        weight: 0,
        weight_n: 0,
      });
      expect(again.db.prepare('SELECT n, weight, weight_n, temp_missing FROM rollups WHERE pill_id = ?').get(SCALE)).toEqual({
        n: 1,
        weight: 13_150.2,
        weight_n: 1,
        temp_missing: 1,
      });
      expect(again.latestReadings(SCALE, 1)[0]).toMatchObject({ weight: 13_150.2, temp: null, sg: null });
      expect(again.latestReadings(PILL, 1)[0]).toMatchObject({ sg: 1.0117, temp: 18.3, weight: null });
      expect(again.listScaleBoardRows()).toMatchObject([{ id: '3c84279a1b2c' }]);
      expect(again.listScaleEvents(SCALE, 10)).toMatchObject([{ kind: 'pour', at: T0 + 4 * DAY }]);
    } finally {
      again.close();
    }
  });

  it("keeps a scale's weight in its 15-minute averages, for when its readings are gone", () => {
    const store = new Store(join(tempDir(), 'rapthooker.db'));
    try {
      const reading = { sg: null, temp: null, velocity: null, battery: null, rssi: -61, x: null, y: null, z: null, flags: 0 };
      store.addReading(SCALE, { ...reading, ts: T0 + 60_000, weight: 13_000 });
      store.addReading(SCALE, { ...reading, ts: T0 + 120_000, weight: 12_900 });
      expect(store.db.prepare('SELECT n, weight, weight_n, temp_missing, sg_missing FROM rollups WHERE pill_id = ?').get(SCALE)).toEqual({
        n: 2,
        weight: 25_900,
        weight_n: 2,
        temp_missing: 2,
        sg_missing: 2,
      });
      expect(store.maxWeight(SCALE, T0, T0 + DAY)).toBe(13_000);
      store.pruneRaw(T0 + DAY);
      const h = store.history(SCALE, T0 - DAY, T0 + DAY, {
        maxPoints: 10,
        gapMs: DAY,
        offsets: { gravity: 0, temperature: 0 },
        rawFrom: T0 + DAY,
      });
      expect(h.weight?.filter((v) => v !== null)).toEqual([12_950]);
      expect(h.temperature.filter((v) => v !== null)).toEqual([]);
      expect(h.gravity.filter((v) => v !== null)).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("deletes a platform's events with it, and nothing else's", () => {
    const store = new Store(join(tempDir(), 'rapthooker.db'));
    try {
      store.addScaleEvent(SCALE, T0, 'refill', { added_g: 6000 });
      store.addScaleEvent('scale-3c84279a1b2c-1', T0, 'pour', { g: 500 });
      expect(store.hasScaleEvent(SCALE, T0, 'refill')).toBe(true);
      store.deletePill(SCALE);
      expect(store.listScaleEvents(SCALE, 10)).toEqual([]);
      expect(store.listScaleEvents('scale-3c84279a1b2c-1', 10)).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  it('finds events by the ids scales give them (v16), and those from before them by what and when', () => {
    const store = new Store(join(tempDir(), 'rapthooker.db'));
    try {
      store.addScaleEvent(SCALE, T0, 'pour', { g: 573 });
      const id = '3c84279a1b2c-0-1795129344-pour';
      store.addScaleEvent(SCALE, T0 + 60_000, 'pour', { g: 300 }, id);
      expect(store.scaleEventsBetween(SCALE, T0, T0 + 1)).toEqual([{ at: T0, kind: 'pour', json: '{"g":573}', event_id: null }]);
      expect(store.hasScaleEventId(SCALE, id)).toBe(true);
      expect(store.hasScaleEventId('scale-3c84279a1b2c-1', id)).toBe(false);
      expect(store.listScaleEvents(SCALE, 10).map((e) => e.json)).toEqual(['{"g":300}', '{"g":573}']);
    } finally {
      store.close();
    }
  });
});

describe("a database a development build with scales left (the scales' migrations as 14 and 15, without the 0.13.1 betas' 14)", () => {
  const SCALE = 'scale-3c84279a1b2c-0';

  /** 0.12.1's database, upgraded by such a build to `schema` (14 or 15), with a scale's reading, event and board in it. */
  function scaleBuildDatabase(file: string, schema: 14 | 15): void {
    schema12Database(file);
    const db = new DatabaseSync(file);
    const ran = [MIGRATIONS[12]!, ...MIGRATIONS.slice(14, schema + 1)];
    for (const sql of ran) db.exec(sql);
    db.exec(`PRAGMA user_version = ${schema}`);
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run(
      MIGRATION_HASHES_KEY,
      JSON.stringify([...Array.from({ length: 12 }, () => null), ...ran.map(migrationHash)]),
    );
    db.prepare('INSERT INTO readings (pill_id, ts, rssi, weight, flags) VALUES (?, ?, ?, ?, 0)').run(SCALE, T0, -58, 13_150.2);
    db.prepare(
      `INSERT INTO rollups (pill_id, bucket, n, sg, temp, velocity, velocity_n, battery, rssi, rssi_n, x, y, z, sg_missing, temp_missing,
         battery_missing, xyz_missing, weight, weight_n) VALUES (?, ?, 1, 0, 0, 0, 0, 0, -58, 1, 0, 0, 0, 1, 1, 1, 1, ?, 1)`,
    ).run(SCALE, T0, 13_150.2);
    db.prepare('INSERT INTO scale_boards (id, json, created_at) VALUES (?, ?, ?)').run('3c84279a1b2c', '{"name":"Keezer"}', T0);
    db.prepare('INSERT INTO scale_events (pill_id, at, kind, json) VALUES (?, ?, ?, ?)').run(SCALE, T0, 'pour', '{"g":573}');
    db.close();
  }

  it.each([14, 15] as const)('at schema %i: keeps every row and value, and puts its migrations in order', (schema) => {
    const file = join(tempDir(), 'rapthooker.db');
    scaleBuildDatabase(file, schema);
    const raw = new DatabaseSync(file);
    const before = dump(raw);
    raw.close();

    const copies: number[] = [];
    const store = new Store(file, { beforeUpgrade: (_copyTo, from) => void copies.push(from) });
    try {
      expect(copies).toEqual([schema]);
      expect(store.schemaVersion).toBe(MIGRATIONS.length);
      const after = dump(store.db, before.columns);
      for (const table of Object.keys(before.rows)) {
        const same = (rows: Record<string, unknown>[]) =>
          rows.filter((r) => r.key !== MIGRATION_HASHES_KEY && r.key !== COMPACT_AFTER_UPGRADE_KEY);
        expect(same(after.rows[table]!), table).toEqual(same(before.rows[table]!));
      }
      expect(JSON.parse(store.getMeta(MIGRATION_HASHES_KEY)!)).toEqual([
        ...Array.from({ length: 12 }, () => null),
        ...MIGRATIONS.slice(12).map(migrationHash),
      ]);
      // It has the columns and tables a new database does.
      const tables = (db: DatabaseSync) =>
        Object.fromEntries(Object.entries(dump(db).columns).map(([table, columns]) => [table, [...columns].sort()]));
      const fresh = new Store(join(dir, 'fresh.db'));
      expect(tables(store.db)).toEqual(tables(fresh.db));
      fresh.close();
      expect(store.latestReadings(SCALE, 1)[0]).toMatchObject({ weight: 13_150.2 });
    } finally {
      store.close();
    }
    // Opened again, there's nothing left to do.
    const again = new Store(file, { beforeUpgrade: () => expect.unreachable() });
    expect(again.schemaVersion).toBe(MIGRATIONS.length);
    again.close();
  });

  it('is still refused if one of its migrations was different', () => {
    const file = join(tempDir(), 'rapthooker.db');
    scaleBuildDatabase(file, 15);
    const db = new DatabaseSync(file);
    const noted = JSON.parse((db.prepare('SELECT value FROM meta WHERE key = ?').get(MIGRATION_HASHES_KEY) as { value: string }).value);
    noted[14] = migrationHash('ALTER TABLE scale_events ADD COLUMN something_else TEXT');
    db.prepare('UPDATE meta SET value = ? WHERE key = ?').run(JSON.stringify(noted), MIGRATION_HASHES_KEY);
    db.close();
    expect(() => new Store(file)).toThrow(IncompatibleDatabaseError);
  });
});

describe('upgrading a database from 0.13.0 (schema 13)', () => {
  it('keeps every row and value, with no pressure in any reading', () => {
    const file = join(tempDir(), 'rapthooker.db');
    schema13Database(file);
    const raw = new DatabaseSync(file);
    const before = dump(raw);
    raw.close();
    expect(Object.values(before.rows).every((rows) => rows.length > 0)).toBe(true);

    const store = new Store(file);
    try {
      expect(store.schemaVersion).toBe(MIGRATIONS.length);
      const after = dump(store.db, before.columns);
      for (const table of Object.keys(before.rows)) {
        const rows = table === 'meta' ? after.rows[table]!.filter((r) => !addedBookkeeping(r, before.rows.meta!)) : after.rows[table];
        expect(rows, table).toEqual(before.rows[table]);
      }
      // v14: no reading so far has a pressure, and no 15-minute bucket counts one.
      expect(store.db.prepare('SELECT COUNT(*) AS n FROM readings WHERE pressure IS NOT NULL').get()).toEqual({ n: 0 });
      expect(store.db.prepare('SELECT TOTAL(pressure) AS p, TOTAL(pressure_n) AS pn FROM rollups').get()).toEqual({ p: 0, pn: 0 });
      expect(store.latestReadings(CHAMBER, 1)[0]).toMatchObject({ temp: 4.2, sg: null, pressure: null });
    } finally {
      store.close();
    }
  });

  it("keeps a Pressure Controller's readings when 0.13.0 is put back and records into it, averaging only those with one", () => {
    const file = join(tempDir(), 'rapthooker.db');
    schema13Database(file);
    const PRESSURE = '68ee8f123486';
    const store = new Store(file);
    try {
      const reading = { sg: null, velocity: null, battery: null, rssi: -76, x: null, y: null, z: null, flags: 0 };
      store.addReading(PRESSURE, { ...reading, ts: T0 + 1000, temp: 28.1, pressure: 222.701 });
      store.addReading(PRESSURE, { ...reading, ts: T0 + 61_000, temp: 28.0, pressure: 230.285 });
    } finally {
      store.close();
    }

    // 0.13.0 put back: it doesn't know the device's kind, so it records nothing for it, but goes on recording the
    // chamber (and reads it back) with its own SQL, which doesn't know the pressure column.
    const old = new DatabaseSync(file);
    old.prepare(ADD_READING_0130).run(CHAMBER, T0 + 2000, null, 4.4, null, null, -63, null, null, null, null, null, null, 0);
    old.prepare(ADD_ROLLUP_0130).run(CHAMBER, T0, 0, 0, 0, 1, 4.4, 0, 0, 0, 0, 1, -63, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0);
    expect(old.prepare(READINGS_0130).all(CHAMBER)).toHaveLength(2);
    expect(old.prepare(READINGS_0130).all(PRESSURE)).toEqual([
      expect.objectContaining({ ts: T0 + 1000, temp: 28.1, sg: null, distance: null }),
      expect.objectContaining({ ts: T0 + 61_000, temp: 28.0 }),
    ]);
    old.close();

    const again = new Store(file);
    try {
      expect(again.latestReadings(CHAMBER, 1)[0]).toMatchObject({ ts: T0 + 2000, temp: 4.4, pressure: null });
      expect(again.latestReadings(PRESSURE, 2).map((r) => r.pressure)).toEqual([230.285, 222.701]);
      expect(again.db.prepare('SELECT n, pressure, pressure_n FROM rollups WHERE pill_id = ?').get(CHAMBER)).toEqual({
        n: 2,
        pressure: 0,
        pressure_n: 0,
      });
      expect(again.db.prepare('SELECT n, pressure, pressure_n FROM rollups WHERE pill_id = ?').get(PRESSURE)).toEqual({
        n: 2,
        pressure: expect.closeTo(452.986, 6),
        pressure_n: 2,
      });
      // Once the raw readings are gone, the 15-minute averages carry the pressure, and nothing else gets one.
      again.pruneRaw(T0 + DAY);
      const opts = { maxPoints: 10, gapMs: DAY, offsets: { gravity: 0, temperature: 0 }, rawFrom: T0 + DAY };
      expect(again.history(PRESSURE, T0 - DAY, T0 + DAY, opts).pressure?.filter((v) => v !== null)).toEqual([226.493]);
      expect(again.history(CHAMBER, T0 - DAY, T0 + DAY, opts).pressure).toBeUndefined();
    } finally {
      again.close();
    }
  });
});

describe('a database from a newer version', () => {
  it('is used as it is, unless that version said older ones no longer can', () => {
    const file = join(tempDir(), 'rapthooker.db');
    schema3Database(file);
    new Store(file).close();
    const db = new DatabaseSync(file);
    db.exec(`PRAGMA user_version = ${MIGRATIONS.length + 1}`);
    db.close();

    const store = new Store(file);
    expect(store.schemaVersion).toBe(MIGRATIONS.length + 1);
    expect(store.countReadings()).toBe(3);
    store.setMeta(MIN_SCHEMA_KEY, String(MIGRATIONS.length + 1));
    store.close();

    expect(() => new Store(file)).toThrow(IncompatibleDatabaseError);
    expect(() => new Store(file)).toThrow(/newer version of BrewHooker/);
    const after = new DatabaseSync(file, { readOnly: true });
    expect(after.prepare('SELECT COUNT(*) AS n FROM readings').get()).toEqual({ n: 3 });
    after.close();
  });

  it('notes the migrations it runs, and is used as it is when a newer version has noted more', () => {
    // However it was built: a checkout with CRLF line endings notes the same as one with LF.
    expect(migrationHash('CREATE TABLE x (id TEXT);\r\nCREATE INDEX x_id ON x (id);\r\n')).toBe(
      migrationHash('CREATE TABLE x (id TEXT);\nCREATE INDEX x_id ON x (id);\n'),
    );
    // Pinned: hubs keep these, so how a migration is hashed can never change (this is migration 1 as 0.3.0 released it).
    expect(migrationHash(MIGRATIONS[0]!)).toBe('4451e42118c48ed1');
    const fresh = new Store(join(tempDir(), 'fresh.db'));
    expect(JSON.parse(fresh.getMeta(MIGRATION_HASHES_KEY)!)).toEqual(MIGRATIONS.map(migrationHash));
    fresh.close();

    // A release from before migrations were noted left this one: the ones it ran stay unknown.
    const file = join(tempDir(), 'rapthooker.db');
    schema3Database(file);
    const store = new Store(file);
    const noted = JSON.parse(store.getMeta(MIGRATION_HASHES_KEY)!) as (string | null)[];
    expect(noted).toEqual([null, null, null, ...MIGRATIONS.slice(3).map(migrationHash)]);
    // A newer version (since put back) ran one more and noted it.
    store.setMeta(MIGRATION_HASHES_KEY, JSON.stringify([...noted, migrationHash('CREATE TABLE added_later (id TEXT)')]));
    store.db.exec(`CREATE TABLE added_later (id TEXT); PRAGMA user_version = ${MIGRATIONS.length + 1}`);
    store.close();

    const reopened = new Store(file);
    expect(reopened.schemaVersion).toBe(MIGRATIONS.length + 1);
    expect(reopened.countReadings()).toBe(3);
    reopened.close();
  });

  it("refuses a database that had a migration this version has, but a different one, and doesn't touch it", () => {
    const file = join(tempDir(), 'rapthooker.db');
    schema3Database(file);
    new Store(file).close();
    const db = new DatabaseSync(file);
    // A development build's migration 5, before it was changed and released: the database went its own way.
    const noted = JSON.parse((db.prepare('SELECT value FROM meta WHERE key = ?').get(MIGRATION_HASHES_KEY) as { value: string }).value);
    noted[4] = migrationHash('ALTER TABLE readings ADD COLUMN something_else REAL');
    db.prepare('UPDATE meta SET value = ? WHERE key = ?').run(JSON.stringify(noted), MIGRATION_HASHES_KEY);
    db.close();

    expect(() => new Store(file)).toThrow(IncompatibleDatabaseError);
    expect(() => new Store(file)).toThrow(/database change 5 isn't the same as this version's/);
    try {
      new Store(file);
    } catch (err) {
      expect((err as IncompatibleDatabaseError).reason).toBe('diverged');
    }
    const after = new DatabaseSync(file, { readOnly: true });
    expect(after.prepare('SELECT COUNT(*) AS n FROM readings').get()).toEqual({ n: 3 });
    after.close();
  });

  it("keeps a device's settings it doesn't understand, and records nothing for a kind it doesn't know", () => {
    const file = join(tempDir(), 'rapthooker.db');
    schema3Database(file);
    const store = new Store(file);
    // A kind of device a version after this one may add (iSpindel was one, until this version knew it).
    const future = {
      kind: 'future-hydrometer',
      name: 'Floaty',
      color: '#34d399',
      offsets: { gravity: 0, temperature: 0 },
      info: {},
      polynomial: '0.0001*tilt^2',
    };
    store.savePill('future1', 'C4:DE:E2:00:00:01', future, T0);
    const now = T0 + DAY;
    const clock = new ClockGuard({ syncFile: null, maxWaitMs: 0, now: () => now, mono: () => now });
    const pills = new PillService(store, clock, silent, () => now);
    pills.load();
    try {
      // A pill's saved settings come back with everything they had, plus what's new.
      expect(pills.get(PILL)?.exclusions).toEqual([]);
      pills.update(PILL, { name: 'Hazy IPA (renamed)' });
      const saved = JSON.parse(store.listPillRows().find((r) => r.id === PILL)!.json) as Record<string, unknown>;
      expect(saved).toMatchObject({ kind: 'pill', name: 'Hazy IPA (renamed)', info: { firmware: '20250319_055542_b3788ba' } });

      expect(pills.get('future1')?.kind).toBe('future-hydrometer');
      pills.update('future1', { name: 'Floaty 2' });
      const kept = JSON.parse(store.listPillRows().find((r) => r.id === 'future1')!.json) as Record<string, unknown>;
      expect(kept).toMatchObject({ kind: 'future-hydrometer', name: 'Floaty 2', polynomial: '0.0001*tilt^2' });
      for (const [companyId, data] of [
        [RAPT_COMPANY_ID, Buffer.from(CAPTURED.metricsFalling, 'hex')],
        [APPLE_COMPANY_ID, encodeRaptThermometer(18)],
        [APPLE_COMPANY_ID, encodeTilt({ color: 'Red', tempF: 68, sg: 1.05 })],
        [RAPT_COMPANY_ID, encodeRaptLaser({ mac: 'C4:DE:E2:00:00:01', distance: 300, battery: 80, temp: 4 })],
      ] as const) {
        pills.handleAdvert({
          address: 'C4:DE:E2:00:00:01',
          rssi: -50,
          manufacturer: new Map([[companyId, data]]),
          at: now,
          mono: now,
          cached: false,
        });
      }
      expect(store.countReadings('future1')).toBe(0);
      expect(pills.get('future1')?.kind).toBe('future-hydrometer');
    } finally {
      pills.stop();
      store.close();
    }
  });
});

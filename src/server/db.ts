import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { DatabaseSync, backup as sqliteBackup, type SQLInputValue, type StatementSync } from 'node:sqlite';
import { ALERT_NOTE_MS, DEFAULT_PILL_MODEL, rollingSlope, SMOOTHING_MS, smooth, tiltGravity } from '@rapthooker/shared';
import { LOG_KINDS } from './keg-left.js';
import type { History, Offsets, PillModel, WebhookDelivery } from '@rapthooker/shared';

/**
 * A reading as decoded from a device, before calibration offsets. What a device doesn't measure is null (a RAPT
 * Thermometer has no gravity, battery or accelerometer; an iSpindel sends its tilt as an angle, not accelerometer
 * values).
 */
export interface RawReading {
  ts: number;
  sg: number | null;
  /** °C. Every kind of device measures it but a scale's platform (null). */
  temp: number | null;
  velocity: number | null;
  battery: number | null;
  rssi: number | null;
  x: number | null;
  y: number | null;
  z: number | null;
  /** Angle from vertical, degrees, from a device that sends it rather than accelerometer values (iSpindels). */
  tilt?: number | null;
  /** Battery voltage, V (iSpindels). */
  voltage?: number | null;
  /** mm from the sensor down to the beer (RAPT Laser Levels). */
  distance?: number | null;
  /** kPa above the air around it, gauge (RAPT Pressure Controllers). */
  pressure?: number | null;
  /** g on a scale's platform (RogueBrew Scales). */
  weight?: number | null;
  /** FLAG_* bits. */
  flags: number;
}

/** The columns a RawReading is read from. */
const READING_COLUMNS = 'ts, sg, temp, velocity, battery, rssi, x, y, z, tilt, voltage, distance, pressure, weight, flags';

/**
 * Schema versions, applied in order; the database's user_version says how many have run. People's brewing history is
 * in these tables: read docs/data-compatibility.md before adding one. Never edit, reorder or remove one once released,
 * betas included (test/compatibility.test.ts checks every release tag), and every release must keep working on a
 * database that any other release, older or newer, has used.
 */
export const MIGRATIONS: string[] = [
  `
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE pills (id TEXT PRIMARY KEY, address TEXT NOT NULL UNIQUE, json TEXT NOT NULL, created_at INTEGER NOT NULL);
  CREATE TABLE readings (
    pill_id TEXT NOT NULL, ts INTEGER NOT NULL,
    sg REAL NOT NULL, temp REAL NOT NULL, velocity REAL, battery REAL NOT NULL, rssi INTEGER,
    x REAL NOT NULL, y REAL NOT NULL, z REAL NOT NULL,
    PRIMARY KEY (pill_id, ts)
  ) WITHOUT ROWID;
  CREATE TABLE rollups (
    pill_id TEXT NOT NULL, bucket INTEGER NOT NULL, n INTEGER NOT NULL,
    sg REAL NOT NULL, temp REAL NOT NULL, velocity REAL NOT NULL, velocity_n INTEGER NOT NULL,
    battery REAL NOT NULL, rssi REAL NOT NULL, rssi_n INTEGER NOT NULL, x REAL NOT NULL, y REAL NOT NULL, z REAL NOT NULL,
    PRIMARY KEY (pill_id, bucket)
  ) WITHOUT ROWID;
  CREATE TABLE brews (
    id TEXT PRIMARY KEY, pill_id TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER, json TEXT NOT NULL, created_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX brews_one_active ON brews (pill_id) WHERE ended_at IS NULL;
  CREATE INDEX brews_pill ON brews (pill_id, started_at);
  CREATE TABLE webhooks (id TEXT PRIMARY KEY, json TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
  CREATE TABLE webhook_state (
    webhook_id TEXT NOT NULL, pill_id TEXT NOT NULL, last_sent_at INTEGER, last_reading_ts INTEGER, last_ok INTEGER,
    failures INTEGER NOT NULL DEFAULT 0, retry_at INTEGER,
    PRIMARY KEY (webhook_id, pill_id)
  ) WITHOUT ROWID;
  CREATE TABLE webhook_deliveries (
    id INTEGER PRIMARY KEY AUTOINCREMENT, webhook_id TEXT NOT NULL, pill_id TEXT, at INTEGER NOT NULL, ok INTEGER NOT NULL,
    status INTEGER, duration_ms INTEGER NOT NULL, method TEXT NOT NULL, url TEXT NOT NULL, request_body TEXT,
    response_body TEXT, error TEXT, test INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX webhook_deliveries_hook ON webhook_deliveries (webhook_id, id);
  CREATE INDEX webhook_deliveries_at ON webhook_deliveries (at);
  CREATE TABLE alert_rules (id TEXT PRIMARY KEY, json TEXT NOT NULL, created_at INTEGER NOT NULL);
  CREATE TABLE alert_state (
    rule_id TEXT NOT NULL, pill_id TEXT NOT NULL, active INTEGER NOT NULL, last_fired_at INTEGER,
    PRIMARY KEY (rule_id, pill_id)
  ) WITHOUT ROWID;
  CREATE TABLE alert_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, rule_id TEXT NOT NULL, rule_name TEXT NOT NULL, pill_id TEXT NOT NULL,
    at INTEGER NOT NULL, kind TEXT NOT NULL, message TEXT NOT NULL, value REAL
  );
  CREATE INDEX alert_events_at ON alert_events (at);
  CREATE TABLE push_subs (endpoint TEXT PRIMARY KEY, json TEXT NOT NULL, user TEXT NOT NULL, created_at INTEGER NOT NULL);
  `,
  // v2: implausible-reading flags (bit 0: the pill didn't look like it was floating), with rollups averaging only
  // plausible gravity; brew events; API tokens; notification channels.
  `
  ALTER TABLE readings ADD COLUMN flags INTEGER NOT NULL DEFAULT 0;
  UPDATE readings SET flags = 1 WHERE sg < 0.98 OR sg > 1.2;
  ALTER TABLE rollups ADD COLUMN sg_all REAL NOT NULL DEFAULT 0;
  ALTER TABLE rollups ADD COLUMN sg_n INTEGER NOT NULL DEFAULT 0;
  UPDATE rollups SET sg_all = sg, sg_n = n;
  UPDATE rollups SET
    sg = (SELECT TOTAL(r.sg) FROM readings r WHERE r.pill_id = rollups.pill_id AND r.ts >= rollups.bucket AND r.ts < rollups.bucket + 900000 AND r.flags & 1 = 0),
    sg_n = (SELECT COUNT(*) FROM readings r WHERE r.pill_id = rollups.pill_id AND r.ts >= rollups.bucket AND r.ts < rollups.bucket + 900000 AND r.flags & 1 = 0)
  WHERE EXISTS (SELECT 1 FROM readings r WHERE r.pill_id = rollups.pill_id AND r.ts >= rollups.bucket AND r.ts < rollups.bucket + 900000);
  CREATE TABLE brew_events (id TEXT PRIMARY KEY, brew_id TEXT NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL);
  CREATE INDEX brew_events_brew ON brew_events (brew_id, at);
  CREATE TABLE api_tokens (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, scope TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, hint TEXT NOT NULL,
    created_at INTEGER NOT NULL, last_used_at INTEGER
  );
  CREATE TABLE channels (
    id TEXT PRIMARY KEY, json TEXT NOT NULL, created_at INTEGER NOT NULL, last_at INTEGER, last_ok INTEGER, last_error TEXT
  );
  `,
  // v3: webhooks remember the gravity and temperature they last sent (for change thresholds) and how far catch-up
  // has got (readings up to cursor_ts are dealt with).
  `
  ALTER TABLE webhook_state ADD COLUMN last_gravity REAL;
  ALTER TABLE webhook_state ADD COLUMN last_temp REAL;
  ALTER TABLE webhook_state ADD COLUMN cursor_ts INTEGER;
  `,
  // v4: what a device doesn't measure is NULL rather than 0 (a RAPT Thermometer has no gravity, battery or
  // accelerometer, and other kinds of device will measure other things). SQLite can't drop NOT NULL, so readings is
  // copied, every row, into a new table. Rollups count, for each measurement, the readings that didn't have it (a
  // bucket's average is sum / (n - missing)): counting what's missing rather than what's there keeps a bucket right
  // when an older version (put back after an update) adds a pill's reading, which has everything, without knowing
  // these columns. Development builds stored a thermometer's readings as zeros with flag 2: those become NULLs.
  `
  CREATE TABLE readings_v4 (
    pill_id TEXT NOT NULL, ts INTEGER NOT NULL,
    sg REAL, temp REAL, velocity REAL, battery REAL, rssi INTEGER, x REAL, y REAL, z REAL,
    flags INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (pill_id, ts)
  ) WITHOUT ROWID;
  INSERT INTO readings_v4 (pill_id, ts, sg, temp, velocity, battery, rssi, x, y, z, flags)
    SELECT pill_id, ts,
      CASE WHEN flags & 2 THEN NULL ELSE sg END, temp, velocity, CASE WHEN flags & 2 THEN NULL ELSE battery END, rssi,
      CASE WHEN flags & 2 THEN NULL ELSE x END, CASE WHEN flags & 2 THEN NULL ELSE y END, CASE WHEN flags & 2 THEN NULL ELSE z END,
      flags & ~2
    FROM readings;
  DROP TABLE readings;
  ALTER TABLE readings_v4 RENAME TO readings;
  ALTER TABLE rollups ADD COLUMN sg_missing INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE rollups ADD COLUMN temp_missing INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE rollups ADD COLUMN battery_missing INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE rollups ADD COLUMN xyz_missing INTEGER NOT NULL DEFAULT 0;
  UPDATE rollups SET sg_all = 0, sg_missing = n, battery = 0, battery_missing = n, x = 0, y = 0, z = 0, xyz_missing = n
    WHERE pill_id IN (SELECT id FROM pills WHERE CASE WHEN json_valid(json) THEN json_extract(json, '$.kind') END = 'thermometer');
  `,
  // v5: screens the hub has set up (small Wi-Fi displays that show a picture from it). Their settings are JSON like
  // the other tables; the id is the screen's MAC address. Older versions don't know the table and leave it alone.
  `
  CREATE TABLE screens (id TEXT PRIMARY KEY, json TEXT NOT NULL, created_at INTEGER NOT NULL);
  `,
  // v6: iSpindels (Wi-Fi hydrometers) send their tilt as an angle rather than accelerometer values, and their battery
  // as a voltage: two new columns, NULL for every other reading. Rollups sum them with a count of the readings that
  // had them (rather than of those that didn't, as in v4): versions from before never record either, so a row they
  // add rightly counts as having neither. Adding nullable columns doesn't rewrite the table.
  `
  ALTER TABLE readings ADD COLUMN tilt REAL;
  ALTER TABLE readings ADD COLUMN voltage REAL;
  ALTER TABLE rollups ADD COLUMN tilt REAL NOT NULL DEFAULT 0;
  ALTER TABLE rollups ADD COLUMN tilt_n INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE rollups ADD COLUMN voltage REAL NOT NULL DEFAULT 0;
  ALTER TABLE rollups ADD COLUMN voltage_n INTEGER NOT NULL DEFAULT 0;
  `,
  // v7: RAPT Laser Levels measure the distance down to the beer in a keg, mm: a new column, NULL for every other
  // reading, summed in the rollups with a count of the readings that had it (as tilt and voltage in v6).
  `
  ALTER TABLE readings ADD COLUMN distance REAL;
  ALTER TABLE rollups ADD COLUMN distance REAL NOT NULL DEFAULT 0;
  ALTER TABLE rollups ADD COLUMN distance_n INTEGER NOT NULL DEFAULT 0;
  `,
  // v8: kegs, a beer kegged up under a RAPT Laser Level (its name, style and ABV as JSON), from when it was kegged
  // until the keg was emptied. Older versions don't know the table and leave it alone.
  `
  CREATE TABLE kegs (
    id TEXT PRIMARY KEY, pill_id TEXT NOT NULL, json TEXT NOT NULL,
    kegged_at INTEGER NOT NULL, ended_at INTEGER, created_at INTEGER NOT NULL
  );
  CREATE INDEX kegs_pill ON kegs (pill_id, kegged_at);
  `,
  // v9: a brew event can last a while (a dry hop sitting for days): end_at, NULL for a moment, as every event before.
  // hidden (1) leaves an event off the charts; 0 for every event before. Older versions name the columns they write,
  // so an event they add is a moment and shown, and one they change keeps its end and whether it's hidden.
  `
  ALTER TABLE brew_events ADD COLUMN end_at INTEGER;
  ALTER TABLE brew_events ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0;
  `,
  // v10: alerts for one brew (an alert rule's settings as JSON, going with its brew), brew profiles (alerts and planned
  // events a brew can start with, as JSON), and on brew events: reminders for planned ones (remind: 1 to notify when
  // the event starts and when it ends; 0 for every event before), the start and end times a reminder went out for
  // (NULL: none yet), and the alert that noted it (alert_id; NULL for every event before, and ones people add). Older
  // versions don't know the tables and leave them alone. They name the columns they write, so an event they add doesn't
  // remind and isn't an alert's, and one they change keeps its reminder (and reminds again at a time they've moved it to).
  `
  CREATE TABLE brew_alerts (id TEXT PRIMARY KEY, brew_id TEXT NOT NULL, json TEXT NOT NULL, created_at INTEGER NOT NULL);
  CREATE INDEX brew_alerts_brew ON brew_alerts (brew_id);
  CREATE TABLE brew_profiles (id TEXT PRIMARY KEY, json TEXT NOT NULL, created_at INTEGER NOT NULL);
  ALTER TABLE brew_events ADD COLUMN remind INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE brew_events ADD COLUMN reminded_at INTEGER;
  ALTER TABLE brew_events ADD COLUMN reminded_end INTEGER;
  ALTER TABLE brew_events ADD COLUMN alert_id TEXT;
  `,
  // v11: on alert events, when an alert that went off was acknowledged (acked_at; NULL: not yet) and the brew it went
  // off in (brew_id; NULL for one without a brew running). Everything from before counts as seen. Older versions name
  // the columns they write, so an alert they record waits to be acknowledged, without a brew: it's taken as the brew's
  // that was running on its pill then.
  `
  ALTER TABLE alert_events ADD COLUMN acked_at INTEGER;
  ALTER TABLE alert_events ADD COLUMN brew_id TEXT;
  UPDATE alert_events SET acked_at = at WHERE kind = 'fired';
  `,
  // v12: an alert event can be left off the charts (hidden: 1, by the eye next to its note on a brew's timeline or by
  // deleting the note); 0 for every event before. Older versions don't know the column: an alert they record is on the
  // charts, and they show every alert, as they did.
  `
  ALTER TABLE alert_events ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0;
  `,
  // v13: a brew's final gravity typed in (SG), NULL to take it from the pill, as for every brew before. A column rather
  // than in the brew's JSON, which older versions save without the fields they don't know. They name the columns they
  // write: a brew they start has none, and one they change keeps it.
  `
  ALTER TABLE brews ADD COLUMN fg REAL;
  `,
  // v14: RAPT Pressure Controllers measure the pressure in a keg or fermenter, kPa above the air around it: a new
  // column, NULL for every other reading, summed in the rollups with a count of the readings that had it (as distance
  // in v7). Older versions never record it, so a reading they add has none, and they read and keep the rest as before.
  `
  ALTER TABLE readings ADD COLUMN pressure REAL;
  ALTER TABLE rollups ADD COLUMN pressure REAL NOT NULL DEFAULT 0;
  ALTER TABLE rollups ADD COLUMN pressure_n INTEGER NOT NULL DEFAULT 0;
  `,
  // v15: RogueBrew Scales. A scale's platform is weighed: the weight on it in g, a new column, NULL for every other
  // reading, summed in the rollups with a count of the readings that had it (as distance in v7). Its readings have no
  // temperature (temp is NULL, which v4 allowed for). The scales the hub has set up (their settings and the keys it gave
  // them, as JSON, by the scale's id) and what they noticed (pours, refills, leaks...) get tables of their own. Older
  // versions don't know the column or the tables and leave them alone: they list a platform as a device of a kind they
  // don't know, and record nothing for it.
  `
  ALTER TABLE readings ADD COLUMN weight REAL;
  ALTER TABLE rollups ADD COLUMN weight REAL NOT NULL DEFAULT 0;
  ALTER TABLE rollups ADD COLUMN weight_n INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE scale_boards (id TEXT PRIMARY KEY, json TEXT NOT NULL, created_at INTEGER NOT NULL);
  CREATE TABLE scale_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, pill_id TEXT NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL, json TEXT NOT NULL
  );
  CREATE INDEX scale_events_pill ON scale_events (pill_id, at);
  `,
  // v16: an event's own id from the scale (event_id, on firmware with the "event-id" feature), the same in what it sends
  // and in its log, so the hub can tell which events in that log it missed while it was away. NULL for an event that came
  // without one. Older versions don't know the column (or the table) and leave it alone.
  `
  ALTER TABLE scale_events ADD COLUMN event_id TEXT;
  CREATE INDEX scale_events_event_id ON scale_events (pill_id, event_id);
  `,
];

/**
 * A meta key a migration sets when versions of RaptHooker that don't know it can't use the database safely any more:
 * the lowest schema version (MIGRATIONS.length) that can. Older versions then refuse to open it rather than damage it.
 * No migration may set it: every release has to keep working on a database any other has used, so people can go back
 * from a beta or a bad update (test/compatibility.test.ts checks). It's still read, in case a build ever did.
 */
export const MIN_SCHEMA_KEY = 'minSchema';

/**
 * A meta key with a hash of each migration a database has had (by index), recorded by the version that ran it, so a
 * version whose migration of that number is different (a development build's, before it was released) is noticed
 * rather than taken as done. Null where a version from before this was recorded ran it.
 */
export const MIGRATION_HASHES_KEY = 'migrationHashes';

/** Line endings don't count (a Windows checkout has CRLF): whatever builds it, a migration hashes the same. Never change this. */
export const migrationHash = (sql: string): string => createHash('sha256').update(sql.replace(/\r\n?/g, '\n')).digest('hex').slice(0, 16);

/** Bits in readings.flags. (2 was a development build's; don't use it.) */
export const FLAG_IMPLAUSIBLE = 1;

export const ROLLUP_MS = 15 * 60_000;
const DELIVERIES_KEPT = 200;
/** Alert events that went off and wait to be acknowledged (one that cleared needs nothing). */
const UNACKED = "kind = 'fired' AND acked_at IS NULL";

type Row = Record<string, SQLInputValue>;

export interface JsonRow {
  id: string;
  json: string;
  created_at: number;
}

export interface BrewRow {
  id: string;
  pill_id: string;
  started_at: number;
  ended_at: number | null;
  json: string;
  created_at: number;
  /** The final gravity typed in, or null to take it from the pill (v13). */
  fg: number | null;
}

/** A beer kegged up under a Laser Level (see KegService). */
export interface KegRow {
  id: string;
  pill_id: string;
  json: string;
  kegged_at: number;
  ended_at: number | null;
  created_at: number;
}

export interface BrewEventRow {
  id: string;
  brew_id: string;
  at: number;
  /** When it ends (it can be planned, in the future), for an event that lasts a while; null for a moment. */
  end_at: number | null;
  kind: string;
  text: string;
  /** 1: left off the charts. */
  hidden: number;
  /** 1: notify when it starts and ends. */
  remind: number;
  /** The start (`at`) a reminder went out for, or null: one is due again if the event is moved. */
  reminded_at: number | null;
  /** The end (`end_at`) a reminder went out for, or null. */
  reminded_end: number | null;
  /** The alert (a rule or a brew's own) that noted it on the timeline; null for one people added. */
  alert_id: string | null;
}

/** An alert for one brew (see AlertService). */
export interface BrewAlertRow {
  id: string;
  brew_id: string;
  json: string;
  created_at: number;
}

/** A planned event that a reminder is due for, with its brew. */
export interface DueReminderRow extends BrewEventRow {
  pill_id: string;
  brew_json: string;
  started_at: number;
}

export interface WebhookStateRow {
  webhook_id: string;
  pill_id: string;
  last_sent_at: number | null;
  last_reading_ts: number | null;
  last_ok: number | null;
  failures: number;
  retry_at: number | null;
  /** SG and °C of the last reading sent successfully. */
  last_gravity: number | null;
  last_temp: number | null;
  /** Catch-up never replays readings up to this time (skipped, or while switched off or paused). */
  cursor_ts: number | null;
}

/** A 15-minute average standing in for raw readings that have been pruned (see Store.prunedRollups). */
export interface PrunedRollup {
  bucket: number;
  /** Plausible readings in the bucket. */
  n: number;
  sg: number;
  temp: number | null;
  x: number | null;
  y: number | null;
  z: number | null;
  /** The average tilt a device sent as an angle (iSpindels). */
  tilt: number | null;
}

export interface Aggregate {
  n: number;
  firstTs: number | null;
  lastTs: number | null;
  tempMin: number | null;
  tempMax: number | null;
  tempSum: number;
}

/** Angle from vertical, degrees, from the accelerometer (the pill's long axis is z). */
export function tiltOf(x: number | null, y: number | null, z: number | null): number | null {
  if (x === null || y === null || z === null) return null;
  const g = Math.sqrt(x * x + y * y + z * z);
  if (!(g > 0)) return null;
  return (Math.acos(Math.min(1, Math.abs(z) / g)) * 180) / Math.PI;
}

/** A reading's tilt: from its accelerometer values, or as the device sent it (iSpindels). */
export const readingTilt = (r: { x: number | null; y: number | null; z: number | null; tilt?: number | null }): number | null =>
  tiltOf(r.x, r.y, r.z) ?? r.tilt ?? null;

const userVersion = (db: DatabaseSync): number => (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;

/** Where the migration goes that scaleBuildOrder() databases haven't had. */
const PRESSURE = 13;

/**
 * Development builds with scales, from before the 0.13.1 betas, ran the scales' migrations (15 and 16) as 14 and 15,
 * without the betas' 14. Such a database has its readings' weight but not their pressure.
 */
function scaleBuildOrder(db: DatabaseSync): boolean {
  const schema = userVersion(db);
  if (schema !== PRESSURE + 1 && schema !== PRESSURE + 2) return false;
  const columns = (db.prepare('PRAGMA table_info(readings)').all() as { name: string }[]).map((c) => c.name);
  return columns.includes('weight') && !columns.includes('pressure');
}

/** The migrations a database has had (those this version knows), in the order it had them. */
export function migrationsHad(db: DatabaseSync): string[] {
  const schema = userVersion(db);
  return scaleBuildOrder(db) ? MIGRATIONS.slice(0, schema + 1).filter((_, i) => i !== PRESSURE) : MIGRATIONS.slice(0, schema);
}

/** This version can't safely use the database (see `reason`): opening it fails rather than damage it. */
export class IncompatibleDatabaseError extends Error {
  constructor(
    message: string,
    /** 'newer': a newer version said older ones can't use it. 'diverged': it had a migration this version has, but different. */
    readonly reason: 'newer' | 'diverged' = 'newer',
  ) {
    super(message);
  }
}

/**
 * Throws IncompatibleDatabaseError if this version can't safely use a database (one with a schema version, so a meta
 * table): a newer version said older ones can't, or a migration it has had differs from this version's of that number.
 * A database a newer version has simply added to is fine: every release keeps working on what the others leave.
 */
export function checkCompatible(db: DatabaseSync): void {
  const schema = userVersion(db);
  if (schema < 1) return;
  const meta = (key: string) => (db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined)?.value;
  if (schema > MIGRATIONS.length && Number(meta(MIN_SCHEMA_KEY) ?? 0) > MIGRATIONS.length) {
    throw new IncompatibleDatabaseError(
      `The database was upgraded by a newer version of BrewHooker (schema ${schema}) that this one (schema ${MIGRATIONS.length}) ` +
        "can't use safely. Update BrewHooker again, or restore the copy saved before that update.",
    );
  }
  let recorded: unknown;
  try {
    recorded = JSON.parse(meta(MIGRATION_HASHES_KEY) ?? '[]');
  } catch {
    recorded = [];
  }
  if (!Array.isArray(recorded)) return;
  for (const [i, sql] of migrationsHad(db).entries()) {
    const hash: unknown = recorded[i];
    if (typeof hash === 'string' && hash !== migrationHash(sql)) {
      throw new IncompatibleDatabaseError(
        `The database was upgraded by a build of BrewHooker whose database change ${i + 1} isn't the same as this version's ` +
          "(a development build, most likely), so this version can't use it safely. Go back to that build, or restore the copy saved before it upgraded the database.",
        'diverged',
      );
    }
  }
}

export interface StoreOptions {
  /**
   * Called just before an existing database is upgraded, to keep a copy of it as it was: `copyTo` writes one. If it
   * throws, the database is left as it is and opening it fails. It returns the copy's path, which is deleted again if
   * the upgrade then fails (the database is as it was). Without it (tests, or a backup being restored, which is a copy
   * already) no copy is made.
   */
  beforeUpgrade?: (copyTo: (file: string) => void, from: number, to: number) => string | void;
}

/**
 * A meta key set when an update has upgraded the database: a rebuilt table leaves unused space in the file (and in
 * every backup), so the hub checks whether to compact it soon after (see SystemService.housekeeping).
 */
export const COMPACT_AFTER_UPGRADE_KEY = 'compactAfterUpgrade';

const sqlString = (s: string) => `'${s.replace(/'/g, "''")}'`;

export class Store {
  readonly db: DatabaseSync;
  private readonly insertReadingStmt: StatementSync;
  private readonly upsertRollupStmt: StatementSync;
  private depth = 0;
  /** Whether the database was created just now, rather than opened. */
  created = false;

  constructor(
    readonly path: string,
    private readonly opts: StoreOptions = {},
  ) {
    this.db = new DatabaseSync(path);
    // Whatever fails while opening, the file is let go of (so a restore that can't use it can move it aside).
    try {
      this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = OFF;');
      this.migrate();
      this.insertReadingStmt = this.db.prepare(
        'INSERT OR IGNORE INTO readings (pill_id, ts, sg, temp, velocity, battery, rssi, x, y, z, tilt, voltage, distance, pressure, weight, flags) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      );
      // Each measurement is a sum, with a count of the readings that didn't have it (see migration v4), or of those that
      // did for tilt and voltage (v6), distance (v7), pressure (v14) and weight (v15). sg/sg_n only count plausible
      // readings; sg_all covers every reading with a gravity, for buckets where none were plausible.
      this.upsertRollupStmt = this.db.prepare(`
      INSERT INTO rollups (pill_id, bucket, n, sg, sg_n, sg_all, sg_missing, temp, temp_missing, velocity, velocity_n, battery,
        battery_missing, rssi, rssi_n, x, y, z, xyz_missing, tilt, tilt_n, voltage, voltage_n, distance, distance_n, pressure, pressure_n,
        weight, weight_n)
      VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (pill_id, bucket) DO UPDATE SET
        n = n + 1, sg = sg + excluded.sg, sg_n = sg_n + excluded.sg_n, sg_all = sg_all + excluded.sg_all,
        sg_missing = sg_missing + excluded.sg_missing, temp = temp + excluded.temp, temp_missing = temp_missing + excluded.temp_missing,
        velocity = velocity + excluded.velocity, velocity_n = velocity_n + excluded.velocity_n,
        battery = battery + excluded.battery, battery_missing = battery_missing + excluded.battery_missing,
        rssi = rssi + excluded.rssi, rssi_n = rssi_n + excluded.rssi_n,
        x = x + excluded.x, y = y + excluded.y, z = z + excluded.z, xyz_missing = xyz_missing + excluded.xyz_missing,
        tilt = tilt + excluded.tilt, tilt_n = tilt_n + excluded.tilt_n, voltage = voltage + excluded.voltage,
        voltage_n = voltage_n + excluded.voltage_n, distance = distance + excluded.distance, distance_n = distance_n + excluded.distance_n,
        pressure = pressure + excluded.pressure, pressure_n = pressure_n + excluded.pressure_n,
        weight = weight + excluded.weight, weight_n = weight_n + excluded.weight_n`);
    } catch (err) {
      this.db.close();
      throw err;
    }
  }

  get schemaVersion(): number {
    return userVersion(this.db);
  }

  private migrate(): void {
    const from = this.schemaVersion;
    // A database a newer version has upgraded (and been put back from) is used as it is: its changes keep older
    // versions working. Not if that version said they can't, or a migration this version has went differently.
    checkCompatible(this.db);
    if (from >= MIGRATIONS.length) return;
    let copy: string | void = undefined;
    if (from > 0 && this.opts.beforeUpgrade) {
      copy = this.opts.beforeUpgrade((file) => this.copyTo(file), from, MIGRATIONS.length);
    }
    // All in one transaction: if any of it fails, the database is exactly as it was.
    try {
      this.transaction(() => {
        const next = scaleBuildOrder(this.db) ? this.addPressure(from) : from;
        for (let v = next; v < MIGRATIONS.length; v++) {
          this.db.exec(MIGRATIONS[v]!);
          this.db.exec(`PRAGMA user_version = ${v + 1}`);
        }
        this.recordMigrations(next);
        if (from > 0) this.setMeta(COMPACT_AFTER_UPGRADE_KEY, String(MIGRATIONS.length));
      });
    } catch (err) {
      if (copy) rmSync(copy, { force: true });
      throw err;
    }
    this.created = from === 0;
    // The write-ahead log grew with the upgrade: give the space back.
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  }

  /** The hash noted of each migration run so far (null where there's none). */
  private notedMigrations(): (string | null)[] {
    let hashes: unknown;
    try {
      hashes = JSON.parse(this.getMeta(MIGRATION_HASHES_KEY) ?? '[]');
    } catch {
      hashes = [];
    }
    return Array.isArray(hashes) ? hashes.map((h) => (typeof h === 'string' ? h : null)) : [];
  }

  /** Gives a scaleBuildOrder() database the migration it's missing, in its place. Returns how many it has had now. */
  private addPressure(schema: number): number {
    this.db.exec(MIGRATIONS[PRESSURE]!);
    this.db.exec(`PRAGMA user_version = ${schema + 1}`);
    const had = this.notedMigrations();
    const noted = Array.from({ length: schema }, (_, i) => had[i] ?? null);
    noted.splice(PRESSURE, 0, migrationHash(MIGRATIONS[PRESSURE]!));
    this.setMeta(MIGRATION_HASHES_KEY, JSON.stringify(noted));
    return schema + 1;
  }

  /** Notes the hash of each migration just run (from `from` on), keeping what was noted of the earlier ones. */
  private recordMigrations(from: number): void {
    const next = this.notedMigrations();
    for (let i = 0; i < MIGRATIONS.length; i++) next[i] = i >= from ? migrationHash(MIGRATIONS[i]!) : (next[i] ?? null);
    this.setMeta(MIGRATION_HASHES_KEY, JSON.stringify(next));
  }

  /** A consistent, self-contained copy of the database in `file` (which mustn't exist yet). */
  private copyTo(file: string): void {
    this.db.exec(`VACUUM INTO ${sqlString(file)}`);
    const copy = new DatabaseSync(file);
    try {
      copy.exec('PRAGMA journal_mode = DELETE');
    } finally {
      copy.close();
    }
  }

  /** Runs fn in a transaction; nested calls join the outer one. */
  transaction<T>(fn: () => T): T {
    if (this.depth > 0) {
      this.depth++;
      try {
        return fn();
      } finally {
        this.depth--;
      }
    }
    this.db.exec('BEGIN IMMEDIATE');
    this.depth = 1;
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    } finally {
      this.depth = 0;
    }
  }

  close(): void {
    if (this.db.isOpen) this.db.close();
  }

  async backupTo(file: string): Promise<void> {
    await sqliteBackup(this.db, file);
  }

  // Meta

  getMeta(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  deleteMeta(key: string): void {
    this.db.prepare('DELETE FROM meta WHERE key = ?').run(key);
  }

  // Pills

  listPillRows(): (JsonRow & { address: string })[] {
    return this.db.prepare('SELECT id, address, json, created_at FROM pills ORDER BY created_at').all() as unknown as (JsonRow & {
      address: string;
    })[];
  }

  savePill(id: string, address: string, json: unknown, createdAt: number): void {
    this.db
      .prepare('INSERT INTO pills (id, address, json, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET json = excluded.json')
      .run(id, address, JSON.stringify(json), createdAt);
  }

  /** Removes a pill with all its readings, brews and webhook/alert state. Its alerts need no more looking at. */
  deletePill(id: string): void {
    this.transaction(() => {
      this.db.prepare('DELETE FROM brew_events WHERE brew_id IN (SELECT id FROM brews WHERE pill_id = ?)').run(id);
      this.db.prepare('DELETE FROM brew_alerts WHERE brew_id IN (SELECT id FROM brews WHERE pill_id = ?)').run(id);
      for (const table of ['readings', 'rollups', 'brews', 'kegs', 'webhook_state', 'alert_state', 'scale_events']) {
        this.db.prepare(`DELETE FROM ${table} WHERE pill_id = ?`).run(id);
      }
      this.db.prepare('DELETE FROM pills WHERE id = ?').run(id);
      this.db.prepare(`UPDATE alert_events SET acked_at = ? WHERE pill_id = ? AND ${UNACKED}`).run(Date.now(), id);
    });
  }

  // Readings

  addReading(pillId: string, r: RawReading): boolean {
    return this.transaction(() => {
      const res = this.insertReadingStmt.run(
        pillId,
        r.ts,
        r.sg,
        r.temp,
        r.velocity,
        r.battery,
        r.rssi,
        r.x,
        r.y,
        r.z,
        r.tilt ?? null,
        r.voltage ?? null,
        r.distance ?? null,
        r.pressure ?? null,
        r.weight ?? null,
        r.flags,
      );
      if (res.changes === 0) return false;
      const bucket = r.ts - (r.ts % ROLLUP_MS);
      const plausible = (r.flags & FLAG_IMPLAUSIBLE) === 0;
      const sum = (v: number | null | undefined): [number, number] => (v === null || v === undefined ? [0, 0] : [v, 1]);
      const missing = (v: number | null): [number, number] => (v === null ? [0, 1] : [v, 0]);
      const xyz = r.x !== null && r.y !== null && r.z !== null;
      this.upsertRollupStmt.run(
        pillId,
        bucket,
        ...sum(plausible ? r.sg : null),
        ...missing(r.sg),
        ...missing(r.temp),
        ...sum(r.velocity),
        ...missing(r.battery),
        ...sum(r.rssi),
        xyz ? r.x : 0,
        xyz ? r.y : 0,
        xyz ? r.z : 0,
        xyz ? 0 : 1,
        ...sum(r.tilt),
        ...sum(r.voltage),
        ...sum(r.distance),
        ...sum(r.pressure),
        ...sum(r.weight),
      );
      return true;
    });
  }

  /** Changes a reading's flags (keeping its rollup in step). */
  setReadingFlags(pillId: string, ts: number, flags: number): void {
    this.transaction(() => {
      const row = this.db.prepare('SELECT sg, flags FROM readings WHERE pill_id = ? AND ts = ?').get(pillId, ts) as
        { sg: number | null; flags: number } | undefined;
      if (!row || row.flags === flags) return;
      this.db.prepare('UPDATE readings SET flags = ? WHERE pill_id = ? AND ts = ?').run(flags, pillId, ts);
      const was = (row.flags & FLAG_IMPLAUSIBLE) === 0;
      const now = (flags & FLAG_IMPLAUSIBLE) === 0;
      if (was === now || row.sg === null) return;
      const sign = now ? 1 : -1;
      this.db
        .prepare('UPDATE rollups SET sg = sg + ?, sg_n = sg_n + ? WHERE pill_id = ? AND bucket = ?')
        .run(sign * row.sg, sign, pillId, ts - (ts % ROLLUP_MS));
    });
  }

  latestReadings(pillId: string, limit: number): RawReading[] {
    return this.db
      .prepare(`SELECT ${READING_COLUMNS} FROM readings WHERE pill_id = ? ORDER BY ts DESC LIMIT ?`)
      .all(pillId, limit) as unknown as RawReading[];
  }

  readingsFrom(pillId: string, from: number, limit: number): RawReading[] {
    return this.db
      .prepare(`SELECT ${READING_COLUMNS} FROM readings WHERE pill_id = ? AND ts >= ? ORDER BY ts LIMIT ?`)
      .all(pillId, from, limit) as unknown as RawReading[];
  }

  lastReadingBefore(pillId: string, ts: number): RawReading | null {
    return (
      (this.db
        .prepare(`SELECT ${READING_COLUMNS} FROM readings WHERE pill_id = ? AND ts <= ? ORDER BY ts DESC LIMIT 1`)
        .get(pillId, ts) as unknown as RawReading | undefined) ?? null
    );
  }

  lastPlausibleBefore(pillId: string, ts: number): RawReading | null {
    return (
      (this.db
        .prepare(
          `SELECT ${READING_COLUMNS} FROM readings WHERE pill_id = ? AND ts <= ? AND flags & 1 = 0 AND sg IS NOT NULL ORDER BY ts DESC LIMIT 1`,
        )
        .get(pillId, ts) as unknown as RawReading | undefined) ?? null
    );
  }

  firstReadingTs(pillId: string): number | null {
    return (this.db.prepare('SELECT MIN(ts) AS ts FROM readings WHERE pill_id = ?').get(pillId) as { ts: number | null }).ts;
  }

  *iterateReadings(pillId: string, from: number, to: number): Generator<RawReading> {
    const stmt = this.db.prepare(`SELECT ${READING_COLUMNS} FROM readings WHERE pill_id = ? AND ts BETWEEN ? AND ? ORDER BY ts`);
    for (const row of stmt.iterate(pillId, from, to)) yield row as unknown as RawReading;
  }

  aggregate(pillId: string, from: number, to: number): Aggregate {
    const row = this.db
      .prepare(
        'SELECT COUNT(temp) AS n, MIN(ts) AS firstTs, MAX(ts) AS lastTs, MIN(temp) AS tempMin, MAX(temp) AS tempMax, TOTAL(temp) AS tempSum FROM readings WHERE pill_id = ? AND ts BETWEEN ? AND ? AND flags & 1 = 0',
      )
      .get(pillId, from, to) as unknown as Aggregate;
    return row;
  }

  countReadings(pillId?: string, since = 0): number {
    if (pillId === undefined) return (this.db.prepare('SELECT COUNT(*) AS n FROM readings').get() as { n: number }).n;
    return (this.db.prepare('SELECT COUNT(*) AS n FROM readings WHERE pill_id = ? AND ts >= ?').get(pillId, since) as { n: number }).n;
  }

  /** Lowest and highest raw gravity of the plausible readings in a window. */
  sgRange(pillId: string, from: number, to: number): { n: number; min: number | null; max: number | null; firstTs: number | null } {
    return this.db
      .prepare(
        'SELECT COUNT(sg) AS n, MIN(sg) AS min, MAX(sg) AS max, MIN(CASE WHEN sg IS NOT NULL THEN ts END) AS firstTs FROM readings WHERE pill_id = ? AND ts BETWEEN ? AND ? AND flags & 1 = 0',
      )
      .get(pillId, from, to) as unknown as { n: number; min: number | null; max: number | null; firstTs: number | null };
  }

  pruneRaw(before: number): number {
    return Number(this.db.prepare('DELETE FROM readings WHERE ts < ?').run(before).changes);
  }

  /**
   * The 15-minute averages for [from, to), oldest first, where the raw readings are gone: only buckets that end before
   * the pill's oldest remaining raw reading (so nothing is counted twice). `sg` averages the plausible readings only,
   * `n` counts them.
   */
  prunedRollups(pillId: string, from: number, to: number): PrunedRollup[] {
    const firstRaw = this.firstReadingTs(pillId);
    const until = Math.min(to, firstRaw ?? to);
    if (until <= from) return [];
    return this.db
      .prepare(
        `SELECT bucket, sg_n AS n, sg / sg_n AS sg, CASE WHEN n > temp_missing THEN temp / (n - temp_missing) END AS temp,
                CASE WHEN n > xyz_missing THEN x / (n - xyz_missing) END AS x, CASE WHEN n > xyz_missing THEN y / (n - xyz_missing) END AS y,
                CASE WHEN n > xyz_missing THEN z / (n - xyz_missing) END AS z, CASE WHEN tilt_n > 0 THEN tilt / tilt_n END AS tilt
         FROM rollups WHERE pill_id = ? AND bucket >= ? AND bucket + ${ROLLUP_MS} <= ? AND sg_n > 0 ORDER BY bucket`,
      )
      .all(pillId, from, until) as unknown as PrunedRollup[];
  }

  /**
   * Chart history: raw readings when they fit in `maxPoints`, otherwise averages over buckets (from the 15-minute
   * rollups for long ranges). Gaps longer than `gapMs` (e.g. the hub was off) become a row of nulls so charts break
   * the line there. The pill's model decides where the gravity and velocity come from. Whatever a device doesn't
   * measure (a thermometer's gravity, battery and tilt) is null.
   *
   * Readings in `exclude` (ranges left out of the charts) count towards nothing: not averages, smoothing or velocity.
   * Rows made only of them are null, timed inside the range; with rollups, a whole bucket that touches a range is.
   */
  history(
    pillId: string,
    from: number,
    to: number,
    opts: {
      maxPoints: number;
      gapMs: number;
      offsets: Offsets;
      model?: PillModel;
      rawFrom?: number;
      exclude?: readonly { from: number; to: number }[];
    },
  ): History {
    const model = opts.model ?? DEFAULT_PILL_MODEL;
    const span = Math.max(1, to - from);
    let bucket = Math.ceil(span / Math.max(10, opts.maxPoints));
    // Raw readings older than the retention cutoff are gone; their 15-minute averages remain.
    if (opts.rawFrom !== undefined && from < opts.rawFrom) bucket = Math.max(bucket, ROLLUP_MS);
    // RaptHooker's velocity and smoothing look back in time, so fetch that much before the range too.
    const velocityMs = model.velocitySource === 'computed' ? model.velocityHours * 3_600_000 : 0;
    const lookback = Math.max(velocityMs, SMOOTHING_MS[model.smoothing]);
    const qFrom = from - lookback;
    const excluded = (opts.exclude ?? [])
      .filter((w) => Number.isFinite(w.from) && Number.isFinite(w.to) && w.to >= qFrom && w.from <= to)
      .map((w) => ({ from: Math.floor(w.from), to: Math.ceil(w.to) }));
    const excludedAt = (t: number) => excluded.find((w) => t >= w.from && t <= w.to);
    // Whole numbers checked above, so they can go in the SQL as they are.
    const keep = excluded.length ? `NOT (${excluded.map((w) => `ts BETWEEN ${w.from} AND ${w.to}`).join(' OR ')})` : null;
    const avg = (col: string) => (keep ? `AVG(CASE WHEN ${keep} THEN ${col} END)` : `AVG(${col})`);
    type P = {
      ts: number;
      sg: number | null;
      temp: number | null;
      velocity: number | null;
      battery: number | null;
      rssi: number | null;
      x: number | null;
      y: number | null;
      z: number | null;
      tilt: number | null;
      distance: number | null;
      pressure: number | null;
      weight: number | null;
      flags: number;
    };
    const empty = (r: P, ts = r.ts): P => ({
      ...r,
      ts,
      sg: null,
      temp: null,
      velocity: null,
      battery: null,
      rssi: null,
      x: null,
      y: null,
      z: null,
      tilt: null,
      distance: null,
      pressure: null,
      weight: null,
    });
    let rows: P[];

    if (bucket <= 60_000) {
      bucket = 0;
      rows = this.db
        .prepare(`SELECT ${READING_COLUMNS} FROM readings WHERE pill_id = ? AND ts BETWEEN ? AND ? ORDER BY ts LIMIT ?`)
        .all(pillId, qFrom, to, opts.maxPoints * 4 + Math.ceil(lookback / 60_000)) as unknown as P[];
      if (excluded.length) rows = rows.map((r) => (excludedAt(r.ts) ? empty(r) : r));
    } else if (bucket < ROLLUP_MS) {
      rows = this.db
        .prepare(
          `SELECT CAST(${keep ? `COALESCE(${avg('ts')}, AVG(ts))` : 'AVG(ts)'} AS INTEGER) AS ts,
                  COALESCE(AVG(CASE WHEN flags & 1 = 0${keep ? ` AND ${keep}` : ''} THEN sg END), ${avg('sg')}) AS sg, ${avg('temp')} AS temp,
                  ${avg('velocity')} AS velocity, ${avg('battery')} AS battery, ${avg('rssi')} AS rssi, ${avg('x')} AS x, ${avg('y')} AS y,
                  ${avg('z')} AS z, ${avg('tilt')} AS tilt, ${avg('distance')} AS distance, ${avg('pressure')} AS pressure,
                  ${avg('weight')} AS weight, ${keep ? `MIN(CASE WHEN ${keep} THEN flags & 1 END)` : 'MIN(flags & 1)'} AS flags
           FROM readings WHERE pill_id = ? AND ts BETWEEN ? AND ? GROUP BY ts / ${Math.floor(bucket)} ORDER BY 1`,
        )
        .all(pillId, qFrom, to) as unknown as P[];
    } else {
      bucket = Math.ceil(bucket / ROLLUP_MS) * ROLLUP_MS;
      rows = this.db
        .prepare(
          `SELECT CAST(TOTAL(n * bucket) / TOTAL(n) AS INTEGER) + ${ROLLUP_MS / 2} AS ts,
                  CASE WHEN TOTAL(sg_n) > 0 THEN TOTAL(sg) / TOTAL(sg_n)
                       WHEN TOTAL(n) > TOTAL(sg_missing) THEN TOTAL(sg_all) / (TOTAL(n) - TOTAL(sg_missing)) END AS sg,
                  CASE WHEN TOTAL(n) > TOTAL(temp_missing) THEN TOTAL(temp) / (TOTAL(n) - TOTAL(temp_missing)) END AS temp,
                  CASE WHEN TOTAL(velocity_n) > 0 THEN TOTAL(velocity) / TOTAL(velocity_n) END AS velocity,
                  CASE WHEN TOTAL(n) > TOTAL(battery_missing) THEN TOTAL(battery) / (TOTAL(n) - TOTAL(battery_missing)) END AS battery,
                  CASE WHEN TOTAL(rssi_n) > 0 THEN TOTAL(rssi) / TOTAL(rssi_n) END AS rssi,
                  CASE WHEN TOTAL(n) > TOTAL(xyz_missing) THEN TOTAL(x) / (TOTAL(n) - TOTAL(xyz_missing)) END AS x,
                  CASE WHEN TOTAL(n) > TOTAL(xyz_missing) THEN TOTAL(y) / (TOTAL(n) - TOTAL(xyz_missing)) END AS y,
                  CASE WHEN TOTAL(n) > TOTAL(xyz_missing) THEN TOTAL(z) / (TOTAL(n) - TOTAL(xyz_missing)) END AS z,
                  CASE WHEN TOTAL(tilt_n) > 0 THEN TOTAL(tilt) / TOTAL(tilt_n) END AS tilt,
                  CASE WHEN TOTAL(distance_n) > 0 THEN TOTAL(distance) / TOTAL(distance_n) END AS distance,
                  CASE WHEN TOTAL(pressure_n) > 0 THEN TOTAL(pressure) / TOTAL(pressure_n) END AS pressure,
                  CASE WHEN TOTAL(weight_n) > 0 THEN TOTAL(weight) / TOTAL(weight_n) END AS weight,
                  CASE WHEN TOTAL(sg_n) > 0 OR TOTAL(n) = TOTAL(sg_missing) THEN 0 ELSE 1 END AS flags
           FROM rollups WHERE pill_id = ? AND bucket BETWEEN ? AND ? GROUP BY bucket / ${Math.floor(bucket)} ORDER BY 1`,
        )
        .all(pillId, qFrom - (qFrom % ROLLUP_MS), to) as unknown as P[];
      // A group's rollups start in [k·bucket, (k+1)·bucket); its time is their weighted start plus half a rollup.
      if (excluded.length) {
        rows = rows.map((r) => {
          const start = Math.floor((r.ts - ROLLUP_MS / 2) / bucket) * bucket;
          const w = excluded.find((x) => x.from < start + bucket && x.to >= start);
          return w ? empty(r, Math.min(Math.max(r.ts, w.from), w.to)) : r;
        });
      }
    }

    // Model the whole fetched span, then keep the requested range.
    const ts = rows.map((r) => r.ts);
    const implausible = rows.map((r) => (r.flags & FLAG_IMPLAUSIBLE) !== 0);
    const tilt = rows.map((r) => readingTilt(r));
    const pillGravity = rows.map((r) => (r.sg === null ? null : r.sg + opts.offsets.gravity));
    let gravity = rows.map((r, i) => {
      const fromTilt = tiltGravity(model, tilt[i]!);
      return fromTilt === null ? pillGravity[i]! : fromTilt + opts.offsets.gravity;
    });
    let velocity = rows.map((r) => r.velocity);
    if (velocityMs > 0) {
      const usable = gravity.map((g, i) => (implausible[i] ? null : g));
      velocity = rollingSlope(ts, usable, velocityMs);
    }
    if (model.smoothing !== 'off' && bucket < SMOOTHING_MS[model.smoothing]) {
      const smoothed = smooth(
        ts,
        gravity.map((g, i) => (implausible[i] ? null : g)),
        SMOOTHING_MS[model.smoothing],
      );
      gravity = gravity.map((g, i) => (implausible[i] ? g : (smoothed[i] ?? g)));
    }
    const differs = model.gravitySource === 'tilt' || model.smoothing !== 'off';
    // Only a device that measures it (a Laser Level) gets the distance, the pressure only a Pressure Controller, and
    // the weight only a scale's platform.
    const hasDistance = rows.some((r) => r.distance !== null && r.distance !== undefined);
    const hasPressure = rows.some((r) => r.pressure !== null && r.pressure !== undefined);
    const hasWeight = rows.some((r) => r.weight !== null && r.weight !== undefined);

    const out: History = {
      pillId,
      from,
      to,
      bucketMs: bucket,
      ts: [],
      gravity: [],
      temperature: [],
      velocity: [],
      battery: [],
      rssi: [],
      tilt: [],
      implausible: [],
      ...(hasDistance ? { distance: [] } : {}),
      ...(hasPressure ? { pressure: [] } : {}),
      ...(hasWeight ? { weight: [] } : {}),
      ...(differs ? { pillGravity: [] } : {}),
      ...(velocityMs > 0 ? { pillVelocity: [] } : {}),
    };
    const gap = Math.max(opts.gapMs, bucket * 2.5);
    let prev: number | null = null;
    const pushNull = (t: number) => {
      out.ts.push(t);
      out.gravity.push(null);
      out.temperature.push(null);
      out.velocity.push(null);
      out.battery.push(null);
      out.rssi.push(null);
      out.tilt.push(null);
      out.implausible.push(null);
      out.distance?.push(null);
      out.pressure?.push(null);
      out.weight?.push(null);
      out.pillGravity?.push(null);
      out.pillVelocity?.push(null);
    };
    rows.forEach((r, i) => {
      if (r.ts < from - (bucket > 0 ? bucket : 0)) return;
      if (prev !== null && r.ts - prev > gap) pushNull(Math.round((prev + r.ts) / 2));
      prev = r.ts;
      out.ts.push(r.ts);
      out.temperature.push(r.temp === null ? null : r.temp + opts.offsets.temperature);
      out.rssi.push(r.rssi === null ? null : Math.round(r.rssi));
      out.gravity.push(gravity[i]!);
      out.velocity.push(velocity[i] ?? null);
      out.battery.push(r.battery);
      out.tilt.push(tilt[i]!);
      out.implausible.push(implausible[i]!);
      out.distance?.push(r.distance === null ? null : Math.round(r.distance * 10) / 10);
      out.pressure?.push(r.pressure === null || r.pressure === undefined ? null : Math.round(r.pressure * 1000) / 1000);
      out.weight?.push(r.weight === null || r.weight === undefined ? null : Math.round(r.weight * 10) / 10);
      out.pillGravity?.push(pillGravity[i]!);
      out.pillVelocity?.push(r.velocity);
    });
    return out;
  }

  // Brews

  listBrewRows(pillId?: string): BrewRow[] {
    return (pillId
      ? this.db.prepare('SELECT * FROM brews WHERE pill_id = ? ORDER BY started_at DESC').all(pillId)
      : this.db.prepare('SELECT * FROM brews ORDER BY started_at DESC').all()) as unknown as BrewRow[];
  }

  getBrewRow(id: string): BrewRow | null {
    return (this.db.prepare('SELECT * FROM brews WHERE id = ?').get(id) as unknown as BrewRow | undefined) ?? null;
  }

  activeBrewRows(): BrewRow[] {
    return this.db.prepare('SELECT * FROM brews WHERE ended_at IS NULL').all() as unknown as BrewRow[];
  }

  saveBrew(row: BrewRow): void {
    this.db
      .prepare(
        `INSERT INTO brews (id, pill_id, started_at, ended_at, json, created_at, fg) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET started_at = excluded.started_at, ended_at = excluded.ended_at, json = excluded.json, fg = excluded.fg`,
      )
      .run(row.id, row.pill_id, row.started_at, row.ended_at, row.json, row.created_at, row.fg);
  }

  // Kegs

  listKegRows(pillId?: string): KegRow[] {
    return (pillId
      ? this.db.prepare('SELECT * FROM kegs WHERE pill_id = ? ORDER BY kegged_at DESC').all(pillId)
      : this.db.prepare('SELECT * FROM kegs ORDER BY kegged_at DESC').all()) as unknown as KegRow[];
  }

  getKegRow(id: string): KegRow | null {
    return (this.db.prepare('SELECT * FROM kegs WHERE id = ?').get(id) as unknown as KegRow | undefined) ?? null;
  }

  saveKeg(row: KegRow): void {
    this.db
      .prepare(
        `INSERT INTO kegs (id, pill_id, json, kegged_at, ended_at, created_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET json = excluded.json, kegged_at = excluded.kegged_at, ended_at = excluded.ended_at`,
      )
      .run(row.id, row.pill_id, row.json, row.kegged_at, row.ended_at, row.created_at);
  }

  deleteKeg(id: string): boolean {
    return this.db.prepare('DELETE FROM kegs WHERE id = ?').run(id).changes > 0;
  }

  /** The shortest distance (the fullest) a Laser Level measured from `from` until before `to`. */
  minDistance(pillId: string, from: number, to: number): number | null {
    return (
      (
        this.db.prepare('SELECT MIN(distance) AS d FROM readings WHERE pill_id = ? AND ts >= ? AND ts < ?').get(pillId, from, to) as {
          d: number | null;
        }
      ).d ?? null
    );
  }

  /** The heaviest (the fullest) a scale's platform weighed from `from` until before `to`. */
  maxWeight(pillId: string, from: number, to: number): number | null {
    return (
      (
        this.db.prepare('SELECT MAX(weight) AS w FROM readings WHERE pill_id = ? AND ts >= ? AND ts < ?').get(pillId, from, to) as {
          w: number | null;
        }
      ).w ?? null
    );
  }

  // Scales

  listScaleBoardRows(): JsonRow[] {
    return this.db.prepare('SELECT id, json, created_at FROM scale_boards ORDER BY created_at').all() as unknown as JsonRow[];
  }

  saveScaleBoard(id: string, json: unknown, createdAt: number): void {
    this.db
      .prepare('INSERT INTO scale_boards (id, json, created_at) VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET json = excluded.json')
      .run(id, JSON.stringify(json), createdAt);
  }

  deleteScaleBoard(id: string): boolean {
    return this.db.prepare('DELETE FROM scale_boards WHERE id = ?').run(id).changes > 0;
  }

  addScaleEvent(pillId: string, at: number, kind: string, data: unknown, eventId: string | null = null): number {
    return Number(
      this.db
        .prepare('INSERT INTO scale_events (pill_id, at, kind, json, event_id) VALUES (?, ?, ?, ?, ?)')
        .run(pillId, at, kind, JSON.stringify(data ?? {}), eventId).lastInsertRowid,
    );
  }

  /** A platform's events, newest first (before `before`, for paging), without what the scale only logs (LOG_KINDS). */
  listScaleEvents(
    pillId: string,
    limit: number,
    before?: number,
  ): { id: number; pill_id: string; at: number; kind: string; json: string }[] {
    return this.db
      .prepare(
        `SELECT id, pill_id, at, kind, json FROM scale_events
         WHERE pill_id = ? AND at < ? AND kind NOT IN (${LOG_KINDS.map((k) => `'${k}'`).join(', ')}) ORDER BY at DESC, id DESC LIMIT ?`,
      )
      .all(pillId, before ?? Number.MAX_SAFE_INTEGER, limit) as unknown as {
      id: number;
      pill_id: string;
      at: number;
      kind: string;
      json: string;
    }[];
  }

  /** Whether a platform has an event of this kind at this time already (a scale's report can come twice). */
  hasScaleEvent(pillId: string, at: number, kind: string): boolean {
    return this.db.prepare('SELECT 1 FROM scale_events WHERE pill_id = ? AND at = ? AND kind = ?').get(pillId, at, kind) !== undefined;
  }

  /** Whether a platform has the event the scale gave this id already. */
  hasScaleEventId(pillId: string, eventId: string): boolean {
    return this.db.prepare('SELECT 1 FROM scale_events WHERE pill_id = ? AND event_id = ?').get(pillId, eventId) !== undefined;
  }

  /** A platform's events in [from, to) ms (only of these `kinds`, if given), with the ids the scale gave them. */
  scaleEventsBetween(
    pillId: string,
    from: number,
    to: number,
    kinds: readonly string[] | null = null,
  ): { at: number; kind: string; json: string; event_id: string | null }[] {
    return this.db
      .prepare(
        'SELECT at, kind, json, event_id FROM scale_events WHERE pill_id = ? AND at >= ? AND at < ? AND (? IS NULL OR kind IN (SELECT value FROM json_each(?))) ORDER BY at',
      )
      .all(pillId, from, to, kinds && '', JSON.stringify(kinds ?? [])) as unknown as {
      at: number;
      kind: string;
      json: string;
      event_id: string | null;
    }[];
  }

  /** The newest reading's time for a device in [from, to), or null. */
  lastReadingTsBetween(pillId: string, from: number, to: number): number | null {
    return (
      (
        this.db.prepare('SELECT MAX(ts) AS ts FROM readings WHERE pill_id = ? AND ts >= ? AND ts < ?').get(pillId, from, to) as {
          ts: number | null;
        }
      ).ts ?? null
    );
  }

  /** Removes a brew with its events and its own alerts. */
  deleteBrew(id: string): boolean {
    return this.transaction(() => {
      this.db.prepare('DELETE FROM brew_events WHERE brew_id = ?').run(id);
      this.db.prepare('DELETE FROM alert_state WHERE rule_id IN (SELECT id FROM brew_alerts WHERE brew_id = ?)').run(id);
      this.db.prepare('DELETE FROM brew_alerts WHERE brew_id = ?').run(id);
      return Number(this.db.prepare('DELETE FROM brews WHERE id = ?').run(id).changes) > 0;
    });
  }

  listBrewEvents(brewId: string): BrewEventRow[] {
    return this.db
      .prepare(
        `SELECT id, brew_id, at, end_at, kind, text, hidden, remind, reminded_at, reminded_end, alert_id FROM brew_events
         WHERE brew_id = ? ORDER BY at, id`,
      )
      .all(brewId) as unknown as BrewEventRow[];
  }

  getBrewEvent(id: string): BrewEventRow | null {
    const row = this.db
      .prepare(
        'SELECT id, brew_id, at, end_at, kind, text, hidden, remind, reminded_at, reminded_end, alert_id FROM brew_events WHERE id = ?',
      )
      .get(id);
    return (row as unknown as BrewEventRow | undefined) ?? null;
  }

  saveBrewEvent(row: BrewEventRow): void {
    this.db
      .prepare(
        `INSERT INTO brew_events (id, brew_id, at, end_at, kind, text, hidden, remind, reminded_at, reminded_end, alert_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           at = excluded.at, end_at = excluded.end_at, kind = excluded.kind, text = excluded.text, hidden = excluded.hidden,
           remind = excluded.remind, reminded_at = excluded.reminded_at, reminded_end = excluded.reminded_end`,
      )
      .run(
        row.id,
        row.brew_id,
        row.at,
        row.end_at,
        row.kind,
        row.text,
        row.hidden,
        row.remind,
        row.reminded_at,
        row.reminded_end,
        row.alert_id,
      );
  }

  deleteBrewEvent(id: string): boolean {
    return Number(this.db.prepare('DELETE FROM brew_events WHERE id = ?').run(id).changes) > 0;
  }

  /**
   * Planned events of running brews whose start or end has come in the last `graceMs` without a reminder for that time
   * (one the hub was off for longer than that is let go).
   */
  dueReminders(now: number, graceMs: number): DueReminderRow[] {
    return this.db
      .prepare(
        `SELECT e.id, e.brew_id, e.at, e.end_at, e.kind, e.text, e.hidden, e.remind, e.reminded_at, e.reminded_end, e.alert_id,
                b.pill_id, b.json AS brew_json, b.started_at
         FROM brew_events e JOIN brews b ON b.id = e.brew_id
         WHERE b.ended_at IS NULL AND e.remind = 1 AND (
           (e.at <= ?1 AND e.at > ?1 - ?2 AND e.reminded_at IS NOT e.at) OR
           (e.end_at IS NOT NULL AND e.end_at <= ?1 AND e.end_at > ?1 - ?2 AND e.reminded_end IS NOT e.end_at))
         ORDER BY e.at, e.id`,
      )
      .all(now, graceMs) as unknown as DueReminderRow[];
  }

  /** Notes that a reminder went out for an event's start (`at`) or end, at that time. */
  markReminded(id: string, which: 'start' | 'end', time: number): void {
    this.db.prepare(`UPDATE brew_events SET ${which === 'start' ? 'reminded_at' : 'reminded_end'} = ? WHERE id = ?`).run(time, id);
  }

  // Brew alerts

  listBrewAlertRows(): BrewAlertRow[] {
    return this.db
      .prepare('SELECT id, brew_id, json, created_at FROM brew_alerts ORDER BY created_at, rowid')
      .all() as unknown as BrewAlertRow[];
  }

  saveBrewAlert(row: BrewAlertRow): void {
    this.db
      .prepare(
        'INSERT INTO brew_alerts (id, brew_id, json, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET json = excluded.json',
      )
      .run(row.id, row.brew_id, row.json, row.created_at);
  }

  deleteBrewAlert(id: string): boolean {
    return this.transaction(() => {
      this.db.prepare('DELETE FROM alert_state WHERE rule_id = ?').run(id);
      return Number(this.db.prepare('DELETE FROM brew_alerts WHERE id = ?').run(id).changes) > 0;
    });
  }

  // Brew profiles

  listProfileRows(): JsonRow[] {
    return this.db.prepare('SELECT id, json, created_at FROM brew_profiles ORDER BY created_at, id').all() as unknown as JsonRow[];
  }

  getProfileRow(id: string): JsonRow | null {
    return (
      (this.db.prepare('SELECT id, json, created_at FROM brew_profiles WHERE id = ?').get(id) as unknown as JsonRow | undefined) ?? null
    );
  }

  saveProfile(id: string, json: unknown, createdAt: number): void {
    this.db
      .prepare('INSERT INTO brew_profiles (id, json, created_at) VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET json = excluded.json')
      .run(id, JSON.stringify(json), createdAt);
  }

  deleteProfile(id: string): boolean {
    return Number(this.db.prepare('DELETE FROM brew_profiles WHERE id = ?').run(id).changes) > 0;
  }

  // Webhooks

  listWebhookRows(): (JsonRow & { updated_at: number })[] {
    return this.db.prepare('SELECT id, json, created_at, updated_at FROM webhooks ORDER BY created_at').all() as unknown as (JsonRow & {
      updated_at: number;
    })[];
  }

  saveWebhook(id: string, json: unknown, createdAt: number, updatedAt: number): void {
    this.db
      .prepare(
        'INSERT INTO webhooks (id, json, created_at, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at',
      )
      .run(id, JSON.stringify(json), createdAt, updatedAt);
  }

  deleteWebhook(id: string): boolean {
    return this.transaction(() => {
      this.db.prepare('DELETE FROM webhook_state WHERE webhook_id = ?').run(id);
      this.db.prepare('DELETE FROM webhook_deliveries WHERE webhook_id = ?').run(id);
      return Number(this.db.prepare('DELETE FROM webhooks WHERE id = ?').run(id).changes) > 0;
    });
  }

  webhookStates(webhookId?: string): WebhookStateRow[] {
    return (webhookId
      ? this.db.prepare('SELECT * FROM webhook_state WHERE webhook_id = ?').all(webhookId)
      : this.db.prepare('SELECT * FROM webhook_state').all()) as unknown as WebhookStateRow[];
  }

  saveWebhookState(s: WebhookStateRow): void {
    this.db
      .prepare(
        `INSERT INTO webhook_state (webhook_id, pill_id, last_sent_at, last_reading_ts, last_ok, failures, retry_at, last_gravity, last_temp, cursor_ts)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (webhook_id, pill_id) DO UPDATE SET last_sent_at = excluded.last_sent_at, last_reading_ts = excluded.last_reading_ts,
           last_ok = excluded.last_ok, failures = excluded.failures, retry_at = excluded.retry_at, last_gravity = excluded.last_gravity,
           last_temp = excluded.last_temp, cursor_ts = excluded.cursor_ts`,
      )
      .run(
        s.webhook_id,
        s.pill_id,
        s.last_sent_at,
        s.last_reading_ts,
        s.last_ok,
        s.failures,
        s.retry_at,
        s.last_gravity ?? null,
        s.last_temp ?? null,
        s.cursor_ts ?? null,
      );
  }

  addDelivery(d: Omit<WebhookDelivery, 'id'>): number {
    const res = this.db
      .prepare(
        `INSERT INTO webhook_deliveries (webhook_id, pill_id, at, ok, status, duration_ms, method, url, request_body, response_body, error, test)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        d.webhookId,
        d.pillId,
        d.at,
        d.ok ? 1 : 0,
        d.status,
        d.durationMs,
        d.method,
        d.url,
        d.requestBody,
        d.responseBody,
        d.error,
        d.test ? 1 : 0,
      );
    this.db
      .prepare(
        'DELETE FROM webhook_deliveries WHERE webhook_id = ? AND id <= (SELECT id FROM webhook_deliveries WHERE webhook_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?)',
      )
      .run(d.webhookId, d.webhookId, DELIVERIES_KEPT);
    return Number(res.lastInsertRowid);
  }

  listDeliveries(webhookId: string, limit: number): WebhookDelivery[] {
    const rows = this.db
      .prepare('SELECT * FROM webhook_deliveries WHERE webhook_id = ? ORDER BY id DESC LIMIT ?')
      .all(webhookId, limit) as Row[];
    return rows.map((r) => ({
      id: Number(r.id),
      webhookId: String(r.webhook_id),
      pillId: (r.pill_id as string | null) ?? null,
      at: Number(r.at),
      ok: r.ok === 1,
      status: (r.status as number | null) ?? null,
      durationMs: Number(r.duration_ms),
      method: String(r.method),
      url: String(r.url),
      requestBody: (r.request_body as string | null) ?? null,
      responseBody: (r.response_body as string | null) ?? null,
      error: (r.error as string | null) ?? null,
      test: r.test === 1,
    }));
  }

  deliveryCounts(webhookId: string, since: number): { sent: number; failed: number } {
    const row = this.db
      .prepare('SELECT COUNT(*) AS sent, TOTAL(ok = 0) AS failed FROM webhook_deliveries WHERE webhook_id = ? AND at >= ? AND test = 0')
      .get(webhookId, since) as { sent: number; failed: number };
    return { sent: row.sent, failed: Math.round(row.failed) };
  }

  // Alerts

  listAlertRuleRows(): JsonRow[] {
    return this.db.prepare('SELECT id, json, created_at FROM alert_rules ORDER BY created_at').all() as unknown as JsonRow[];
  }

  saveAlertRule(id: string, json: unknown, createdAt: number): void {
    this.db
      .prepare('INSERT INTO alert_rules (id, json, created_at) VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET json = excluded.json')
      .run(id, JSON.stringify(json), createdAt);
  }

  deleteAlertRule(id: string): boolean {
    return this.transaction(() => {
      this.db.prepare('DELETE FROM alert_state WHERE rule_id = ?').run(id);
      return Number(this.db.prepare('DELETE FROM alert_rules WHERE id = ?').run(id).changes) > 0;
    });
  }

  alertStates(): { rule_id: string; pill_id: string; active: number; last_fired_at: number | null }[] {
    return this.db.prepare('SELECT * FROM alert_state').all() as unknown as {
      rule_id: string;
      pill_id: string;
      active: number;
      last_fired_at: number | null;
    }[];
  }

  /** `quiet`: active, but the cooldown kept it from being announced (so its end isn't announced either). */
  saveAlertState(ruleId: string, pillId: string, active: boolean, lastFiredAt: number | null, quiet = false): void {
    this.db
      .prepare(
        `INSERT INTO alert_state (rule_id, pill_id, active, last_fired_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (rule_id, pill_id) DO UPDATE SET active = excluded.active, last_fired_at = excluded.last_fired_at`,
      )
      .run(ruleId, pillId, active ? (quiet ? 2 : 1) : 0, lastFiredAt);
  }

  /** `brewId`: the brew it went off in, if any. Every alert that goes off waits to be acknowledged. */
  addAlertEvent(e: {
    ruleId: string;
    ruleName: string;
    pillId: string;
    at: number;
    kind: string;
    message: string;
    value: number | null;
    brewId?: string | null;
  }): number {
    const res = this.db
      .prepare('INSERT INTO alert_events (rule_id, rule_name, pill_id, at, kind, message, value, brew_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(e.ruleId, e.ruleName, e.pillId, e.at, e.kind, e.message, e.value, e.brewId ?? null);
    this.db.prepare('DELETE FROM alert_events WHERE id <= (SELECT id FROM alert_events ORDER BY id DESC LIMIT 1 OFFSET 500)').run();
    return Number(res.lastInsertRowid);
  }

  /** The latest events, newest first: one pill's with `pillId`, and only alerts that went off and wait to be acknowledged with `unacked`. */
  listAlertEvents(limit: number, pillId?: string, unacked = false): Row[] {
    const where: string[] = [];
    const args: SQLInputValue[] = [];
    if (pillId !== undefined) {
      where.push('pill_id = ?');
      args.push(pillId);
    }
    if (unacked) where.push(UNACKED);
    const sql = `SELECT * FROM alert_events ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`;
    return this.db.prepare(sql).all(...args, limit) as Row[];
  }

  /** Acknowledges alerts that went off (these, or all of them) at `at`; the ids of those that weren't yet. */
  ackAlertEvents(ids: number[] | 'all', at: number): number[] {
    if (ids !== 'all' && ids.length === 0) return [];
    const which = ids === 'all' ? '' : ` AND id IN (${ids.map(() => '?').join(', ')})`;
    const rows = this.db
      .prepare(`UPDATE alert_events SET acked_at = ? WHERE ${UNACKED}${which} RETURNING id`)
      .all(at, ...(ids === 'all' ? [] : ids)) as { id: number }[];
    return rows.map((r) => Number(r.id)).sort((a, b) => a - b);
  }

  getAlertEvent(id: number): Row | null {
    return (this.db.prepare('SELECT * FROM alert_events WHERE id = ?').get(id) as Row | undefined) ?? null;
  }

  /** Takes an alert event off the charts or puts it back; false if there's no such event. */
  setAlertEventHidden(id: number, hidden: boolean): boolean {
    return Number(this.db.prepare('UPDATE alert_events SET hidden = ? WHERE id = ?').run(hidden ? 1 : 0, id).changes) > 0;
  }

  /** The alert that went off and noted itself on a brew's timeline at `at` (see alertOfNote), if it's still kept. */
  alertEventOfNote(ruleId: string, pillId: string, at: number): number | null {
    const row = this.db
      .prepare(
        `SELECT id FROM alert_events WHERE rule_id = ? AND pill_id = ? AND kind = 'fired' AND at BETWEEN ? AND ?
         ORDER BY ABS(at - ?), id LIMIT 1`,
      )
      .get(ruleId, pillId, at - ALERT_NOTE_MS, at + ALERT_NOTE_MS, at) as { id: number } | undefined;
    return row ? Number(row.id) : null;
  }

  /**
   * Acknowledges, at `at`, alerts that need no more looking at: ones that went off in a brew that has ended or been
   * deleted, and ones of devices that have been removed (by any version). An alert recorded by a version that didn't
   * note its brew counts as the brew's that was running on its pill at the time. The ids it acknowledged.
   */
  ackSettledAlertEvents(at: number): number[] {
    const rows = this.db
      .prepare(
        `UPDATE alert_events SET acked_at = ? WHERE ${UNACKED} AND (
           (brew_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM brews b WHERE b.id = alert_events.brew_id AND b.ended_at IS NULL))
           OR (brew_id IS NULL AND EXISTS (
             SELECT 1 FROM brews b WHERE b.pill_id = alert_events.pill_id AND b.ended_at IS NOT NULL
               AND alert_events.at >= b.started_at AND alert_events.at <= b.ended_at))
           OR NOT EXISTS (SELECT 1 FROM pills p WHERE p.id = alert_events.pill_id)
         ) RETURNING id`,
      )
      .all(at) as { id: number }[];
    return rows.map((r) => Number(r.id)).sort((a, b) => a - b);
  }

  /** The devices with an alert that went off and waits to be acknowledged. */
  pillsWithUnackedAlerts(): Set<string> {
    const rows = this.db.prepare(`SELECT DISTINCT pill_id FROM alert_events WHERE ${UNACKED}`).all() as { pill_id: string }[];
    return new Set(rows.map((r) => r.pill_id));
  }

  // Push

  savePushSub(endpoint: string, json: string, user: string, at: number): void {
    this.db
      .prepare(
        'INSERT INTO push_subs (endpoint, json, user, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (endpoint) DO UPDATE SET json = excluded.json',
      )
      .run(endpoint, json, user, at);
  }

  deletePushSub(endpoint: string): void {
    this.db.prepare('DELETE FROM push_subs WHERE endpoint = ?').run(endpoint);
  }

  listPushSubs(): { endpoint: string; json: string }[] {
    return this.db.prepare('SELECT endpoint, json FROM push_subs').all() as unknown as { endpoint: string; json: string }[];
  }
}

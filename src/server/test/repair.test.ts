import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { Store } from '../db.js';
import { DB_NAME } from '../restore.js';
import { checkDatabase, isDamageError } from '../backup/check.js';
import { finishRescue, LAST_REPAIR_NAME, markForRepair, readRepairMark, RepairMode, repairAtStart, repairDatabase } from '../repair.js';
import { damageTable, fillStore, silent } from './helpers.js';

/** A sqlite3 command with .recover (SQLITE3 says which). Without one, rebuilding a database can't be tried here. */
const SQLITE3 = process.env.SQLITE3 || 'sqlite3';
const canRecover = (() => {
  try {
    execFileSync(SQLITE3, [':memory:', '.recover'], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
})();

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

const NOW = new Date(2026, 11, 7, 5, 33);
const KEPT = 'pre-restore-2026-12-07T05-33-00.db';

/** A data folder with a hub's database: damaged and noted for repair (as a start that failed on it does) unless asked. */
function hub(opts: { damaged?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rapthooker-repair-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, DB_NAME);
  const store = new Store(db);
  store.setMeta('marker', 'live');
  fillStore(store);
  store.close();
  const backupDir = join(dir, 'backups');
  mkdirSync(backupDir);
  if (opts.damaged !== false) damage(dir, db);
  return { dir, db, backupDir, missing: join(dir, 'no-sqlite3-here') };
}

function damage(dir: string, db: string) {
  damageTable(db, 'alert_rules');
  markForRepair(dir, { by: 'start', error: 'database disk image is malformed' }, NOW.getTime());
}

/** A copy of the database as a nightly backup is (a single file, no WAL), made `daysAgo`. */
function backupOf(db: string, file: string, daysAgo: number) {
  copyFileSync(db, file);
  const copy = new DatabaseSync(file);
  try {
    copy.exec('PRAGMA journal_mode = DELETE');
  } finally {
    copy.close();
  }
  const at = new Date(NOW.getTime() - daysAgo * 86_400_000);
  utimesSync(file, at, at);
}

const repair = (dir: string, backupDir: string, patch: { sqlite3?: string } = {}) =>
  repairDatabase({ dataDir: dir, backupDir, log: silent, sqlite3: SQLITE3, now: () => NOW, ...patch });

function open(db: string) {
  const store = new Store(db);
  cleanups.push(() => store.close());
  const count = (table: string) => (store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  return { store, count };
}

describe('checking a database', () => {
  it('says whether a file is damaged', async () => {
    const { dir, db } = hub({ damaged: false });
    expect(await checkDatabase(db)).toEqual({ ok: true });
    damageTable(db, 'alert_rules');
    expect(await checkDatabase(db)).toEqual({ ok: false, damaged: true, detail: expect.any(String) });
    writeFileSync(join(dir, 'garbage.db'), 'not a database, not a database, not a database, not a database, not a database');
    expect(await checkDatabase(join(dir, 'garbage.db'))).toEqual(expect.objectContaining({ ok: false, damaged: true }));
    expect(await checkDatabase(join(dir, 'missing.db'))).toEqual(expect.objectContaining({ ok: false, damaged: false }));
  });

  it("knows SQLite's errors for a damaged database", () => {
    const { db } = hub();
    const store = new Store(db);
    let err: unknown;
    try {
      store.db.prepare('SELECT * FROM alert_rules').all();
    } catch (e) {
      err = e;
    } finally {
      store.close();
    }
    expect(isDamageError(err)).toBe(true);
    expect(isDamageError(new Error("Couldn't keep a copy", { cause: err }))).toBe(true);
    expect(isDamageError(Object.assign(new Error('no such table: x'), { errcode: 1 }))).toBe(false);
  });
});

describe('repairing a damaged database', () => {
  it.runIf(canRecover)('rebuilds it from what can still be read, keeping the damaged one', async () => {
    const { dir, db, backupDir } = hub();
    expect(await repair(dir, backupDir)).toEqual({
      state: 'repaired',
      repaired: { at: NOW.getTime(), how: 'rescued', backup: null, kept: KEPT, unplaced: 12, error: 'database disk image is malformed' },
    });
    const { store, count } = open(db);
    expect(store.db.prepare('PRAGMA quick_check').get()).toEqual({ quick_check: 'ok' });
    expect(store.getMeta('marker')).toBe('live');
    expect(count('readings')).toBe(200);
    expect(count('pills')).toBe(1);
    // The rules' own page was lost; their rows were found, but not which table they belong to.
    expect(count('alert_rules')).toBe(0);
    expect(count('lost_and_found')).toBe(12);
    expect(existsSync(join(dir, KEPT))).toBe(true);
    expect(readRepairMark(dir)).toBeNull();
    expect(readdirSync(dir).filter((f) => /rescued|pending|failed/.test(f))).toEqual([]);
  });

  it.runIf(canRecover)("goes back to a backup when a rebuild didn't hold a moment ago", async () => {
    const { dir, db, backupDir } = hub({ damaged: false });
    backupOf(db, join(backupDir, 'rapthooker-2026-12-06.db'), 1);
    damage(dir, db);
    writeFileSync(join(dir, LAST_REPAIR_NAME), JSON.stringify({ at: NOW.getTime() - 60_000, used: ['rescue'] }));
    expect(await repair(dir, backupDir)).toEqual({
      state: 'repaired',
      repaired: expect.objectContaining({ how: 'backup', backup: 'rapthooker-2026-12-06.db' }),
    });
  });

  it("goes back to the newest backup that checks out when it can't be rebuilt", async () => {
    const { dir, db, backupDir, missing } = hub({ damaged: false });
    backupOf(db, join(backupDir, 'rapthooker-2026-12-05.db'), 2);
    damage(dir, db);
    // Made after the damage: it has it too.
    backupOf(db, join(backupDir, 'rapthooker-2026-12-06.db'), 1);
    expect(await repair(dir, backupDir, { sqlite3: missing })).toEqual({
      state: 'repaired',
      repaired: {
        at: NOW.getTime(),
        how: 'backup',
        backup: 'rapthooker-2026-12-05.db',
        kept: KEPT,
        unplaced: 0,
        error: expect.any(String),
      },
    });
    const { count } = open(db);
    expect(count('alert_rules')).toBe(12);
    expect(count('readings')).toBe(200);
    expect(readdirSync(backupDir).sort()).toEqual(['rapthooker-2026-12-05.db', 'rapthooker-2026-12-06.db']);
    expect(existsSync(join(dir, KEPT))).toBe(true);
    expect(readRepairMark(dir)).toBeNull();
  });

  it('leaves the database as it is when nothing works', async () => {
    const { dir, db, backupDir, missing } = hub();
    const before = readFileSync(db);
    const outcome = await repair(dir, backupDir, { sqlite3: missing });
    expect(outcome).toEqual({ state: 'failed', message: expect.stringContaining("the sqlite3 command isn't installed") });
    expect(outcome.state === 'failed' && outcome.message).toContain('there are no backups to go back to');
    expect(readFileSync(db).equals(before)).toBe(true);
    expect(readRepairMark(dir)).not.toBeNull();
  });

  it('checks a database a backup found damaged before repairing it', async () => {
    const { dir, db, backupDir, missing } = hub({ damaged: false });
    backupOf(db, join(backupDir, 'rapthooker-2026-12-06.db'), 1);
    markForRepair(dir, { by: 'backup', error: 'Page 7: never used' }, NOW.getTime());
    expect(await repair(dir, backupDir, { sqlite3: missing })).toEqual({ state: 'none' });
    expect(readRepairMark(dir)).toBeNull();
    expect(existsSync(join(dir, KEPT))).toBe(false);

    damageTable(db, 'alert_rules');
    markForRepair(dir, { by: 'backup', error: '' }, NOW.getTime());
    expect(await repair(dir, backupDir, { sqlite3: missing })).toEqual({
      state: 'repaired',
      repaired: expect.objectContaining({ how: 'backup' }),
    });
  });

  it('adds the tables a rebuilt database lost altogether', () => {
    const { db } = hub({ damaged: false });
    const raw = new DatabaseSync(db);
    raw.exec('DROP TABLE alert_rules');
    raw.close();
    expect(finishRescue(db).added).toContain('alert_rules');
    expect(open(db).count('alert_rules')).toBe(0);
  });
});

describe('repairing at start-up', () => {
  it('does nothing unless the database was found damaged', async () => {
    const { dir, backupDir } = hub({ damaged: false });
    expect(
      (await repairAtStart({ dataDir: dir, backupDir, log: silent, host: '127.0.0.1', port: 0, version: '1.0.0' })).repaired,
    ).toBeNull();
  });

  it('repairs it before the hub opens it', async () => {
    const { dir, db, backupDir, missing } = hub({ damaged: false });
    backupOf(db, join(backupDir, 'rapthooker-2026-12-06.db'), 1);
    damage(dir, db);
    const r = await repairAtStart({
      dataDir: dir,
      backupDir,
      log: silent,
      sqlite3: missing,
      now: () => NOW,
      host: '127.0.0.1',
      port: 0,
      version: '1.0.0',
    });
    r.done();
    expect(r.repaired).toEqual(expect.objectContaining({ how: 'backup', kept: KEPT }));
  });

  it('answers on the hub’s port meanwhile: the version for the updater, and a page saying so', async () => {
    const mode = new RepairMode({ host: '127.0.0.1', port: 0, version: '9.9.9', log: silent });
    await mode.start();
    cleanups.push(async () => {
      mode.stopPinging();
      await mode.close();
    });
    const base = `http://127.0.0.1:${mode.port}`;
    const status = await fetch(`${base}/api/status`);
    expect(status.status).toBe(200);
    expect(await status.json()).toEqual(expect.objectContaining({ version: '9.9.9', repairing: true, failed: false }));
    expect((await fetch(`${base}/api/pills`)).status).toBe(503);
    const page = await fetch(`${base}/`);
    expect(page.status).toBe(503);
    expect(await page.text()).toContain('is repairing it');

    mode.fail("RaptHooker's database is damaged and it couldn't repair it.");
    expect(await (await fetch(`${base}/`)).text()).toContain('What to do');
    expect(await (await fetch(`${base}/api/status`)).json()).toEqual(expect.objectContaining({ failed: true }));
  });
});

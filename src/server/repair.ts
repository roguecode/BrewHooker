import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { copyFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MIGRATIONS } from './db.js';
import type { Logger } from './log.js';
import { applyPendingRestore, DB_NAME, PENDING_NAME } from './restore.js';
import { BACKUP_RE, localStamp, PRE_UPDATE_RE } from './backup/files.js';
import { checkDatabase, type DbCheck } from './backup/check.js';
import { SystemdNotifier } from './system/notify.js';

/** Left in the data folder when the database is found damaged: the next start repairs it. */
export const REPAIR_NAME = 'repair-needed.json';
/** What the last repair used, so one that didn't hold isn't used again straight away. */
export const LAST_REPAIR_NAME = 'last-repair.json';
/** The meta key with how the database was last repaired (a Repaired), for Hub status. */
export const LAST_REPAIR_KEY = 'lastRepair';
const RESCUED_NAME = 'repair-rescued.db';
const DOCS = 'https://github.com/roguecode/RaptHooker/blob/main/docs/backups.md#a-damaged-database';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** A repair followed this soon by another (the database still couldn't be used) didn't hold. */
const RETRY_WINDOW_MS = 30 * MINUTE;
const RESCUE_TIMEOUT_MS = 2 * HOUR;
/** How long the watchdog may wait while a repaired database is checked and swapped in (that holds up the event loop). */
const SWAP_WATCHDOG_USEC = 15 * 60 * 1_000_000;

export interface RepairMark {
  at: number;
  /** 'start': starting failed on it. 'backup': a backup's check found it damaged. */
  by: 'start' | 'backup';
  error: string;
}

/** How the database was repaired (in meta as lastRepair). */
export interface Repaired {
  at: number;
  /** 'rescued': rebuilt from what could still be read. 'backup': put back from a backup. */
  how: 'rescued' | 'backup';
  /** The backup it went back to. */
  backup: string | null;
  /** The damaged database, kept as a pre-restore copy. */
  kept: string | null;
  /** Rows the rebuild couldn't put back in their tables, kept in its lost_and_found table. */
  unplaced: number;
  error: string;
}

export type RepairOutcome = { state: 'none' } | { state: 'repaired'; repaired: Repaired } | { state: 'failed'; message: string };

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Notes that the database is damaged, so the hub repairs it when it next starts. */
export function markForRepair(dataDir: string, mark: Omit<RepairMark, 'at'>, now = Date.now()): void {
  const file = join(dataDir, REPAIR_NAME);
  writeFileSync(`${file}.partial`, JSON.stringify({ ...mark, error: mark.error.slice(0, 500), at: now }));
  renameSync(`${file}.partial`, file);
}

export function readRepairMark(dataDir: string): RepairMark | null {
  const file = join(dataDir, REPAIR_NAME);
  if (!existsSync(file)) return null;
  try {
    const m = JSON.parse(readFileSync(file, 'utf8')) as Partial<RepairMark>;
    return { at: Number(m.at) || 0, by: m.by === 'backup' ? 'backup' : 'start', error: typeof m.error === 'string' ? m.error : '' };
  } catch {
    // Unreadable: treated as old, so the database is checked before anything is done to it.
    return { at: 0, by: 'start', error: '' };
  }
}

export function clearRepairMark(dataDir: string): void {
  rmSync(join(dataDir, REPAIR_NAME), { force: true });
}

function recentlyUsed(dataDir: string, now: number): string[] {
  try {
    const last = JSON.parse(readFileSync(join(dataDir, LAST_REPAIR_NAME), 'utf8')) as { at?: unknown; used?: unknown };
    if (now - Number(last.at) < RETRY_WINDOW_MS && Array.isArray(last.used)) return last.used.filter((u) => typeof u === 'string');
  } catch {}
  return [];
}

/**
 * Rebuilds a damaged database in `out` from everything SQLite's .recover can still read (`sqlite3 file .recover |
 * sqlite3 out`). Rows it can't tell the table of go in a lost_and_found table. Rejects if sqlite3 can't be run.
 */
export function rescue(sqlite3: string, file: string, out: string, timeoutMs = RESCUE_TIMEOUT_MS): Promise<{ stderr: string }> {
  return new Promise((resolve, reject) => {
    const reader = spawn(sqlite3, [file, '.recover'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const writer = spawn(sqlite3, [out], { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
    let stderr = '';
    const keep = (chunk: Buffer) => (stderr = (stderr + chunk.toString()).slice(-2000));
    reader.stderr.on('data', keep);
    writer.stderr.on('data', keep);
    // The writer stopping early shows in what it wrote.
    writer.stdin.on('error', () => undefined);
    reader.stdout.pipe(writer.stdin);
    let failed: Error | null = null;
    let open = 2;
    const timer = setTimeout(() => {
      failed ??= new Error('it took too long');
      reader.kill();
      writer.kill();
    }, timeoutMs);
    reader.on('error', (err) => {
      failed ??= err;
      writer.stdin.end();
    });
    // Nothing reads what the reader writes any more: it would wait for ever.
    writer.on('error', (err) => {
      failed ??= err;
      reader.kill();
    });
    const closed = () => {
      if (--open > 0) return;
      clearTimeout(timer);
      if (failed) reject(failed);
      else resolve({ stderr });
    };
    reader.on('close', closed);
    writer.on('close', closed);
  });
}

/**
 * Makes a rebuilt database one the hub can start on: adds the tables and indexes it lost altogether (when their
 * schema couldn't be read), empty and as this version's migrations make them. Returns how many rows the rebuild
 * couldn't place (kept in lost_and_found, which is dropped when it's empty) and what was added.
 */
export function finishRescue(file: string): { unplaced: number; added: string[] } {
  const db = new DatabaseSync(file);
  try {
    const version = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    const rows = db.prepare('SELECT name FROM sqlite_master').all() as { name: string }[];
    const have = new Set(rows.map((r) => r.name));
    const added: string[] = [];
    const reference = new DatabaseSync(':memory:');
    try {
      for (let v = 0; v < Math.min(version, MIGRATIONS.length); v++) reference.exec(MIGRATIONS[v]!);
      const wanted = reference
        .prepare("SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY type = 'index'")
        .all() as { name: string; sql: string }[];
      for (const { name, sql } of wanted) {
        if (have.has(name)) continue;
        db.exec(sql);
        added.push(name);
      }
    } finally {
      reference.close();
    }
    let unplaced = 0;
    if (have.has('lost_and_found')) {
      unplaced = (db.prepare('SELECT COUNT(*) AS n FROM lost_and_found').get() as { n: number }).n;
      if (unplaced === 0) db.exec('DROP TABLE lost_and_found');
    }
    return { unplaced, added };
  } finally {
    db.close();
  }
}

export interface RepairOptions {
  dataDir: string;
  /** Where the nightly backups are. */
  backupDir: string;
  /** Where a USB backup stick is mounted, if there may be one. */
  usbDir?: string | null;
  log: Logger;
  /** The sqlite3 command, for rebuilding the database. */
  sqlite3?: string;
  check?: (file: string) => Promise<DbCheck>;
  /** Runs the parts that hold up the event loop (checking and swapping in the repaired database). */
  hold?: <T>(fn: () => T) => Promise<T>;
  now?: () => Date;
}

/**
 * Repairs the database if it's been found damaged (see markForRepair), before it's opened: rebuilds it from what can
 * still be read, or else goes back to the newest backup that checks out. Either way it goes through the restore at
 * start-up (applyPendingRestore), which checks it, brings it up to date and keeps the damaged database as a pre-restore
 * copy. If neither works, the database is left as it is.
 */
export async function repairDatabase(opts: RepairOptions): Promise<RepairOutcome> {
  const { dataDir, log } = opts;
  const now = opts.now ?? (() => new Date());
  const check = opts.check ?? checkDatabase;
  const hold = opts.hold ?? (async <T>(fn: () => T) => fn());
  const mark = readRepairMark(dataDir);
  if (!mark) return { state: 'none' };
  const db = join(dataDir, DB_NAME);
  if (!existsSync(db)) {
    clearRepairMark(dataDir);
    return { state: 'none' };
  }
  // A start that's just failed on it needs no second look (and a quick check doesn't see every kind of damage).
  if (mark.by !== 'start' || now().getTime() - mark.at > HOUR) {
    const c = await check(db);
    if (c.ok || !c.damaged) {
      log.info({ check: c.ok ? 'ok' : c.detail }, 'the database was noted as damaged, but it checks out: not repairing it');
      clearRepairMark(dataDir);
      return { state: 'none' };
    }
    mark.error ||= c.detail;
  }
  log.warn({ error: mark.error, by: mark.by }, 'the database is damaged: repairing it');
  const rescued = join(dataDir, RESCUED_NAME);
  const pending = join(dataDir, PENDING_NAME);
  for (const f of [rescued, `${rescued}-journal`, `${pending}.partial`]) rmSync(f, { force: true });
  const used = recentlyUsed(dataDir, now().getTime());
  const problems: string[] = [];

  /** Swaps `file` in as the database. Returns the damaged one's name as kept, or undefined if it wasn't swapped in. */
  const swapIn = async (file: string, move: boolean): Promise<string | null | undefined> => {
    if (move) renameSync(file, pending);
    else {
      await copyFile(file, `${pending}.partial`);
      renameSync(`${pending}.partial`, pending);
    }
    const at = now();
    const stamp = localStamp(at);
    if (!(await hold(() => applyPendingRestore(dataDir, log, at)))) {
      // Ours: a copy, or what the rebuild made.
      rmSync(join(dataDir, `restore-failed-${stamp}.db`), { force: true });
      return undefined;
    }
    return existsSync(join(dataDir, `pre-restore-${stamp}.db`)) ? `pre-restore-${stamp}.db` : null;
  };
  const repaired = (r: Omit<Repaired, 'at' | 'error'>, use: string): RepairOutcome => {
    const at = now().getTime();
    clearRepairMark(dataDir);
    try {
      writeFileSync(join(dataDir, LAST_REPAIR_NAME), JSON.stringify({ at, used: [...used, use] }));
    } catch (err) {
      log.warn({ err: errorText(err) }, "couldn't note what the repair used");
    }
    const result = { ...r, at, error: mark.error };
    log.warn(result, 'repaired the database');
    return { state: 'repaired', repaired: result };
  };

  if (used.includes('rescue')) {
    problems.push("rebuilding it didn't hold a moment ago");
  } else {
    try {
      log.info('rebuilding the database from what can still be read');
      const { stderr } = await rescue(opts.sqlite3 ?? 'sqlite3', db, rescued);
      if (!existsSync(rescued)) throw new Error(`nothing could be read from it${stderr.trim() ? ` (${stderr.trim().slice(-300)})` : ''}`);
      const { unplaced, added } = finishRescue(rescued);
      log.info({ unplaced, added, sqlite3: stderr.trim().slice(-500) || undefined }, 'rebuilt the database');
      const kept = await swapIn(rescued, true);
      if (kept !== undefined) return repaired({ how: 'rescued', backup: null, kept, unplaced }, 'rescue');
      problems.push("what could be read from it wasn't usable");
    } catch (err) {
      const text = (err as NodeJS.ErrnoException).code === 'ENOENT' ? "the sqlite3 command isn't installed" : errorText(err);
      problems.push(`rebuilding it failed: ${text}`);
      log.error({ err: text }, "couldn't rebuild the database");
    } finally {
      for (const f of [rescued, `${rescued}-journal`]) rmSync(f, { force: true });
    }
  }

  const list = (dir: string | null | undefined, re: RegExp) => {
    if (!dir) return [];
    try {
      return readdirSync(dir)
        .filter((f) => re.test(f))
        .flatMap((name) => {
          const path = join(dir, name);
          const st = statSync(path);
          return st.isFile() ? [{ path, name, at: st.mtimeMs }] : [];
        });
    } catch {
      return [];
    }
  };
  const backups = [...list(opts.backupDir, BACKUP_RE), ...list(dataDir, PRE_UPDATE_RE), ...list(opts.usbDir, BACKUP_RE)].sort(
    (a, b) => b.at - a.at,
  );
  for (const b of backups) {
    if (used.includes(b.path)) continue;
    const c = await check(b.path);
    if (!c.ok) {
      log.warn({ backup: b.path, problem: c.detail }, 'not going back to this backup: it is damaged or unreadable');
      continue;
    }
    log.info({ backup: b.path }, 'going back to the newest backup that checks out');
    try {
      const kept = await swapIn(b.path, false);
      if (kept !== undefined) return repaired({ how: 'backup', backup: b.name, kept, unplaced: 0 }, b.path);
    } catch (err) {
      log.warn({ backup: b.path, err: errorText(err) }, "couldn't go back to this backup");
    }
  }
  problems.push(backups.length ? 'no backup checks out' : 'there are no backups to go back to');
  log.error({ problems }, "THE DATABASE IS DAMAGED AND COULDN'T BE REPAIRED: it is left as it is");
  return {
    state: 'failed',
    message: `RaptHooker's database is damaged and it couldn't repair it (${problems.join('; ')}). Nothing has been changed or deleted.`,
  };
}

const escapeHtml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

function page(message: string, failed: boolean): string {
  return (
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
    (failed ? '' : '<meta http-equiv="refresh" content="15">') +
    '<title>RaptHooker</title><style>body{font-family:system-ui,sans-serif;max-width:36rem;margin:15vh auto;padding:0 1.5rem;line-height:1.5}</style>' +
    `</head><body><h1>RaptHooker</h1><p>${escapeHtml(message)}</p>` +
    (failed ? `<p><a href="${DOCS}">What to do</a></p>` : '') +
    '</body></html>'
  );
}

/**
 * What the hub does while it repairs its database: tells systemd it's up (and pings the watchdog), and answers on its
 * port with a page saying so. /api/status answers with the version, so the updater sees the new version started.
 */
export class RepairMode {
  private server: Server | null = null;
  private readonly notifier: SystemdNotifier;
  private pinger: NodeJS.Timeout | undefined;
  private failed = false;
  private message = 'RaptHooker found its database damaged and is repairing it. That can take a few minutes: this page reloads by itself.';
  private readonly onSignal = () => process.exit(0);

  constructor(private readonly opts: { host: string; port: number; version: string; log: Logger; notifier?: SystemdNotifier }) {
    this.notifier = opts.notifier ?? new SystemdNotifier(opts.log);
  }

  /** The port it's answering on (0 when it isn't). */
  get port(): number {
    const a = this.server?.address();
    return a && typeof a === 'object' ? a.port : 0;
  }

  async start(): Promise<void> {
    process.once('SIGTERM', this.onSignal);
    process.once('SIGINT', this.onSignal);
    const server = createServer((req, res) => this.handle(req, res));
    const listen = (host: string) =>
      new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(this.opts.port, host, () => {
          server.off('error', reject);
          resolve();
        });
      });
    try {
      try {
        await listen(this.opts.host);
      } catch (err) {
        // A machine without IPv6 can't listen on `::`.
        const code = (err as NodeJS.ErrnoException).code;
        if (this.opts.host !== '::' || (code !== 'EAFNOSUPPORT' && code !== 'EADDRNOTAVAIL')) throw err;
        await listen('0.0.0.0');
      }
      this.server = server;
    } catch (err) {
      this.opts.log.warn({ err: errorText(err) }, "couldn't answer on the hub's port while repairing the database");
    }
    void this.notifier.notify('READY=1', 'STATUS=Repairing the database');
    this.pinger = setInterval(() => void this.notifier.notify('WATCHDOG=1'), this.notifier.pingEveryMs);
    this.pinger.unref();
  }

  /** Runs fn (which holds up the event loop), giving the watchdog longer meanwhile. */
  async hold<T>(fn: () => T): Promise<T> {
    const watchdog = this.notifier.watchdogMs;
    if (watchdog) await this.notifier.notify('WATCHDOG=1', `WATCHDOG_USEC=${SWAP_WATCHDOG_USEC}`);
    try {
      return fn();
    } finally {
      if (watchdog) await this.notifier.notify(`WATCHDOG_USEC=${Math.round(watchdog * 1000)}`, 'WATCHDOG=1');
    }
  }

  /** The repair didn't work: says why from now on (and keeps the hub running, answering or not). */
  fail(message: string): void {
    this.failed = true;
    this.message = message;
    this.pinger?.ref();
    void this.notifier.notify("STATUS=The database is damaged and couldn't be repaired");
  }

  /** Stops answering, so the hub itself can. The watchdog pings go on until stopPinging(). */
  async close(): Promise<void> {
    process.off('SIGTERM', this.onSignal);
    process.off('SIGINT', this.onSignal);
    const server = this.server;
    this.server = null;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  stopPinging(): void {
    clearInterval(this.pinger);
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    const path = (req.url ?? '/').split('?')[0]!;
    const state = { version: this.opts.version, repairing: true, failed: this.failed, message: this.message };
    const send = (code: number, type: string, body: string) => {
      res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', ...(code === 503 ? { 'retry-after': '15' } : {}) });
      res.end(req.method === 'HEAD' ? undefined : body);
    };
    if (path === '/api/status') send(200, 'application/json', JSON.stringify(state));
    else if (path.startsWith('/api/')) send(503, 'application/json', JSON.stringify({ error: this.message, ...state }));
    else send(503, 'text/html; charset=utf-8', page(this.message, this.failed));
  }
}

/**
 * At start-up, before the database is opened: repairs it if it's been found damaged, answering on the hub's port
 * meanwhile. If it can't be repaired, the hub stays like that (saying why) rather than starting on it, until it's
 * stopped. `done` stops the watchdog pings: call it once the hub has told systemd it's ready itself.
 */
export async function repairAtStart(
  opts: RepairOptions & { host: string; port: number; version: string },
): Promise<{ repaired: Repaired | null; done: () => void }> {
  if (!readRepairMark(opts.dataDir)) return { repaired: null, done: () => undefined };
  const mode = new RepairMode(opts);
  await mode.start();
  const outcome = await repairDatabase({ ...opts, hold: (fn) => mode.hold(fn) });
  if (outcome.state === 'failed') {
    mode.fail(outcome.message);
    return new Promise(() => undefined);
  }
  await mode.close();
  return { repaired: outcome.state === 'repaired' ? outcome.repaired : null, done: () => mode.stopPinging() };
}

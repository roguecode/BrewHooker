import { Worker } from 'node:worker_threads';

/** SQLite's result codes for a damaged file: SQLITE_CORRUPT and SQLITE_NOTADB (the low byte of extended codes too). */
const DAMAGE_CODES = new Set([11, 26]);

export type DbCheck = { ok: true } | { ok: false; damaged: boolean; detail: string };

/** Whether an error (or one it was caused by) is SQLite saying the database file is damaged. */
export function isDamageError(err: unknown): boolean {
  let e: unknown = err;
  for (let depth = 0; e && depth < 5; depth++) {
    const code = (e as { errcode?: unknown }).errcode;
    if (typeof code === 'number' && DAMAGE_CODES.has(code & 0xff)) return true;
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}

// Runs in a worker as plain CommonJS (not bundled), so it only uses Node's own modules.
const WORKER = `
const { parentPort, workerData } = require('node:worker_threads');
process.emitWarning = () => {};
const { DatabaseSync } = require('node:sqlite');
let out;
try {
  const db = new DatabaseSync(workerData.file, { readOnly: true });
  try {
    out = { rows: db.prepare('PRAGMA quick_check').all().map((r) => String(r.quick_check)) };
  } finally {
    db.close();
  }
} catch (err) {
  out = { error: String((err && err.message) || err), errcode: err && typeof err.errcode === 'number' ? err.errcode : null };
}
parentPort.postMessage(out);
`;

/**
 * SQLite's quick check of a database file, read-only. It reads the whole file, so it runs in a worker thread: on a Pi
 * a big database would hold the hub up for a while. `damaged` is false when the file couldn't be checked for some other
 * reason (it's missing, say).
 */
export function checkDatabase(file: string): Promise<DbCheck> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (result: DbCheck) => {
      if (done) return;
      done = true;
      resolve(result);
    };
    let worker: Worker;
    try {
      worker = new Worker(WORKER, { eval: true, workerData: { file } });
    } catch (err) {
      finish({ ok: false, damaged: false, detail: `Couldn't check it: ${(err as Error).message}` });
      return;
    }
    worker.on('message', (m: { rows?: string[]; error?: string; errcode?: number | null }) => {
      if (m.rows) {
        if (m.rows.length === 1 && m.rows[0] === 'ok') finish({ ok: true });
        else finish({ ok: false, damaged: true, detail: m.rows.slice(0, 5).join('; ').slice(0, 500) });
      } else {
        finish({ ok: false, damaged: isDamageError({ errcode: m.errcode }), detail: m.error ?? 'unknown problem' });
      }
    });
    worker.on('error', (err: Error) => finish({ ok: false, damaged: false, detail: `Couldn't check it: ${err.message}` }));
    worker.on('exit', () => finish({ ok: false, damaged: false, detail: "Couldn't check it: the check stopped" }));
  });
}

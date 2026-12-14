/**
 * SQLite's quick check of a database file on the ESP32, in place of src/server/backup/check.ts (which uses a worker
 * thread). It runs on a second, read-only connection.
 */
import { DatabaseSync } from '../node/sqlite.js';

export type DbCheck = { ok: true } | { ok: false; damaged: boolean; detail: string };

/** SQLite's result codes for a damaged file: SQLITE_CORRUPT and SQLITE_NOTADB (the low byte of extended codes too). */
const DAMAGE_CODES = new Set([11, 26]);

export function isDamageError(err: unknown): boolean {
  let e: unknown = err;
  for (let depth = 0; e && depth < 5; depth++) {
    const code = (e as { errcode?: unknown }).errcode;
    if (typeof code === 'number' && DAMAGE_CODES.has(code & 0xff)) return true;
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}

export async function checkDatabase(file: string): Promise<DbCheck> {
  // Lets the caller's other work go first, as a worker would.
  await new Promise((r) => setTimeout(r, 0));
  try {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const rows = db
        .prepare('PRAGMA quick_check')
        .all()
        .map((r) => String((r as { quick_check: unknown }).quick_check));
      return rows.length === 1 && rows[0] === 'ok'
        ? { ok: true }
        : { ok: false, damaged: true, detail: rows.slice(0, 5).join('; ').slice(0, 500) };
    } finally {
      db.close();
    }
  } catch (err) {
    return { ok: false, damaged: isDamageError(err), detail: (err as Error).message };
  }
}

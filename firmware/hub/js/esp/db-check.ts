/**
 * SQLite's quick check of a database file on the ESP32, in place of src/server/backup/check.ts (which uses a worker
 * thread). It runs natively on a task and read-only connection of its own (main/js_sqlite.c), so the hub carries on.
 */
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
  try {
    const out = await __sqlite.check(file);
    if (!Array.isArray(out)) return { ok: false, damaged: isDamageError(out), detail: out.message };
    return out.length === 1 && out[0] === 'ok'
      ? { ok: true }
      : { ok: false, damaged: true, detail: out.slice(0, 5).join('; ').slice(0, 500) };
  } catch (err) {
    return { ok: false, damaged: false, detail: `Couldn't check it: ${(err as Error).message}` };
  }
}

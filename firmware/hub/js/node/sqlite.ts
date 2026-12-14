/**
 * node:sqlite for the hub on the ESP32: the same API, and the same behaviour (../../main/js_sqlite.c), over the same
 * SQLite file format, so a database moves between a Pi and an ESP32 unchanged.
 */

type Params = unknown[];

const notOpen = (): Error => Object.assign(new Error('database is not open'), { code: 'ERR_INVALID_STATE' });

/** node:sqlite's arguments: an optional object of named parameters first, then the anonymous ones. */
function split(args: Params): [object | undefined, unknown[]] {
  const first = args[0];
  if (first !== null && typeof first === 'object' && !ArrayBuffer.isView(first) && !(first instanceof ArrayBuffer)) {
    return [first, args.slice(1)];
  }
  return [undefined, args];
}

export class StatementSync {
  constructor(
    private readonly database: DatabaseSync,
    private readonly handle: object,
    readonly sourceSQL: string,
  ) {}

  private check(): object {
    if (!this.database.isOpen) throw notOpen();
    return this.handle;
  }

  run(...args: Params): { changes: number; lastInsertRowid: number } {
    const [named, anon] = split(args);
    return __sqlite.run(this.check(), named, anon);
  }

  get(...args: Params): Record<string, unknown> | undefined {
    const [named, anon] = split(args);
    return __sqlite.get(this.check(), named, anon);
  }

  all(...args: Params): Record<string, unknown>[] {
    const [named, anon] = split(args);
    return __sqlite.all(this.check(), named, anon);
  }

  *iterate(...args: Params): Generator<Record<string, unknown>, void, undefined> {
    const [named, anon] = split(args);
    const stmt = this.check();
    __sqlite.iterStart(stmt, named, anon);
    let done = false;
    try {
      for (;;) {
        const row = __sqlite.iterNext(stmt);
        if (row === undefined) {
          done = true;
          return;
        }
        yield row;
      }
    } finally {
      if (!done) __sqlite.iterEnd(stmt);
    }
  }

  columns(): { name: string }[] {
    return __sqlite.columns(this.check()).map((name) => ({ name }));
  }
}

export interface DatabaseSyncOptions {
  open?: boolean;
  readOnly?: boolean;
}

export class DatabaseSync {
  private handle: object | null = null;

  constructor(
    private readonly path: string,
    private readonly options: DatabaseSyncOptions = {},
  ) {
    if (options.open !== false) this.open();
  }

  open(): void {
    if (this.handle) throw Object.assign(new Error('database is already open'), { code: 'ERR_INVALID_STATE' });
    this.handle = __sqlite.open(this.path, this.options.readOnly === true);
  }

  get isOpen(): boolean {
    return this.handle !== null;
  }

  /** The underlying handle, for backup(). */
  get native(): object {
    if (!this.handle) throw notOpen();
    return this.handle;
  }

  exec(sql: string): void {
    __sqlite.exec(this.native, sql);
    // On the card a commit is only safe once it's synced (FatFs keeps the rest in memory, unlike Linux, which writes
    // it out within seconds): every commit is, whatever the hub's code asks for.
    if (/synchronous/i.test(sql)) __sqlite.exec(this.native, 'PRAGMA synchronous = FULL');
  }

  prepare(sql: string): StatementSync {
    return new StatementSync(this, __sqlite.prepare(this.native, sql), sql);
  }

  close(): void {
    if (!this.handle) throw notOpen();
    __sqlite.close(this.handle);
    this.handle = null;
  }
}

/**
 * Copies the database into a new file at `path`; resolves with the number of pages copied. A few pages at a time, as
 * Node's does on its thread pool, so the hub answers meanwhile (a whole copy reads the card for half a minute).
 */
export async function backup(db: DatabaseSync, path: string, options: { rate?: number } = {}): Promise<number> {
  const rate = options.rate ?? 16;
  const b = __sqlite.backupStart(db.native, path);
  try {
    while (!__sqlite.backupStep(b, rate)) await new Promise((resolve) => setTimeout(resolve, 0));
  } catch (err) {
    try {
      __sqlite.backupFinish(b);
    } catch {
      // The step's error is the one to report.
    }
    throw err;
  }
  return __sqlite.backupFinish(b);
}

export type SQLInputValue = null | number | bigint | string | ArrayBufferView;
export type SQLOutputValue = null | number | bigint | string | Uint8Array;

export default { DatabaseSync, StatementSync, backup };

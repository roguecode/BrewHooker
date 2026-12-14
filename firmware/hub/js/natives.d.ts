/** What the hub's JavaScript engine (QuickJS on the ESP32) offers natively: see ../main/js_host.c. */
interface RhMemory {
  internalFree: number;
  internalLowest: number;
  psramFree: number;
  psramTotal: number;
  /** Bytes the engine has allocated. */
  engineUsed: number;
  engineObjects: number;
  /** The least the engine's task has had left of its stack, in bytes. */
  stackFree: number;
  /** Free bytes in the engine's own heap. */
  arenaFree: number;
}

interface RhTuning {
  /** New allocations go in the engine's own heap (true) or the system's PSRAM heap. */
  arena?: boolean;
  /** Bytes allocated before the engine looks for cycles to collect. */
  gcThreshold?: number;
}

interface RhNatives {
  /** 0 debug, 1 info, 2 warn, 3 error. */
  log(level: number, text: string): void;
  /** Milliseconds since the hub started, to the microsecond. */
  now(): number;
  /** Calls fn once, after ms. */
  setTimer(ms: number, fn: () => void): number;
  clearTimer(id: number): void;
  memory(): RhMemory;
  gc(): void;
  /** For measuring: changes how the engine allocates; returns the settings now. */
  tune(settings?: RhTuning): Required<RhTuning>;
}

// A global, so `var` (as in lib.dom.d.ts).
// eslint-disable-next-line no-var
declare var __rh: RhNatives;

/** SQLite, behaving as node:sqlite does: see ../main/js_sqlite.c. Handles are opaque. */
interface SqliteNatives {
  open(path: string, readOnly: boolean): object;
  close(db: object): void;
  exec(db: object, sql: string): void;
  prepare(db: object, sql: string): object;
  run(stmt: object, named: object | undefined, anon: unknown[]): { changes: number; lastInsertRowid: number };
  get(stmt: object, named: object | undefined, anon: unknown[]): Record<string, unknown> | undefined;
  all(stmt: object, named: object | undefined, anon: unknown[]): Record<string, unknown>[];
  iterStart(stmt: object, named: object | undefined, anon: unknown[]): void;
  iterNext(stmt: object): Record<string, unknown> | undefined;
  iterEnd(stmt: object): void;
  columns(stmt: object): string[];
  /** Copies the database into a new file; the number of pages copied. */
  backup(db: object, path: string): number;
  version(): string;
}

// eslint-disable-next-line no-var
declare var __sqlite: SqliteNatives;

type Bytes = string | ArrayBuffer | ArrayBufferView;

/** Hashing, random bytes and files on the card: see ../main/js_node.c. File errors are like Node's (code, syscall, path). */
interface NodeNatives {
  hash(algorithm: string, ...chunks: Bytes[]): Uint8Array;
  hmac(algorithm: string, key: Bytes, ...chunks: Bytes[]): Uint8Array;
  random(n: number): Uint8Array;
  /** null when there's nothing there. */
  stat(path: string): { size: number; mtimeMs: number; isDirectory: boolean } | null;
  /** False when the folder was already there. */
  mkdir(path: string): boolean;
  readdir(path: string): string[];
  readFile(path: string): Uint8Array;
  /** Written and synced to the card before it returns. */
  writeFile(path: string, data: Bytes, append: boolean): void;
  rename(from: string, to: string): void;
  unlink(path: string): void;
  rmdir(path: string): void;
  statfs(path: string): { bsize: number; blocks: number; bavail: number; bfree: number };
}

// eslint-disable-next-line no-var
declare var __node: NodeNatives;

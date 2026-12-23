/**
 * The parts of Node's globals the hub's code uses, on top of what the ESP32's engine offers natively (natives.d.ts):
 * console, timers that behave like Node's (unref, refresh...), performance, Buffer and process. Imported first by
 * every entry point.
 */
import { Buffer } from 'buffer';
import { EventEmitter } from 'events';
import { install as installWeb } from './web.js';

/** The hub's data folder on the microSD card (as /var/lib/rapthooker on a Pi). */
export const DATA_DIR = '/sd/rapthooker';

type Fn = (...args: unknown[]) => void;

function inspect(value: unknown, depth = 0, seen = new Set<unknown>()): string {
  if (typeof value === 'string') return depth === 0 ? value : JSON.stringify(value);
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'function') return `[Function ${value.name || 'anonymous'}]`;
    if (typeof value === 'bigint') return `${value}n`;
    return String(value);
  }
  if (value instanceof Error) return value.stack ? `${value.name}: ${value.message}\n${value.stack}` : `${value.name}: ${value.message}`;
  if (seen.has(value)) return '[Circular]';
  if (depth > 3) return Array.isArray(value) ? '[Array]' : '[Object]';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const items = value.slice(0, 50).map((v) => inspect(v, depth + 1, seen));
      if (value.length > 50) items.push(`... ${value.length - 50} more`);
      return `[ ${items.join(', ')} ]`;
    }
    if (value instanceof Map)
      return `Map(${value.size}) { ${[...value]
        .slice(0, 50)
        .map(([k, v]) => `${inspect(k, depth + 1, seen)} => ${inspect(v, depth + 1, seen)}`)
        .join(', ')} }`;
    if (value instanceof Set)
      return `Set(${value.size}) { ${[...value]
        .slice(0, 50)
        .map((v) => inspect(v, depth + 1, seen))
        .join(', ')} }`;
    if (ArrayBuffer.isView(value)) return `${value.constructor.name}(${value.byteLength})`;
    const entries = Object.entries(value).map(
      ([k, v]) => `${/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k)}: ${inspect(v, depth + 1, seen)}`,
    );
    return entries.length ? `{ ${entries.join(', ')} }` : '{}';
  } finally {
    seen.delete(value);
  }
}

/** Node's util.format: %s %d %i %f %j %o %O and %%. */
export function format(...args: unknown[]): string {
  const [first, ...rest] = args;
  if (typeof first !== 'string') return args.map((a) => inspect(a)).join(' ');
  let i = 0;
  const text = first.replace(/%[sdifjoO%]/g, (m) => {
    if (m === '%%') return '%';
    if (i >= rest.length) return m;
    const v = rest[i++];
    switch (m) {
      case '%s':
        return typeof v === 'string' ? v : inspect(v, 1);
      case '%d':
      case '%i':
        return String(m === '%i' ? Math.trunc(Number(v)) : Number(v));
      case '%f':
        return String(Number(v));
      case '%j':
        return JSON.stringify(v);
      default:
        return inspect(v, 1);
    }
  });
  return [text, ...rest.slice(i).map((a) => inspect(a))].join(' ');
}

const logAt =
  (level: number) =>
  (...args: unknown[]): void =>
    __rh.log(level, format(...args));

const consoleShim = {
  debug: logAt(0),
  trace: logAt(0),
  log: logAt(1),
  info: logAt(1),
  warn: logAt(2),
  error: logAt(3),
};

/** Like Node's Timeout: unref/ref (nothing waits for the event loop to empty here), refresh, close. */
class Timeout {
  private id = 0;
  private refed = true;
  private done = false;

  constructor(
    private readonly fn: Fn,
    private readonly ms: number,
    private readonly args: unknown[],
    private readonly repeat: boolean,
  ) {
    this.arm();
  }

  private arm(): void {
    this.id = __rh.setTimer(Math.max(this.repeat ? 1 : 0, this.ms), () => this.fire());
  }

  private fire(): void {
    if (this.done) return;
    // Re-armed first, so an interval keeps going when one call throws (as in Node).
    if (this.repeat) this.arm();
    else this.done = true;
    this.fn(...this.args);
  }

  ref(): this {
    this.refed = true;
    return this;
  }

  unref(): this {
    this.refed = false;
    return this;
  }

  hasRef(): boolean {
    return this.refed;
  }

  refresh(): this {
    if (!this.done) {
      __rh.clearTimer(this.id);
      this.arm();
    }
    return this;
  }

  close(): this {
    this.done = true;
    __rh.clearTimer(this.id);
    return this;
  }

  [Symbol.toPrimitive](): number {
    return this.id;
  }
}

const toMs = (ms: unknown): number => {
  const n = Number(ms);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 2_147_483_647) : 0;
};

function clear(t: unknown): void {
  if (t instanceof Timeout) t.close();
}

const g = globalThis as Record<string, unknown>;
g.console = consoleShim;
g.setTimeout = (fn: Fn, ms?: number, ...args: unknown[]) => new Timeout(fn, toMs(ms), args, false);
g.setInterval = (fn: Fn, ms?: number, ...args: unknown[]) => new Timeout(fn, toMs(ms), args, true);
g.setImmediate = (fn: Fn, ...args: unknown[]) => new Timeout(fn, 0, args, false);
g.clearTimeout = clear;
g.clearInterval = clear;
g.clearImmediate = clear;
if (typeof g.queueMicrotask !== 'function') g.queueMicrotask = (fn: () => void) => void Promise.resolve().then(fn);
const timeOrigin = Date.now() - __rh.now();
g.performance = { now: () => __rh.now(), timeOrigin };
// The buffer package has no base64url, which keys and tokens are made with.
const bufferText = Buffer.prototype.toString;
Buffer.prototype.toString = function (this: Buffer, encoding?: string, start?: number, end?: number): string {
  if (encoding !== 'base64url') return bufferText.call(this, encoding as BufferEncoding, start, end);
  return bufferText.call(this, 'base64', start, end).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
g.Buffer = Buffer;

const hrtime = (prev?: [number, number]): [number, number] => {
  const ns = Math.round(__rh.now() * 1e6);
  let s = Math.floor(ns / 1e9);
  let n = ns % 1e9;
  if (prev) {
    s -= prev[0];
    n -= prev[1];
    if (n < 0) {
      s--;
      n += 1e9;
    }
  }
  return [s, n];
};
hrtime.bigint = (): bigint => BigInt(Math.round(__rh.now() * 1e6));

/** A log line from pino (JSON) as a readable console line: "[svc] message {the rest}". */
function consoleLine(line: string): void {
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(line) as Record<string, unknown>;
  } catch {
    __rh.log(1, line.trimEnd());
    return;
  }
  const { level, time: _time, pid: _pid, hostname: _host, svc, msg, ...rest } = o;
  const n = typeof level === 'number' ? level : 30;
  const extra = Object.keys(rest).length ? ` ${inspect(rest, 1)}` : '';
  __rh.log(n < 30 ? 0 : n < 40 ? 1 : n < 50 ? 2 : 3, `${svc ? `[${String(svc)}] ` : ''}${msg === undefined ? '' : String(msg)}${extra}`);
}

const stdout = {
  write(chunk: string | Uint8Array): boolean {
    const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    for (const line of text.split('\n')) if (line) consoleLine(line);
    return true;
  },
  isTTY: false,
  fd: 1,
};
const stderr = { ...stdout, fd: 2 };

const proc = Object.assign(new EventEmitter(), {
  // Production: when the hub exits, the board restarts it (as systemd or Docker do on a Pi).
  env: { NODE_ENV: 'production' } as Record<string, string | undefined>,
  argv: ['rapthooker', '/rapthooker.js'],
  execArgv: [] as string[],
  // The hub's code picks Linux's ways where there's a choice, and the ESP32's versions of the parts that are
  // Linux-only (Bluetooth, Wi-Fi, USB set-up) go in their place when it's bundled (see build.mjs).
  platform: 'linux',
  arch: 'riscv32',
  version: 'v24.0.0',
  versions: { node: '24.0.0' } as Record<string, string>,
  release: { name: 'rapthooker-esp32' },
  pid: 1,
  ppid: 0,
  exitCode: undefined as number | undefined,
  stdout,
  stderr,
  cwd: () => DATA_DIR,
  uptime: () => __rh.now() / 1000,
  hrtime,
  memoryUsage: () => {
    const m = __rh.memory();
    return { rss: m.engineUsed, heapTotal: m.engineUsed, heapUsed: m.engineUsed, external: 0, arrayBuffers: 0 };
  },
  nextTick: (fn: Fn, ...args: unknown[]) => queueMicrotask(() => fn(...args)),
  emitWarning: (warning: string | Error) => consoleShim.warn(String(warning instanceof Error ? warning.message : warning)),
  // On a Pi the service manager starts the hub again; here the board restarts.
  exit: (code?: number) => {
    consoleShim.warn(`exiting (${code ?? 0}): restarting the board`);
    __node.restart();
  },
  /** Signals to the hub itself, as Node: its handler (a clean shutdown), or exiting when it has none. */
  kill: (pid: number, signal?: string): boolean => signalSelf(pid, signal ?? 'SIGTERM'),
  umask: () => 0o022,
  getuid: () => 0,
  getgid: () => 0,
});
g.process = proc;

function signalSelf(pid: number, signal: string): boolean {
  if (pid !== proc.pid) return false;
  setTimeout(() => {
    if (!proc.emit(signal)) proc.exit(0);
  }, 0);
  return true;
}

__rh.onUnhandledRejection((reason, promise) => {
  if (!proc.emit('unhandledRejection', reason, promise)) consoleShim.error('unhandled promise rejection:', reason);
});

installWeb(g);

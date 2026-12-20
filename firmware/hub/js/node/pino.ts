/**
 * pino for the hub on the ESP32: the same JSON log lines (the app's log viewer reads them through LogBuffer), with
 * child loggers, levels and multistream. On the serial console (process.stdout) they're shown as readable lines.
 */

const LEVELS: Record<string, number> = { trace: 10, debug: 20, info: 30, warn: 40, error: 50, fatal: 60, silent: Infinity };

interface Stream {
  write(line: string): unknown;
}

type Bindings = Record<string, unknown>;

function serializeError(e: Error): Bindings {
  return { type: e.name, message: e.message, stack: e.stack };
}

export interface Logger {
  level: string;
  trace(...args: unknown[]): void;
  debug(...args: unknown[]): void;
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
  fatal(...args: unknown[]): void;
  silent(...args: unknown[]): void;
  child(bindings: Bindings): Logger;
  bindings(): Bindings;
  isLevelEnabled(level: string): boolean;
  flush(): void;
}

function format(template: string, args: unknown[]): string {
  let i = 0;
  const s = template.replace(/%[sdoOj%]/g, (m) => {
    if (m === '%%') return '%';
    if (i >= args.length) return m;
    const v = args[i++];
    return m === '%j' || m === '%o' || m === '%O' ? JSON.stringify(v) : String(v);
  });
  return args.length > i ? `${s} ${args.slice(i).map(String).join(' ')}` : s;
}

function make(state: { level: number; stream: Stream }, bindings: Bindings): Logger {
  const write = (lvl: number, args: unknown[]) => {
    if (lvl < state.level) return;
    let obj: Bindings = {};
    let msg: string | undefined;
    const [first, ...rest] = args;
    if (first instanceof Error) {
      obj = { err: serializeError(first) };
      msg = typeof rest[0] === 'string' ? format(rest[0], rest.slice(1)) : first.message;
    } else if (first !== null && typeof first === 'object') {
      obj = { ...(first as Bindings) };
      if (obj.err instanceof Error) obj.err = serializeError(obj.err);
      if (typeof rest[0] === 'string') msg = format(rest[0], rest.slice(1));
    } else if (first !== undefined) {
      msg = format(String(first), rest);
    }
    const line: Bindings = { level: lvl, time: Date.now(), pid: 1, hostname: 'rapthooker', ...bindings, ...obj };
    if (msg !== undefined) line.msg = msg;
    let text: string;
    try {
      text = JSON.stringify(line);
    } catch {
      text = JSON.stringify({ level: lvl, time: Date.now(), ...bindings, msg: msg ?? '(a log line that could not be shown)' });
    }
    state.stream.write(`${text}\n`);
  };
  const logger: Logger = {
    get level() {
      return Object.entries(LEVELS).find(([, v]) => v === state.level)?.[0] ?? 'info';
    },
    set level(name: string) {
      state.level = LEVELS[name] ?? LEVELS.info!;
    },
    trace: (...a) => write(10, a),
    debug: (...a) => write(20, a),
    info: (...a) => write(30, a),
    warn: (...a) => write(40, a),
    error: (...a) => write(50, a),
    fatal: (...a) => write(60, a),
    silent: () => {},
    child: (more) => make(state, { ...bindings, ...more }),
    bindings: () => ({ ...bindings }),
    isLevelEnabled: (name) => (LEVELS[name] ?? 0) >= state.level,
    flush: () => {},
  };
  return logger;
}

function pino(opts: { level?: string } | Stream = {}, stream?: Stream): Logger {
  const o = 'write' in opts ? {} : opts;
  const s = stream ?? ('write' in opts ? (opts as Stream) : (process.stdout as unknown as Stream));
  return make({ level: LEVELS[o.level ?? 'info'] ?? 30, stream: s }, {});
}

/** Every stream gets each line at or above its level (a stream without one takes info and up, as pino's does). */
pino.multistream = (streams: { level?: string; stream: Stream }[]): Stream => ({
  write(line: string) {
    let lvl = 30;
    try {
      lvl = (JSON.parse(line) as { level?: number }).level ?? 30;
    } catch {}
    for (const s of streams) if (lvl >= (LEVELS[s.level ?? 'info'] ?? 30)) s.stream.write(line);
  },
});

pino.levels = { values: LEVELS };

export default pino;
export { pino };

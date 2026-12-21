/**
 * Node modules for things the ESP32 hub doesn't do, or does differently: running other programs (there are none),
 * node:http servers and requests (the board's web server and HTTP client stand in where the hub needs them), DNS,
 * worker threads and require(). Each fails the way a missing program or service does, which the hub copes with.
 */
import { EventEmitter } from 'events';

const enoent = (what: string): Error =>
  Object.assign(new Error(`spawn ${what} ENOENT`), { code: 'ENOENT', errno: -2, syscall: `spawn ${what}`, path: what });

// ---------------------------------------------------------------- child_process

type ExecCallback = (err: Error | null, stdout: string, stderr: string) => void;

export function execFile(file: string, ...rest: unknown[]): EventEmitter {
  const cb = rest.find((r) => typeof r === 'function') as ExecCallback | undefined;
  const child = new EventEmitter();
  queueMicrotask(() => {
    const err = enoent(file);
    cb?.(err, '', '');
    // As Node's, which listens itself: an 'error' nobody listens for would be thrown.
    if (child.listenerCount('error') > 0) child.emit('error', err);
  });
  return child;
}

export function execFileSync(file: string): never {
  throw enoent(file);
}

export function spawn(file: string): EventEmitter {
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    stdin: { write: () => false, end: () => undefined },
    kill: () => false,
    pid: undefined,
  });
  queueMicrotask(() => child.emit('error', enoent(file)));
  return child;
}

export const exec = execFile;
export const childProcess = { execFile, execFileSync, spawn, exec };

// ---------------------------------------------------------------- http and https servers (requests: fetch.ts)

/** A server that never listens: the hub's own web server is the board's (js/node/fastify.ts). */
export function createServer(): EventEmitter & {
  listen: (...a: unknown[]) => unknown;
  close: (cb?: () => void) => unknown;
  address: () => null;
} {
  const s = new EventEmitter() as EventEmitter & {
    listen: (...a: unknown[]) => unknown;
    close: (cb?: () => void) => unknown;
    address: () => null;
  };
  s.listen = (...a: unknown[]) => {
    const cb = a.find((x) => typeof x === 'function') as (() => void) | undefined;
    queueMicrotask(() => s.emit('error', Object.assign(new Error('listen EADDRINUSE'), { code: 'EADDRINUSE' })));
    void cb;
    return s;
  };
  s.close = (cb?: () => void) => {
    queueMicrotask(() => cb?.());
    return s;
  };
  s.address = () => null;
  return s;
}

// ---------------------------------------------------------------- dns, worker_threads, module

export async function lookup(hostname: string): Promise<never> {
  throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: 'ENOTFOUND', hostname });
}

export const dnsPromises = { lookup };

export class Worker extends EventEmitter {
  constructor() {
    super();
    throw new Error("Worker threads aren't available on the ESP32");
  }
}

export const workerThreads = { Worker, isMainThread: true, parentPort: null, workerData: null };

export function createRequire(): (id: string) => never {
  return (id: string) => {
    throw new Error(`require('${id}') isn't available on the ESP32`);
  };
}

export const moduleApi = { createRequire };

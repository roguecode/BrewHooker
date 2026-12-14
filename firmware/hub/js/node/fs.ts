/** node:fs for the hub on the ESP32: the synchronous calls the hub's code makes, on the microSD card. */
import { Buffer } from 'buffer';
import { join } from './path.js';

type PathLike = string | URL;
type Encoding = 'utf8' | 'utf-8' | 'hex' | 'base64' | 'base64url' | 'latin1' | 'binary';

const str = (p: PathLike): string => (typeof p === 'string' ? p : p.pathname);

function fsError(code: string, syscall: string, path: string, message: string): Error {
  return Object.assign(new Error(`${code}: ${message}, ${syscall} '${path}'`), { code, syscall, path });
}

export class Stats {
  constructor(
    readonly size: number,
    readonly mtimeMs: number,
    private readonly directory: boolean,
  ) {}

  isDirectory(): boolean {
    return this.directory;
  }

  isFile(): boolean {
    return !this.directory;
  }

  isSymbolicLink(): boolean {
    return false;
  }

  get mtime(): Date {
    return new Date(this.mtimeMs);
  }
}

export class Dirent {
  constructor(
    readonly name: string,
    readonly parentPath: string,
    private readonly directory: boolean,
  ) {}

  isDirectory(): boolean {
    return this.directory;
  }

  isFile(): boolean {
    return !this.directory;
  }

  isSymbolicLink(): boolean {
    return false;
  }
}

export function existsSync(p: PathLike): boolean {
  try {
    return __node.stat(str(p)) !== null;
  } catch {
    return false;
  }
}

export function statSync(p: PathLike, opts?: { throwIfNoEntry?: boolean }): Stats {
  const s = __node.stat(str(p));
  if (!s) {
    if (opts?.throwIfNoEntry === false) return undefined as unknown as Stats;
    throw fsError('ENOENT', 'stat', str(p), 'no such file or directory');
  }
  return new Stats(s.size, s.mtimeMs, s.isDirectory);
}

export const lstatSync = statSync;

export function readdirSync(p: PathLike, opts?: { withFileTypes?: boolean } | Encoding): string[] | Dirent[] {
  const dir = str(p);
  const names = __node.readdir(dir);
  if (typeof opts === 'object' && opts?.withFileTypes) {
    return names.map((n) => new Dirent(n, dir, __node.stat(join(dir, n))?.isDirectory ?? false));
  }
  return names;
}

export function readFileSync(p: PathLike, opts?: Encoding | { encoding?: Encoding | null }): Buffer | string {
  const raw = __node.readFile(str(p));
  const buf = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  const encoding = typeof opts === 'string' ? opts : (opts?.encoding ?? undefined);
  return encoding ? buf.toString(encoding) : buf;
}

type WriteOptions = Encoding | { encoding?: Encoding; flag?: string; mode?: number };

function toBytes(data: string | ArrayBufferView, opts?: WriteOptions): string | Uint8Array {
  const encoding = typeof opts === 'string' ? opts : opts?.encoding;
  if (typeof data === 'string') return !encoding || encoding === 'utf8' || encoding === 'utf-8' ? data : Buffer.from(data, encoding);
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

export function writeFileSync(p: PathLike, data: string | ArrayBufferView, opts?: WriteOptions): void {
  const flag = typeof opts === 'object' ? opts.flag : undefined;
  if (flag === 'wx' && existsSync(p)) throw fsError('EEXIST', 'open', str(p), 'file already exists');
  __node.writeFile(str(p), toBytes(data, opts), flag === 'a');
}

export function appendFileSync(p: PathLike, data: string | ArrayBufferView, opts?: WriteOptions): void {
  __node.writeFile(str(p), toBytes(data, opts), true);
}

export function mkdirSync(p: PathLike, opts?: { recursive?: boolean; mode?: number } | number): string | undefined {
  const path = str(p);
  if (typeof opts === 'object' && opts.recursive) {
    const parts = path.split('/').filter(Boolean);
    let at = path.startsWith('/') ? '' : '.';
    let first: string | undefined;
    for (const part of parts) {
      at = `${at}/${part}`;
      const s = __node.stat(at);
      if (s && !s.isDirectory) throw fsError('ENOTDIR', 'mkdir', at, 'not a directory');
      if (!s && __node.mkdir(at)) first ??= at;
    }
    return first;
  }
  if (!__node.mkdir(path)) throw fsError('EEXIST', 'mkdir', path, 'file already exists');
  return undefined;
}

export function rmSync(p: PathLike, opts?: { force?: boolean; recursive?: boolean }): void {
  const path = str(p);
  const s = __node.stat(path);
  if (!s) {
    if (opts?.force) return;
    throw fsError('ENOENT', 'rm', path, 'no such file or directory');
  }
  if (s.isDirectory) {
    if (!opts?.recursive)
      throw Object.assign(new Error(`Path is a directory: rm returned EISDIR (is a directory) ${path}`), { code: 'ERR_FS_EISDIR' });
    for (const name of __node.readdir(path)) rmSync(join(path, name), opts);
    __node.rmdir(path);
  } else {
    __node.unlink(path);
  }
}

export function unlinkSync(p: PathLike): void {
  __node.unlink(str(p));
}

export function rmdirSync(p: PathLike): void {
  __node.rmdir(str(p));
}

export function renameSync(from: PathLike, to: PathLike): void {
  __node.rename(str(from), str(to));
}

export function copyFileSync(from: PathLike, to: PathLike): void {
  __node.writeFile(str(to), __node.readFile(str(from)), false);
}

export function statfsSync(p: PathLike): { bsize: number; blocks: number; bavail: number; bfree: number } {
  return __node.statfs(str(p));
}

export function mkdtempSync(prefix: string): string {
  for (;;) {
    const r = __node.random(6);
    const p = prefix + Array.from(r, (b) => 'abcdefghijklmnopqrstuvwxyz0123456789'[b % 36]).join('');
    if (__node.mkdir(p)) return p;
  }
}

export function realpathSync(p: PathLike): string {
  return str(p);
}

/** Only the names, for the modules that import them; nothing on the ESP32 watches files. */
export const constants = { F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1 };

export function accessSync(p: PathLike): void {
  if (!existsSync(p)) throw fsError('ENOENT', 'access', str(p), 'no such file or directory');
}

export default {
  existsSync,
  statSync,
  lstatSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  appendFileSync,
  mkdirSync,
  rmSync,
  unlinkSync,
  rmdirSync,
  renameSync,
  copyFileSync,
  statfsSync,
  mkdtempSync,
  realpathSync,
  accessSync,
  constants,
  Stats,
  Dirent,
};

/**
 * The web-standard globals the hub's code uses that the ESP32's engine (QuickJS) doesn't have: URL and
 * URLSearchParams, TextEncoder and TextDecoder (UTF-8), EventTarget, AbortController and AbortSignal, structuredClone,
 * atob and btoa. Installed by runtime.ts.
 */

// ---------------------------------------------------------------- URLSearchParams

const FORM_SAFE = /[!'()~]|%20/g;
const formEncode = (s: string): string =>
  encodeURIComponent(s).replace(FORM_SAFE, (c) => (c === '%20' ? '+' : `%${c.charCodeAt(0).toString(16).toUpperCase()}`));

function formDecode(s: string): string {
  const plus = s.replace(/\+/g, ' ');
  try {
    return decodeURIComponent(plus);
  } catch {
    return plus;
  }
}

export class URLSearchParams {
  private list: [string, string][] = [];
  /** Called after every change, by the URL this belongs to. */
  onChange: (() => void) | null = null;

  constructor(init?: string | Record<string, string> | Iterable<[string, string]> | URLSearchParams) {
    if (init === undefined || init === null) return;
    if (typeof init === 'string') {
      this.parse(init);
    } else if (init instanceof URLSearchParams) {
      this.list = init.list.map(([k, v]) => [k, v]);
    } else if (typeof (init as Iterable<[string, string]>)[Symbol.iterator] === 'function') {
      for (const [k, v] of init as Iterable<[string, string]>) this.list.push([String(k), String(v)]);
    } else {
      for (const [k, v] of Object.entries(init)) this.list.push([k, String(v)]);
    }
  }

  /** Replaces everything with what's in a query string (with or without the "?"). */
  parse(query: string): void {
    this.list = [];
    const q = query.startsWith('?') ? query.slice(1) : query;
    for (const part of q.split('&')) {
      if (!part) continue;
      const i = part.indexOf('=');
      this.list.push(i < 0 ? [formDecode(part), ''] : [formDecode(part.slice(0, i)), formDecode(part.slice(i + 1))]);
    }
  }

  private changed(): void {
    this.onChange?.();
  }

  get size(): number {
    return this.list.length;
  }

  append(name: string, value: string): void {
    this.list.push([String(name), String(value)]);
    this.changed();
  }

  delete(name: string, value?: string): void {
    this.list = this.list.filter(([k, v]) => k !== name || (value !== undefined && v !== value));
    this.changed();
  }

  get(name: string): string | null {
    return this.list.find(([k]) => k === name)?.[1] ?? null;
  }

  getAll(name: string): string[] {
    return this.list.filter(([k]) => k === name).map(([, v]) => v);
  }

  has(name: string, value?: string): boolean {
    return this.list.some(([k, v]) => k === name && (value === undefined || v === value));
  }

  set(name: string, value: string): void {
    const i = this.list.findIndex(([k]) => k === name);
    if (i < 0) this.list.push([String(name), String(value)]);
    else {
      this.list[i] = [String(name), String(value)];
      this.list = this.list.filter(([k], j) => k !== name || j === i);
    }
    this.changed();
  }

  sort(): void {
    this.list.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    this.changed();
  }

  forEach(fn: (value: string, key: string, params: URLSearchParams) => void): void {
    for (const [k, v] of this.list) fn(v, k, this);
  }

  *entries(): IterableIterator<[string, string]> {
    for (const [k, v] of this.list) yield [k, v];
  }

  *keys(): IterableIterator<string> {
    for (const [k] of this.list) yield k;
  }

  *values(): IterableIterator<string> {
    for (const [, v] of this.list) yield v;
  }

  [Symbol.iterator](): IterableIterator<[string, string]> {
    return this.entries();
  }

  toString(): string {
    return this.list.map(([k, v]) => `${formEncode(k)}=${formEncode(v)}`).join('&');
  }
}

// ---------------------------------------------------------------- URL

const SPECIAL_PORTS: Record<string, string> = { 'http:': '80', 'https:': '443', 'ws:': '80', 'wss:': '443', 'ftp:': '21' };
const URL_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):(\/\/([^/?#]*))?([^?#]*)(\?[^#]*)?(#.*)?$/;

const invalid = (input: string): TypeError => Object.assign(new TypeError(`Invalid URL: ${input}`), { code: 'ERR_INVALID_URL', input });

// Characters left as they are in a path, a query and a fragment (others are percent-encoded, as browsers do).
const encodePart = (s: string, keep: RegExp): string =>
  Array.from(s, (ch) => (keep.test(ch) || ch === '%' ? ch : encodeURIComponent(ch))).join('');
const PATH_KEEP = /[A-Za-z0-9\-._~!$&'()*+,;=:@/]/;
const QUERY_KEEP = /[A-Za-z0-9\-._~!$&'()*+,;=:@/?]/;

function normalizePath(path: string): string {
  const out: string[] = [];
  const parts = path.split('/');
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]!;
    if (p === '.' || p === '%2e') {
      if (i === parts.length - 1) out.push('');
    } else if (p === '..' || p === '%2e%2e') {
      if (out.length > 1) out.pop();
      if (i === parts.length - 1) out.push('');
    } else {
      out.push(p);
    }
  }
  const r = out.join('/');
  return r.startsWith('/') ? r : `/${r}`;
}

export class URL {
  protocol = '';
  username = '';
  password = '';
  hostname = '';
  private _port = '';
  pathname = '';
  private _search = '';
  hash = '';
  private special = false;
  private hasAuthority = false;
  readonly searchParams: URLSearchParams;

  constructor(input: string | URL, base?: string | URL) {
    const text = String(input).trim();
    this.searchParams = new URLSearchParams();
    this.searchParams.onChange = () => {
      const s = this.searchParams.toString();
      this._search = s ? `?${s}` : '';
    };
    const m = URL_RE.exec(text);
    if (m && (base === undefined || m[2] !== undefined || !SPECIAL_PORTS[`${m[1]!.toLowerCase()}:`])) {
      this.parseAbsolute(text, m);
      return;
    }
    if (base === undefined) throw invalid(text);
    const b = base instanceof URL ? base : new URL(base);
    this.protocol = b.protocol;
    this.special = b.special;
    this.hasAuthority = b.hasAuthority;
    if (text.startsWith('//')) {
      const again = URL_RE.exec(`${b.protocol}${text}`);
      if (!again) throw invalid(text);
      this.parseAbsolute(`${b.protocol}${text}`, again);
      return;
    }
    this.username = b.username;
    this.password = b.password;
    this.hostname = b.hostname;
    this._port = b._port;
    const hashAt = text.indexOf('#');
    const beforeHash = hashAt < 0 ? text : text.slice(0, hashAt);
    this.hash = hashAt < 0 ? '' : `#${encodePart(text.slice(hashAt + 1), QUERY_KEEP)}`;
    const queryAt = beforeHash.indexOf('?');
    const path = queryAt < 0 ? beforeHash : beforeHash.slice(0, queryAt);
    const query = queryAt < 0 ? null : beforeHash.slice(queryAt);
    if (path === '') {
      this.pathname = b.pathname;
      this.setSearch(query ?? b.search);
    } else {
      const joined = path.startsWith('/') ? path : `${b.pathname.slice(0, b.pathname.lastIndexOf('/') + 1)}${path}`;
      this.pathname = normalizePath(encodePart(joined, PATH_KEEP));
      this.setSearch(query ?? '');
    }
  }

  private parseAbsolute(text: string, m: RegExpExecArray): void {
    this.protocol = `${m[1]!.toLowerCase()}:`;
    this.special = this.protocol in SPECIAL_PORTS;
    this.hasAuthority = m[2] !== undefined;
    if (this.hasAuthority) {
      let authority = m[3]!;
      const at = authority.lastIndexOf('@');
      if (at >= 0) {
        const auth = authority.slice(0, at);
        authority = authority.slice(at + 1);
        const colon = auth.indexOf(':');
        this.username = colon < 0 ? auth : auth.slice(0, colon);
        this.password = colon < 0 ? '' : auth.slice(colon + 1);
      }
      let host = authority;
      let port = '';
      if (host.startsWith('[')) {
        const close = host.indexOf(']');
        if (close < 0) throw invalid(text);
        port = host.slice(close + 1).replace(/^:/, '');
        host = host.slice(0, close + 1);
      } else {
        const colon = host.lastIndexOf(':');
        if (colon >= 0) {
          port = host.slice(colon + 1);
          host = host.slice(0, colon);
        }
      }
      if (port && !/^\d+$/.test(port)) throw invalid(text);
      if (port && Number(port) > 65535) throw invalid(text);
      if (this.special && !host) throw invalid(text);
      if (/[\s<>^|]/.test(host)) throw invalid(text);
      this.hostname = this.special ? host.toLowerCase() : host;
      this._port = port && port !== SPECIAL_PORTS[this.protocol] ? String(Number(port)) : '';
    }
    const path = m[4] ?? '';
    this.pathname = this.special ? normalizePath(encodePart(path || '/', PATH_KEEP)) : encodePart(path, PATH_KEEP);
    this.setSearch(m[5] ?? '');
    this.hash = m[6] && m[6] !== '#' ? `#${encodePart(m[6].slice(1), QUERY_KEEP)}` : '';
  }

  private setSearch(query: string): void {
    const q = query === '?' ? '' : query;
    this._search = q ? encodePart(q, QUERY_KEEP) : '';
    const change = this.searchParams.onChange;
    this.searchParams.onChange = null;
    this.searchParams.parse(this._search);
    this.searchParams.onChange = change;
  }

  get search(): string {
    return this._search;
  }

  set search(value: string) {
    this.setSearch(value && !value.startsWith('?') ? `?${value}` : value);
  }

  get port(): string {
    return this._port;
  }

  set port(value: string) {
    const v = String(value);
    this._port = v && v !== SPECIAL_PORTS[this.protocol] ? v : '';
  }

  get host(): string {
    return this._port ? `${this.hostname}:${this._port}` : this.hostname;
  }

  set host(value: string) {
    const colon = value.lastIndexOf(':');
    if (colon > 0 && !value.endsWith(']')) {
      this.hostname = value.slice(0, colon);
      this.port = value.slice(colon + 1);
    } else {
      this.hostname = value;
    }
  }

  get origin(): string {
    return this.special && this.protocol !== 'file:' ? `${this.protocol}//${this.host}` : 'null';
  }

  get href(): string {
    const auth = this.username || this.password ? `${this.username}${this.password ? `:${this.password}` : ''}@` : '';
    const authority = this.hasAuthority ? `//${auth}${this.host}` : '';
    return `${this.protocol}${authority}${this.pathname}${this._search}${this.hash}`;
  }

  toString(): string {
    return this.href;
  }

  toJSON(): string {
    return this.href;
  }

  static canParse(input: string, base?: string): boolean {
    try {
      new URL(input, base);
      return true;
    } catch {
      return false;
    }
  }
}

// ---------------------------------------------------------------- TextEncoder and TextDecoder (UTF-8)

export class TextEncoder {
  readonly encoding = 'utf-8';

  encode(input = ''): Uint8Array {
    const out: number[] = [];
    for (const ch of input) {
      let c = ch.codePointAt(0)!;
      if (c >= 0xd800 && c <= 0xdfff) c = 0xfffd;
      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
      else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
      else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    }
    return new Uint8Array(out);
  }

  encodeInto(input: string, dest: Uint8Array): { read: number; written: number } {
    const bytes = this.encode(input);
    const n = Math.min(bytes.length, dest.length);
    dest.set(bytes.subarray(0, n));
    return { read: input.length, written: n };
  }
}

export class TextDecoder {
  readonly encoding: string;
  readonly fatal: boolean;

  constructor(label = 'utf-8', opts: { fatal?: boolean } = {}) {
    const l = label.toLowerCase();
    if (l !== 'utf-8' && l !== 'utf8' && l !== 'latin1' && l !== 'iso-8859-1')
      throw new RangeError(`The "${label}" encoding is not supported`);
    this.encoding = l === 'utf8' ? 'utf-8' : l;
    this.fatal = opts.fatal === true;
  }

  decode(input?: ArrayBuffer | ArrayBufferView): string {
    if (!input) return '';
    const b = input instanceof ArrayBuffer ? new Uint8Array(input) : new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    if (this.encoding !== 'utf-8') return String.fromCharCode(...b);
    let s = '';
    const chunk: number[] = [];
    const bad = () => {
      if (this.fatal) throw new TypeError('The encoded data was not valid for encoding utf-8');
      return 0xfffd;
    };
    for (let i = 0; i < b.length;) {
      const c = b[i]!;
      let cp: number;
      if (c < 0x80) {
        cp = c;
        i++;
      } else if (c >= 0xc2 && c < 0xe0 && i + 1 < b.length && (b[i + 1]! & 0xc0) === 0x80) {
        cp = ((c & 31) << 6) | (b[i + 1]! & 63);
        i += 2;
      } else if (c >= 0xe0 && c < 0xf0 && i + 2 < b.length && (b[i + 1]! & 0xc0) === 0x80 && (b[i + 2]! & 0xc0) === 0x80) {
        cp = ((c & 15) << 12) | ((b[i + 1]! & 63) << 6) | (b[i + 2]! & 63);
        i += 3;
        if (cp < 0x800 || (cp >= 0xd800 && cp <= 0xdfff)) cp = bad();
      } else if (
        c >= 0xf0 &&
        c < 0xf5 &&
        i + 3 < b.length &&
        (b[i + 1]! & 0xc0) === 0x80 &&
        (b[i + 2]! & 0xc0) === 0x80 &&
        (b[i + 3]! & 0xc0) === 0x80
      ) {
        cp = ((c & 7) << 18) | ((b[i + 1]! & 63) << 12) | ((b[i + 2]! & 63) << 6) | (b[i + 3]! & 63);
        i += 4;
        if (cp < 0x10000 || cp > 0x10ffff) cp = bad();
      } else {
        cp = bad();
        i++;
      }
      if (cp >= 0x10000) {
        cp -= 0x10000;
        chunk.push(0xd800 + (cp >> 10), 0xdc00 + (cp & 1023));
      } else {
        chunk.push(cp);
      }
      if (chunk.length > 8192) {
        s += String.fromCharCode(...chunk);
        chunk.length = 0;
      }
    }
    return s + String.fromCharCode(...chunk);
  }
}

// ---------------------------------------------------------------- EventTarget, AbortController, AbortSignal

type Listener = ((event: Event) => void) | { handleEvent(event: Event): void };

export class Event {
  readonly type: string;
  defaultPrevented = false;
  target: EventTarget | null = null;
  constructor(type: string) {
    this.type = type;
  }
  preventDefault(): void {
    this.defaultPrevented = true;
  }
  stopPropagation(): void {}
  stopImmediatePropagation(): void {}
}

export class EventTarget {
  private readonly listeners = new Map<string, { fn: Listener; once: boolean }[]>();

  addEventListener(type: string, fn: Listener | null, opts?: boolean | { once?: boolean }): void {
    if (!fn) return;
    const list = this.listeners.get(type) ?? [];
    if (list.some((l) => l.fn === fn)) return;
    list.push({ fn, once: typeof opts === 'object' && opts?.once === true });
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, fn: Listener | null): void {
    const list = this.listeners.get(type);
    if (list)
      this.listeners.set(
        type,
        list.filter((l) => l.fn !== fn),
      );
  }

  dispatchEvent(event: Event): boolean {
    event.target = this;
    const handler = (this as unknown as Record<string, unknown>)[`on${event.type}`];
    if (typeof handler === 'function') handler.call(this, event);
    for (const l of [...(this.listeners.get(event.type) ?? [])]) {
      if (l.once) this.removeEventListener(event.type, l.fn);
      if (typeof l.fn === 'function') l.fn.call(this, event);
      else l.fn.handleEvent(event);
    }
    return !event.defaultPrevented;
  }
}

const domError = (message: string, name: string): Error => {
  const D = (globalThis as { DOMException?: new (m: string, n: string) => Error }).DOMException;
  return D ? new D(message, name) : Object.assign(new Error(message), { name });
};

export class AbortSignal extends EventTarget {
  aborted = false;
  reason: unknown = undefined;
  onabort: ((event: Event) => void) | null = null;

  throwIfAborted(): void {
    if (this.aborted) throw this.reason;
  }

  /** @internal */
  _abort(reason: unknown): void {
    if (this.aborted) return;
    this.aborted = true;
    this.reason = reason === undefined ? domError('This operation was aborted', 'AbortError') : reason;
    this.dispatchEvent(new Event('abort'));
  }

  static abort(reason?: unknown): AbortSignal {
    const s = new AbortSignal();
    s._abort(reason);
    return s;
  }

  static timeout(ms: number): AbortSignal {
    const s = new AbortSignal();
    const t = setTimeout(() => s._abort(domError('The operation was aborted due to timeout', 'TimeoutError')), ms) as unknown as {
      unref?: () => void;
    };
    t.unref?.();
    return s;
  }

  static any(signals: AbortSignal[]): AbortSignal {
    const s = new AbortSignal();
    for (const one of signals) {
      if (one.aborted) {
        s._abort(one.reason);
        return s;
      }
    }
    for (const one of signals) one.addEventListener('abort', () => s._abort(one.reason), { once: true });
    return s;
  }
}

export class AbortController {
  readonly signal = new AbortSignal();

  abort(reason?: unknown): void {
    this.signal._abort(reason);
  }
}

// ---------------------------------------------------------------- structuredClone, atob, btoa

export function structuredClone<T>(value: T, seen = new Map<unknown, unknown>()): T {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'function' || typeof value === 'symbol') throw domError(`${String(value)} could not be cloned.`, 'DataCloneError');
    return value;
  }
  if (seen.has(value)) return seen.get(value) as T;
  let out: unknown;
  if (value instanceof Date) out = new Date(value.getTime());
  else if (value instanceof RegExp) out = new RegExp(value.source, value.flags);
  else if (value instanceof ArrayBuffer) out = value.slice(0);
  else if (ArrayBuffer.isView(value)) {
    const C = value.constructor as new (b: ArrayBuffer) => ArrayBufferView;
    out = new C((value.buffer as ArrayBuffer).slice(value.byteOffset, value.byteOffset + value.byteLength));
  } else if (value instanceof Map) {
    const m = new Map();
    seen.set(value, m);
    for (const [k, v] of value) m.set(structuredClone(k, seen), structuredClone(v, seen));
    return m as T;
  } else if (value instanceof Set) {
    const s = new Set();
    seen.set(value, s);
    for (const v of value) s.add(structuredClone(v, seen));
    return s as T;
  } else if (Array.isArray(value)) {
    const a: unknown[] = [];
    seen.set(value, a);
    for (const v of value) a.push(structuredClone(v, seen));
    return a as T;
  } else if (value instanceof Error) {
    out = Object.assign(new Error(value.message), { name: value.name, stack: value.stack });
  } else {
    const o: Record<string, unknown> = {};
    seen.set(value, o);
    for (const [k, v] of Object.entries(value)) o[k] = structuredClone(v, seen);
    return o as T;
  }
  seen.set(value, out);
  return out as T;
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function btoa(data: string): string {
  let out = '';
  for (let i = 0; i < data.length; i += 3) {
    const a = data.charCodeAt(i);
    const b = data.charCodeAt(i + 1);
    const c = data.charCodeAt(i + 2);
    if (a > 255 || b > 255 || c > 255) throw domError('Invalid character', 'InvalidCharacterError');
    out += B64[a >> 2]! + B64[((a & 3) << 4) | ((b || 0) >> 4)]!;
    out += i + 1 < data.length ? B64[((b & 15) << 2) | ((c || 0) >> 6)]! : '=';
    out += i + 2 < data.length ? B64[c & 63]! : '=';
  }
  return out;
}

export function atob(data: string): string {
  const s = String(data)
    .replace(/[\t\n\f\r ]/g, '')
    .replace(/=+$/, '');
  if (/[^A-Za-z0-9+/]/.test(s) || s.length % 4 === 1)
    throw domError('The string to be decoded is not correctly encoded.', 'InvalidCharacterError');
  let out = '';
  let bits = 0;
  let acc = 0;
  for (const ch of s) {
    acc = (acc << 6) | B64.indexOf(ch);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out += String.fromCharCode((acc >> bits) & 255);
    }
  }
  return out;
}

export function install(g: Record<string, unknown>): void {
  const add = (name: string, value: unknown) => {
    if (g[name] === undefined) g[name] = value;
  };
  add('URL', URL);
  add('URLSearchParams', URLSearchParams);
  add('TextEncoder', TextEncoder);
  add('TextDecoder', TextDecoder);
  add('Event', Event);
  add('EventTarget', EventTarget);
  add('AbortController', AbortController);
  add('AbortSignal', AbortSignal);
  add('structuredClone', structuredClone);
  add('atob', atob);
  add('btoa', btoa);
}

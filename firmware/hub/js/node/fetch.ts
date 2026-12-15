/**
 * fetch() and node:http's request for the hub on the ESP32, over the board's HTTP client (../main/js_fetch.c): the
 * parts the hub uses, behaving as Node's do (errors included: fetch fails with "fetch failed" and the network error
 * as its cause, an abort with the signal's reason).
 */
import { Buffer } from 'buffer';
import { Readable, Writable } from 'stream';

const STATUS_TEXT: Record<number, string> = {
  100: 'Continue',
  101: 'Switching Protocols',
  200: 'OK',
  201: 'Created',
  202: 'Accepted',
  203: 'Non-Authoritative Information',
  204: 'No Content',
  205: 'Reset Content',
  206: 'Partial Content',
  301: 'Moved Permanently',
  302: 'Found',
  303: 'See Other',
  304: 'Not Modified',
  307: 'Temporary Redirect',
  308: 'Permanent Redirect',
  400: 'Bad Request',
  401: 'Unauthorized',
  402: 'Payment Required',
  403: 'Forbidden',
  404: 'Not Found',
  405: 'Method Not Allowed',
  406: 'Not Acceptable',
  408: 'Request Timeout',
  409: 'Conflict',
  410: 'Gone',
  411: 'Length Required',
  412: 'Precondition Failed',
  413: 'Payload Too Large',
  414: 'URI Too Long',
  415: 'Unsupported Media Type',
  416: 'Range Not Satisfiable',
  418: "I'm a Teapot",
  422: 'Unprocessable Entity',
  425: 'Too Early',
  426: 'Upgrade Required',
  428: 'Precondition Required',
  429: 'Too Many Requests',
  431: 'Request Header Fields Too Large',
  500: 'Internal Server Error',
  501: 'Not Implemented',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
  504: 'Gateway Timeout',
  505: 'HTTP Version Not Supported',
};

/** Each request has a task with its stack in the internal RAM: a few at a time, the rest wait their turn. */
const MAX_AT_ONCE = 4;
let running = 0;
const waiting: (() => void)[] = [];

async function slot(): Promise<() => void> {
  while (running >= MAX_AT_ONCE) await new Promise<void>((r) => waiting.push(r));
  running++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    running--;
    waiting.shift()?.();
  };
}

/** The most a fetch() response may be: it's read into memory. */
const MAX_BODY = 8 * 1024 * 1024;

// ---------------------------------------------------------------- Headers

type HeadersInit = Headers | [string, string][] | Record<string, string | readonly string[] | undefined>;

export class Headers {
  private readonly map = new Map<string, { name: string; values: string[] }>();

  constructor(init?: HeadersInit) {
    if (!init) return;
    if (init instanceof Headers) for (const [k, v] of init) this.append(k, v);
    else if (Array.isArray(init)) for (const [k, v] of init) this.append(k, v);
    else
      for (const [k, v] of Object.entries(init)) {
        if (v === undefined) continue;
        if (Array.isArray(v)) for (const x of v) this.append(k, String(x));
        else this.append(k, String(v));
      }
  }

  append(name: string, value: string): void {
    const key = name.toLowerCase();
    const had = this.map.get(key);
    if (had) had.values.push(String(value).trim());
    else this.map.set(key, { name: key, values: [String(value).trim()] });
  }

  set(name: string, value: string): void {
    this.map.set(name.toLowerCase(), { name: name.toLowerCase(), values: [String(value).trim()] });
  }

  get(name: string): string | null {
    return this.map.get(name.toLowerCase())?.values.join(', ') ?? null;
  }

  getSetCookie(): string[] {
    return [...(this.map.get('set-cookie')?.values ?? [])];
  }

  has(name: string): boolean {
    return this.map.has(name.toLowerCase());
  }

  delete(name: string): void {
    this.map.delete(name.toLowerCase());
  }

  forEach(fn: (value: string, name: string, headers: Headers) => void): void {
    for (const [k, v] of this) fn(v, k, this);
  }

  *entries(): IterableIterator<[string, string]> {
    for (const key of [...this.map.keys()].sort()) yield [key, this.get(key)!];
  }

  *keys(): IterableIterator<string> {
    for (const [k] of this.entries()) yield k;
  }

  *values(): IterableIterator<string> {
    for (const [, v] of this.entries()) yield v;
  }

  [Symbol.iterator](): IterableIterator<[string, string]> {
    return this.entries();
  }
}

// ---------------------------------------------------------------- Response

type BodyInit = string | ArrayBuffer | ArrayBufferView | URLSearchParams | null | undefined;

function bodyBytes(body: BodyInit): { bytes: Uint8Array | null; type: string | null } {
  if (body === null || body === undefined) return { bytes: null, type: null };
  if (typeof body === 'string') return { bytes: Buffer.from(body, 'utf8'), type: 'text/plain;charset=UTF-8' };
  if (body instanceof URLSearchParams)
    return { bytes: Buffer.from(body.toString(), 'utf8'), type: 'application/x-www-form-urlencoded;charset=UTF-8' };
  if (body instanceof ArrayBuffer) return { bytes: new Uint8Array(body), type: null };
  if (ArrayBuffer.isView(body)) return { bytes: new Uint8Array(body.buffer, body.byteOffset, body.byteLength), type: null };
  return { bytes: Buffer.from(String(body), 'utf8'), type: 'text/plain;charset=UTF-8' };
}

export class Response {
  readonly status: number;
  readonly statusText: string;
  readonly headers: Headers;
  readonly url: string;
  readonly redirected: boolean;
  readonly type = 'basic';
  private used = false;
  private readonly data: Uint8Array;

  constructor(
    body?: BodyInit,
    init: { status?: number; statusText?: string; headers?: HeadersInit; url?: string; redirected?: boolean } = {},
  ) {
    const { bytes, type } = bodyBytes(body);
    this.data = bytes ?? new Uint8Array(0);
    this.status = init.status ?? 200;
    this.statusText = init.statusText ?? '';
    this.headers = new Headers(init.headers);
    if (type && !this.headers.has('content-type')) this.headers.set('content-type', type);
    this.url = init.url ?? '';
    this.redirected = init.redirected ?? false;
  }

  get ok(): boolean {
    return this.status >= 200 && this.status < 300;
  }

  get bodyUsed(): boolean {
    return this.used;
  }

  private take(): Uint8Array {
    if (this.used) throw new TypeError('Body is unusable: Body has already been read');
    this.used = true;
    return this.data;
  }

  async bytes(): Promise<Uint8Array> {
    return new Uint8Array(this.take());
  }

  async arrayBuffer(): Promise<ArrayBuffer> {
    const b = this.take();
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
  }

  async text(): Promise<string> {
    return Buffer.from(this.take()).toString('utf8');
  }

  async json(): Promise<unknown> {
    return JSON.parse(await this.text());
  }

  clone(): Response {
    if (this.used) throw new TypeError('Response.clone: Body has already been consumed.');
    return new Response(this.data, {
      status: this.status,
      statusText: this.statusText,
      headers: this.headers,
      url: this.url,
      redirected: this.redirected,
    });
  }

  static json(data: unknown, init: { status?: number; headers?: HeadersInit } = {}): Response {
    const headers = new Headers(init.headers);
    if (!headers.has('content-type')) headers.set('content-type', 'application/json');
    return new Response(JSON.stringify(data), { ...init, headers });
  }
}

// ---------------------------------------------------------------- fetch

interface FetchInit {
  method?: string;
  headers?: HeadersInit;
  body?: BodyInit;
  redirect?: 'follow' | 'manual' | 'error';
  signal?: AbortSignal | null;
}

const fetchFailed = (cause: unknown): TypeError => Object.assign(new TypeError('fetch failed'), { cause });

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? Object.assign(new Error('This operation was aborted'), { name: 'AbortError', code: 20 });
}

/** One request and its whole response, without following redirects. */
async function exchange(
  url: URL,
  method: string,
  headers: Headers,
  body: Uint8Array | null,
  signal: AbortSignal | null | undefined,
): Promise<{ status: number; headers: [string, string][]; body: Uint8Array }> {
  const release = await slot();
  let handle: object | null = null;
  const stop = () => {
    if (handle) __fetch.close(handle);
    handle = null;
  };
  try {
    if (signal?.aborted) throw abortReason(signal);
    const list: [string, string][] = [];
    for (const [k, v] of headers) list.push([k, v]);
    handle = __fetch.request({ method, url: url.href, headers: list, length: body ? body.length : 0, timeout: 30_000 });
    const work = (async () => {
      if (body && body.length) await __fetch.write(handle!, body);
      const head = await __fetch.response(handle!);
      const data = method === 'HEAD' ? new Uint8Array(0) : ((await __fetch.read(handle!, MAX_BODY, true)) as Uint8Array);
      return { status: head.status, headers: head.headers, body: data };
    })();
    if (!signal) return await work;
    return await new Promise((resolve, reject) => {
      const onAbort = () => {
        stop();
        reject(abortReason(signal));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
    });
  } catch (err) {
    const e = err as { code?: unknown; name?: string };
    if (signal?.aborted && err === signal.reason) throw err;
    if (e?.name === 'AbortError' || e?.name === 'TimeoutError') throw err;
    throw fetchFailed(err);
  } finally {
    stop();
    release();
  }
}

export async function fetch(input: string | URL | { url: string }, init: FetchInit = {}): Promise<Response> {
  let url: URL;
  try {
    url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  } catch {
    throw new TypeError(`Failed to parse URL from ${String(input)}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw fetchFailed(new Error('unknown scheme'));
  let method = (init.method ?? 'GET').toUpperCase();
  const headers = new Headers(init.headers);
  const init0 = bodyBytes(init.body);
  let body = init0.bytes;
  const type = init0.type;
  if (body && (method === 'GET' || method === 'HEAD')) throw new TypeError('Request with GET/HEAD method cannot have body.');
  if (type && !headers.has('content-type')) headers.set('content-type', type);
  if (!headers.has('accept')) headers.set('accept', '*/*');
  const redirect = init.redirect ?? 'follow';
  let redirected = false;
  for (let hops = 0; ; hops++) {
    const res = await exchange(url, method, headers, body, init.signal);
    const location = res.headers.find(([k]) => k.toLowerCase() === 'location')?.[1];
    if (redirect !== 'manual' && location && [301, 302, 303, 307, 308].includes(res.status)) {
      if (redirect === 'error') throw fetchFailed(new Error('unexpected redirect'));
      if (hops >= 20) throw fetchFailed(new Error('redirect count exceeded'));
      const next = new URL(location, url);
      if (next.origin !== url.origin) headers.delete('authorization');
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
        if (method !== 'HEAD') method = 'GET';
        body = null;
        headers.delete('content-type');
        headers.delete('content-length');
      }
      url = next;
      redirected = true;
      continue;
    }
    return new Response(res.body, {
      status: res.status,
      statusText: STATUS_TEXT[res.status] ?? '',
      headers: res.headers,
      url: url.href,
      redirected,
    });
  }
}

// ---------------------------------------------------------------- node:http request

type OutgoingHeaders = Record<string, string | number | readonly string[] | undefined>;

interface RequestOptions {
  protocol?: string;
  host?: string;
  hostname?: string;
  port?: number | string;
  path?: string;
  method?: string;
  headers?: OutgoingHeaders;
  timeout?: number;
}

export class IncomingMessage extends Readable {
  readonly statusCode: number;
  readonly statusMessage: string;
  readonly headers: Record<string, string | string[]> = {};
  readonly rawHeaders: string[] = [];
  readonly httpVersion = '1.1';
  private ended = false;

  constructor(
    private readonly handle: object,
    head: { status: number; headers: [string, string][] },
    private readonly done: () => void,
  ) {
    super();
    this.statusCode = head.status;
    this.statusMessage = STATUS_TEXT[head.status] ?? '';
    for (const [name, value] of head.headers) {
      this.rawHeaders.push(name, value);
      const key = name.toLowerCase();
      const had = this.headers[key];
      if (key === 'set-cookie') this.headers[key] = [...((had as string[] | undefined) ?? []), value];
      else this.headers[key] = had === undefined ? value : `${had as string}, ${value}`;
    }
  }

  override _read(): void {
    if (this.ended) return;
    __fetch.read(this.handle, 16 * 1024, false).then(
      (chunk) => {
        const bytes = chunk as Uint8Array;
        if (bytes.length) this.push(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
        else {
          this.ended = true;
          this.done();
          this.push(null);
        }
      },
      (err: Error) => {
        this.done();
        this.destroy(err);
      },
    );
  }

  override _destroy(err: Error | null, cb: (err?: Error | null) => void): void {
    this.done();
    cb(err);
  }

  setTimeout(): this {
    return this;
  }
}

export class ClientRequest extends Writable {
  private handle: object | null = null;
  private release: (() => void) | null = null;
  private readonly started: Promise<void>;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private timeoutMs = 0;
  private readonly outgoing: Record<string, string> = {};
  readonly method: string;
  readonly path: string;

  constructor(
    private readonly url: URL,
    opts: RequestOptions,
    onResponse?: (res: IncomingMessage) => void,
  ) {
    // Not when the body has gone (a Writable's way): the response still needs the connection. Closed after it instead.
    super({ autoDestroy: false });
    this.method = (opts.method ?? 'GET').toUpperCase();
    this.path = opts.path ?? '/';
    for (const [k, v] of Object.entries(opts.headers ?? {})) if (v !== undefined) this.setHeader(k, v);
    if (onResponse) this.once('response', onResponse);
    if (opts.timeout) this.setTimeout(opts.timeout);
    // A slot first, as fetch() does; the connection when the body starts (headers can change until then).
    this.started = slot().then((release) => {
      if (this.destroyed) release();
      else this.release = release;
    });
  }

  setHeader(name: string, value: string | number | readonly string[]): this {
    this.outgoing[name.toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value);
    return this;
  }

  getHeader(name: string): string | undefined {
    return this.outgoing[name.toLowerCase()];
  }

  removeHeader(name: string): void {
    delete this.outgoing[name.toLowerCase()];
  }

  /** As Node's (the socket's idle timeout): 'timeout' when nothing has happened for `ms`, the caller decides what then. */
  setTimeout(ms: number, cb?: () => void): this {
    if (cb) this.on('timeout', cb);
    this.timeoutMs = ms;
    this.touch();
    return this;
  }

  /** Something happened: the idle timeout starts again. */
  private touch(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = this.timeoutMs > 0 ? setTimeout(() => this.emit('timeout'), this.timeoutMs) : null;
  }

  /** Connects, with the body's length: its Content-Length, or none (a body in chunks) unless there's no body. */
  private open(hasBody: boolean): object {
    if (!this.handle) {
      const length = this.outgoing['content-length'];
      this.handle = __fetch.request({
        method: this.method,
        url: this.url.href,
        headers: Object.entries(this.outgoing),
        length: length !== undefined ? Number(length) : hasBody ? -1 : 0,
        timeout: 30_000,
      });
    }
    return this.handle;
  }

  override _write(chunk: Uint8Array | string, _enc: string, cb: (err?: Error | null) => void): void {
    this.started
      .then(() => __fetch.write(this.open(true), chunk))
      .then(() => {
        this.touch();
        cb();
      }, cb);
  }

  override _final(cb: (err?: Error | null) => void): void {
    this.started
      .then(() => {
        const handle = this.open(false);
        cb();
        return __fetch.response(handle).then((head) => {
          this.timeoutMs = 0;
          if (this.timer) clearTimeout(this.timer);
          this.timer = null;
          // The response has the connection from now on, and closes it when it's read or dropped.
          this.handle = null;
          let closed = false;
          const res = new IncomingMessage(handle, head, () => {
            if (closed) return;
            closed = true;
            __fetch.close(handle);
            this.finishUp();
            // As Node's: the request closes once its response has.
            this.destroy();
          });
          this.emit('response', res);
        });
      })
      .catch((err: Error) => this.destroy(err));
  }

  private finishUp(): void {
    this.release?.();
    this.release = null;
  }

  override _destroy(err: Error | null, cb: (err?: Error | null) => void): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.handle) __fetch.close(this.handle);
    this.handle = null;
    this.finishUp();
    cb(err);
  }

  abort(): void {
    this.destroy();
  }
}

/** node:http's request(options or URL, callback) and https's, which differ only in the default protocol. */
export function requestFor(protocol: 'http:' | 'https:') {
  return (a: string | URL | RequestOptions, b?: RequestOptions | ((res: IncomingMessage) => void), c?: (res: IncomingMessage) => void) => {
    const base = typeof a === 'string' || a instanceof URL ? new URL(String(a)) : null;
    const opts: RequestOptions = { ...(typeof b === 'object' ? b : {}), ...(base ? {} : (a as RequestOptions)) };
    const cb = typeof b === 'function' ? b : c;
    const proto = base?.protocol ?? opts.protocol ?? protocol;
    const host = base?.hostname ?? opts.hostname ?? opts.host ?? 'localhost';
    const port = base?.port || opts.port;
    const url = new URL(`${proto}//${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}${port ? `:${port}` : ''}`);
    const path = base ? `${base.pathname}${base.search}` : (opts.path ?? '/');
    const req = new ClientRequest(new URL(path, url), { ...opts, path }, cb);
    return req;
  };
}

export const request = requestFor('http:');
export const httpsRequest = requestFor('https:');

export function get(...args: Parameters<typeof request>): ClientRequest {
  const req = request(...args);
  req.end();
  return req;
}

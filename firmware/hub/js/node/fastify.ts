/**
 * Fastify for the hub on the ESP32: the parts of its API the hub's server and routes use (src/server/server.ts and
 * routes/), on the board's web server (../../main/js_http.c), with @fastify/cookie, @fastify/websocket and
 * @fastify/static folded in. The routes run unchanged: same paths, hooks, errors and replies as on a Pi.
 */
import { EventEmitter } from 'events';
import { Buffer } from 'buffer';
import { Readable } from 'stream';
import { createHmac, randomBytes, timingSafeEqual } from './crypto.js';
import { rmSync } from './fs.js';

type Handler = (req: Request, reply: Reply) => unknown;
type WsHandler = (socket: WebSocketLike, req: Request) => unknown;
type Parser = {
  asBuffer: boolean;
  limit?: number;
  fn: (req: Request, payload: unknown, done: (err: Error | null, body?: unknown) => void) => unknown;
};

/** The default body limit, as Fastify's. */
const BODY_LIMIT = 1024 * 1024;
/** Bodies bigger than this go to a file on the card (an upload) rather than memory. */
const MEMORY_BODY = 256 * 1024;
const UPLOAD_DIR = '/sd/tmp';

const STATUS: Record<number, string> = {
  200: 'OK',
  201: 'Created',
  202: 'Accepted',
  204: 'No Content',
  206: 'Partial Content',
  301: 'Moved Permanently',
  302: 'Found',
  304: 'Not Modified',
  307: 'Temporary Redirect',
  308: 'Permanent Redirect',
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  405: 'Method Not Allowed',
  408: 'Request Timeout',
  409: 'Conflict',
  410: 'Gone',
  411: 'Length Required',
  412: 'Precondition Failed',
  413: 'Payload Too Large',
  415: 'Unsupported Media Type',
  416: 'Range Not Satisfiable',
  422: 'Unprocessable Entity',
  423: 'Locked',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  501: 'Not Implemented',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
  504: 'Gateway Timeout',
  507: 'Insufficient Storage',
};

function httpError(statusCode: number, code: string, message: string): Error & { statusCode: number; code: string } {
  return Object.assign(new Error(message), { statusCode, code });
}

// ---------------------------------------------------------------- query strings and cookies

function parseQuery(qs: string): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = Object.create(null);
  for (const [k, v] of new URLSearchParams(qs)) {
    const had = out[k];
    if (had === undefined) out[k] = v;
    else if (Array.isArray(had)) had.push(v);
    else out[k] = [had, v];
  }
  return out;
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const name = part.slice(0, i).trim();
    let value = part.slice(i + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    if (!(name in out)) {
      try {
        out[name] = decodeURIComponent(value);
      } catch {
        out[name] = value;
      }
    }
  }
  return out;
}

export interface CookieOptions {
  domain?: string;
  expires?: Date;
  httpOnly?: boolean;
  maxAge?: number;
  path?: string;
  sameSite?: boolean | 'lax' | 'strict' | 'none';
  secure?: boolean;
  signed?: boolean;
}

function serializeCookie(name: string, value: string, o: CookieOptions): string {
  let s = `${name}=${encodeURIComponent(value)}`;
  if (o.maxAge !== undefined) s += `; Max-Age=${Math.floor(o.maxAge)}`;
  if (o.domain) s += `; Domain=${o.domain}`;
  if (o.path) s += `; Path=${o.path}`;
  if (o.expires) s += `; Expires=${o.expires.toUTCString()}`;
  if (o.httpOnly) s += '; HttpOnly';
  if (o.secure) s += '; Secure';
  if (o.sameSite) {
    const v = o.sameSite === true ? 'Strict' : `${o.sameSite[0]!.toUpperCase()}${o.sameSite.slice(1)}`;
    s += `; SameSite=${v}`;
  }
  return s;
}

/** @fastify/cookie's signature (cookie-signature): value.base64(HMAC-SHA256(value)), without padding. */
const signCookie = (value: string, secret: string): string =>
  `${value}.${createHmac('sha256', secret).update(value).digest('base64').replace(/=+$/, '')}`;

function unsignCookie(signed: string, secret: string): { valid: boolean; renew: boolean; value: string | null } {
  const i = signed.lastIndexOf('.');
  if (i < 0) return { valid: false, renew: false, value: null };
  const value = signed.slice(0, i);
  const expected = Buffer.from(signCookie(value, secret));
  const given = Buffer.from(signed);
  const valid = expected.length === given.length && timingSafeEqual(expected, given);
  return { valid, renew: false, value: valid ? value : null };
}

// ---------------------------------------------------------------- requests and replies

interface Incoming {
  method: string;
  url: string;
  ip: string;
  length: number;
  fd: number;
  headers: Record<string, string>;
}

export interface InjectResult {
  statusCode: number;
  body: string;
  json<T>(): T;
}

/** Requests from the hub itself (inject), by their stand-in handle: where their answer goes. */
const INJECTED = new WeakMap<object, (r: InjectResult) => void>();

export class Request {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string | undefined>;
  readonly query: Record<string, string | string[]>;
  params: Record<string, string> = {};
  body: unknown = undefined;
  readonly ip: string;
  readonly protocol = 'http';
  readonly socket: { remoteAddress: string };
  readonly cookies: Record<string, string>;
  readonly log: Logger;
  routeOptions: { url: string; method: string; config: Record<string, unknown> } = { url: '', method: '', config: {} };
  [key: string]: unknown;

  constructor(
    info: Incoming,
    private readonly app: Instance,
  ) {
    this.method = info.method;
    this.url = info.url;
    this.headers = info.headers;
    this.ip = info.ip;
    this.socket = { remoteAddress: info.ip };
    const q = info.url.indexOf('?');
    this.query = parseQuery(q < 0 ? '' : info.url.slice(q + 1));
    this.cookies = parseCookies(info.headers.cookie);
    this.log = app.log;
  }

  get hostname(): string {
    return String(this.headers.host ?? '').replace(/:\d+$/, '');
  }

  unsignCookie(value: string): { valid: boolean; renew: boolean; value: string | null } {
    return unsignCookie(value, this.app.root.cookieSecret ?? '');
  }
}

export class Reply {
  statusCode = 200;
  sent = false;
  private readonly headerList: [string, string][] = [];
  private done: Promise<void> | null = null;

  constructor(
    private readonly handle: object,
    readonly request: Request,
    private readonly app: Instance,
  ) {}

  code(status: number): this {
    this.statusCode = status;
    return this;
  }

  status(status: number): this {
    return this.code(status);
  }

  header(name: string, value: unknown): this {
    const lower = name.toLowerCase();
    if (lower !== 'set-cookie') {
      const i = this.headerList.findIndex(([k]) => k.toLowerCase() === lower);
      if (i >= 0) this.headerList.splice(i, 1);
    }
    this.headerList.push([name, String(value)]);
    return this;
  }

  headers(values: Record<string, unknown>): this {
    for (const [k, v] of Object.entries(values)) this.header(k, v);
    return this;
  }

  getHeader(name: string): string | undefined {
    return this.headerList.find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];
  }

  hasHeader(name: string): boolean {
    return this.getHeader(name) !== undefined;
  }

  removeHeader(name: string): this {
    const lower = name.toLowerCase();
    for (let i = this.headerList.length - 1; i >= 0; i--) if (this.headerList[i]![0].toLowerCase() === lower) this.headerList.splice(i, 1);
    return this;
  }

  type(contentType: string): this {
    return this.header('Content-Type', contentType);
  }

  setCookie(name: string, value: string, opts: CookieOptions = {}): this {
    const secret = this.app.root.cookieSecret;
    const v = opts.signed && secret ? signCookie(value, secret) : value;
    return this.header('Set-Cookie', serializeCookie(name, v, opts));
  }

  clearCookie(name: string, opts: CookieOptions = {}): this {
    return this.setCookie(name, '', { ...opts, signed: false, expires: new Date(1), maxAge: 0 });
  }

  redirect(url: string, code = 302): this {
    return this.code(code).header('Location', url).send('');
  }

  sendFile(): this {
    // The board's web server serves the web app itself; nothing reaches here for it.
    return this.code(404).send({ error: 'Not found' });
  }

  /** Waits for the response to have gone (or failed). */
  get finished(): Promise<void> {
    return this.done ?? Promise.resolve();
  }

  send(payload?: unknown): this {
    if (this.sent) {
      this.app.log.warn({ url: this.request.url }, 'reply was already sent');
      return this;
    }
    this.sent = true;
    this.done = this.transmit(payload).catch((err: Error) => {
      this.app.log.debug({ url: this.request.url, err: err.message }, 'the response could not be sent');
    });
    return this;
  }

  private statusLine(): string {
    return `${this.statusCode} ${STATUS[this.statusCode] ?? 'Unknown'}`;
  }

  private async transmit(payload: unknown): Promise<void> {
    const capture = INJECTED.get(this.handle);
    if (capture) {
      let body = '';
      if (isStream(payload)) {
        for await (const chunk of payload as AsyncIterable<unknown>)
          body += typeof chunk === 'string' ? chunk : new TextDecoder().decode(toBytes(chunk));
      } else if (typeof payload === 'string') body = payload;
      else if (payload !== undefined && payload !== null)
        body = payload instanceof Uint8Array ? new TextDecoder().decode(payload) : JSON.stringify(payload);
      capture({ statusCode: this.statusCode, body, json: () => JSON.parse(body) as never });
      return;
    }
    // A HEAD has the GET's head and no body: one sent anyway would be read as the start of the next answer.
    if (this.request.method === 'HEAD') {
      if (isStream(payload)) (payload as { destroy?: () => void }).destroy?.();
      payload = '';
    }
    if (isStream(payload)) {
      if (!this.hasHeader('content-type')) this.type('application/octet-stream');
      __http.head(this.handle, this.statusLine(), this.headerList);
      try {
        for await (const chunk of payload as AsyncIterable<unknown>) {
          const bytes = typeof chunk === 'string' ? chunk : toBytes(chunk);
          if (bytes.length) await __http.chunk(this.handle, bytes);
        }
      } catch (err) {
        // Cut short (a read error half-way through a backup, say): without its last chunk, so the client sees it
        // failed rather than taking what came for the whole file.
        await __http.abort(this.handle);
        throw err;
      }
      await __http.end(this.handle);
      return;
    }
    let body: string | Uint8Array;
    if (payload === undefined || payload === null) {
      body = '';
    } else if (typeof payload === 'string') {
      if (!this.hasHeader('content-type')) this.type('text/plain; charset=utf-8');
      body = payload;
    } else if (payload instanceof Uint8Array || ArrayBuffer.isView(payload) || payload instanceof ArrayBuffer) {
      if (!this.hasHeader('content-type')) this.type('application/octet-stream');
      body = toBytes(payload);
    } else {
      if (!this.hasHeader('content-type')) this.type('application/json; charset=utf-8');
      body = JSON.stringify(payload);
    }
    __http.head(this.handle, this.statusLine(), this.headerList);
    await __http.send(this.handle, body);
  }
}

function toBytes(v: unknown): Uint8Array {
  if (v instanceof Uint8Array) return v;
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  return new TextEncoder().encode(String(v));
}

function isStream(v: unknown): boolean {
  return (
    v !== null &&
    typeof v === 'object' &&
    (typeof (v as { pipe?: unknown }).pipe === 'function' || typeof (v as AsyncIterable<unknown>)[Symbol.asyncIterator] === 'function') &&
    !(v instanceof Uint8Array)
  );
}

// ---------------------------------------------------------------- WebSockets (/api/live)

interface WebSocketLike extends EventEmitter {
  readonly OPEN: number;
  readyState: number;
  send(data: string): void;
  close(): void;
}

class Socket extends EventEmitter implements WebSocketLike {
  static readonly OPEN = 1;
  readonly OPEN = 1;
  readonly CLOSED = 3;
  readyState = 1;

  constructor(private readonly fd: number) {
    super();
  }

  send(data: string): void {
    if (this.readyState !== 1) return;
    if (!__http.wsSend(this.fd, String(data))) this.closed();
  }

  close(): void {
    if (this.readyState !== 1) return;
    __http.wsClose(this.fd);
  }

  closed(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close');
  }
}

// ---------------------------------------------------------------- routes

interface RouteOptions {
  preHandler?: Handler | Handler[];
  bodyLimit?: number;
  websocket?: boolean;
  config?: Record<string, unknown>;
}

interface Route {
  method: string;
  url: string;
  re: RegExp | null;
  keys: string[];
  staticChars: number;
  handler: Handler | WsHandler;
  options: RouteOptions;
  scope: Instance;
}

function compile(path: string): { re: RegExp | null; keys: string[]; staticChars: number } {
  if (!path.includes(':') && !path.includes('*')) return { re: null, keys: [], staticChars: path.length };
  const keys: string[] = [];
  let staticChars = 0;
  const pattern = path
    .split(/(:[A-Za-z_][A-Za-z0-9_]*|\*)/)
    .map((part) => {
      if (part === '*') {
        keys.push('*');
        return '(.*)';
      }
      if (part.startsWith(':')) {
        keys.push(part.slice(1));
        return '([^/]+?)';
      }
      staticChars += part.length;
      return part.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('');
  return { re: new RegExp(`^${pattern}$`), keys, staticChars };
}

export interface Logger {
  trace(...a: unknown[]): void;
  debug(...a: unknown[]): void;
  info(...a: unknown[]): void;
  warn(...a: unknown[]): void;
  error(...a: unknown[]): void;
  fatal(...a: unknown[]): void;
  child(bindings: Record<string, unknown>): Logger;
}

const silent: Logger = {
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
  fatal() {},
  child: () => silent,
};

type Hook = (req: Request, reply: Reply) => unknown;
type Plugin = (instance: Instance, opts: Record<string, unknown>, done?: (err?: Error) => void) => unknown;

class Root {
  routes: Route[] = [];
  statics = new Map<string, Route>();
  cookieSecret: string | null = null;
  onClose: (() => unknown)[] = [];
  errorHandler: ((err: Error & { statusCode?: number }, req: Request, reply: Reply) => unknown) | null = null;
  notFound: Handler | null = null;
  sockets = new Map<number, Socket>();
  pending: Promise<unknown>[] = [];
}

export class Instance {
  readonly root: Root;
  private readonly parent: Instance | null;
  private readonly hooks: { onRequest: Hook[]; preHandler: Hook[] } = { onRequest: [], preHandler: [] };
  private readonly parsers = new Map<string, Parser>();
  log: Logger;
  [key: string]: unknown;

  constructor(root: Root | null, parent: Instance | null, log: Logger) {
    this.root = root ?? new Root();
    this.parent = parent;
    this.log = log;
  }

  // Routes

  route(o: { method: string | string[]; url: string; handler: Handler; [k: string]: unknown }): this {
    for (const m of Array.isArray(o.method) ? o.method : [o.method]) this.add(m, o.url, o as RouteOptions, o.handler);
    return this;
  }

  private add(method: string, url: string, options: RouteOptions, handler: Handler | WsHandler): void {
    const { re, keys, staticChars } = compile(url);
    const route: Route = { method: method.toUpperCase(), url, re, keys, staticChars, handler, options, scope: this };
    if (!re) this.root.statics.set(`${route.method} ${url}`, route);
    else {
      this.root.routes.push(route);
      this.root.routes.sort((a, b) => b.staticChars - a.staticChars);
    }
  }

  private method(method: string, url: string, a: RouteOptions | Handler, b?: Handler): this {
    if (typeof a === 'function') this.add(method, url, {}, a);
    else this.add(method, url, a ?? {}, b!);
    return this;
  }

  get(url: string, a: RouteOptions | Handler, b?: Handler): this {
    return this.method('GET', url, a, b);
  }

  post(url: string, a: RouteOptions | Handler, b?: Handler): this {
    return this.method('POST', url, a, b);
  }

  put(url: string, a: RouteOptions | Handler, b?: Handler): this {
    return this.method('PUT', url, a, b);
  }

  patch(url: string, a: RouteOptions | Handler, b?: Handler): this {
    return this.method('PATCH', url, a, b);
  }

  delete(url: string, a: RouteOptions | Handler, b?: Handler): this {
    return this.method('DELETE', url, a, b);
  }

  head(url: string, a: RouteOptions | Handler, b?: Handler): this {
    return this.method('HEAD', url, a, b);
  }

  options(url: string, a: RouteOptions | Handler, b?: Handler): this {
    return this.method('OPTIONS', url, a, b);
  }

  // Plugins, hooks and the rest

  register(plugin: Plugin | { default: Plugin }, opts: Record<string, unknown> = {}): Promise<void> {
    const fn = typeof plugin === 'function' ? plugin : plugin.default;
    const scope = new Instance(this.root, this, this.log);
    // Decorations and the like are seen through the parent.
    Object.setPrototypeOf(scope, this);
    const p = new Promise<void>((resolve, reject) => {
      try {
        const r = fn(scope, opts, (err?: Error) => (err ? reject(err) : resolve()));
        if (r && typeof (r as Promise<void>).then === 'function') (r as Promise<void>).then(() => resolve(), reject);
        else if (fn.length < 3) resolve();
      } catch (err) {
        reject(err as Error);
      }
    });
    this.root.pending.push(p);
    return p;
  }

  addHook(name: string, fn: (...a: never[]) => unknown): this {
    if (name === 'onClose') this.root.onClose.push(fn as () => unknown);
    else if (name === 'onRequest') this.hooks.onRequest.push(fn as Hook);
    else if (name === 'preHandler') this.hooks.preHandler.push(fn as Hook);
    else this.log.debug({ hook: name }, 'hook not supported on the ESP32; ignored');
    return this;
  }

  decorate(name: string, value: unknown): this {
    this[name] = value;
    return this;
  }

  decorateRequest(): this {
    return this;
  }

  decorateReply(): this {
    return this;
  }

  hasDecorator(name: string): boolean {
    return name in this;
  }

  setErrorHandler(fn: Root['errorHandler']): this {
    this.root.errorHandler = fn;
    return this;
  }

  setNotFoundHandler(fn: Handler): this {
    this.root.notFound = fn;
    return this;
  }

  addContentTypeParser(type: string, a: { parseAs?: string; bodyLimit?: number } | Parser['fn'], b?: Parser['fn']): this {
    const opts = typeof a === 'function' ? {} : a;
    const fn = typeof a === 'function' ? a : b!;
    this.parsers.set(type.toLowerCase(), { asBuffer: opts.parseAs === 'buffer', limit: opts.bodyLimit, fn });
    return this;
  }

  private parserFor(type: string): Parser | null {
    return this.parsers.get(type) ?? this.parent?.parserFor(type) ?? null;
  }

  private hookChain(name: 'onRequest' | 'preHandler'): Hook[] {
    return [...(this.parent?.hookChain(name) ?? []), ...this.hooks[name]];
  }

  async ready(): Promise<this> {
    while (this.root.pending.length) await Promise.all(this.root.pending.splice(0));
    return this;
  }

  async listen(opts: { port?: number; host?: string } = {}): Promise<string> {
    await this.ready();
    const port = opts.port ?? 8080;
    __http.listen(
      port,
      (handle: object, info: Incoming) => void this.dispatch(handle, info),
      (fd: number, info: Incoming) => void this.openSocket(fd, info),
      (fd: number) => {
        this.root.sockets.get(fd)?.closed();
        this.root.sockets.delete(fd);
      },
    );
    return `http://0.0.0.0:${port}`;
  }

  async close(): Promise<void> {
    for (const fn of this.root.onClose) await fn();
  }

  /** A request from the hub itself (the board's own screen asks the API as the web app does): its answer. GET only. */
  inject(opts: { url: string; headers?: Record<string, string> }): Promise<InjectResult> {
    return new Promise((resolve) => {
      const handle = {};
      INJECTED.set(handle, resolve);
      void this.dispatch(handle, {
        method: 'GET',
        url: opts.url,
        ip: '127.0.0.1',
        length: 0,
        fd: -1,
        headers: { host: 'localhost', ...opts.headers },
      });
    });
  }

  // Requests

  private match(method: string, path: string): { route: Route; params: Record<string, string> } | null {
    const lookup = method === 'HEAD' ? ['HEAD', 'GET'] : [method];
    for (const m of lookup) {
      const exact = this.root.statics.get(`${m} ${path}`);
      if (exact) return { route: exact, params: {} };
      for (const r of this.root.routes) {
        if (r.method !== m) continue;
        const hit = r.re!.exec(path);
        if (!hit) continue;
        const params: Record<string, string> = {};
        r.keys.forEach((k, i) => {
          try {
            params[k] = decodeURIComponent(hit[i + 1]!);
          } catch {
            params[k] = hit[i + 1]!;
          }
        });
        return { route: r, params };
      }
    }
    return null;
  }

  private async dispatch(handle: object, info: Incoming): Promise<void> {
    const req = new Request(info, this);
    const reply = new Reply(handle, req, this);
    const path = info.url.split('?')[0]!;
    const found = this.match(info.method, path);
    // An upload spooled to the card: removed once the request's done, whether or not the route read it.
    let upload: Readable | null = null;
    try {
      for (const hook of (found?.route.scope ?? this).hookChain('onRequest')) {
        await hook(req, reply);
        if (reply.sent) return await reply.finished;
      }
      if (!found || found.route.options.websocket) {
        if (this.root.notFound) await this.root.notFound(req, reply);
        else reply.code(404).send({ message: `Route ${info.method}:${path} not found`, error: 'Not Found', statusCode: 404 });
        return await reply.finished;
      }
      const { route } = found;
      req.params = found.params;
      req.routeOptions = { url: route.url, method: route.method, config: route.options.config ?? {} };
      // Before the body (unlike Fastify): the checks there (the owner's) don't read it, and a refused upload then never
      // reaches the card or memory.
      const pre = [...route.scope.hookChain('preHandler'), ...[route.options.preHandler ?? []].flat()];
      for (const hook of pre) {
        await hook(req, reply);
        if (reply.sent) return await reply.finished;
      }
      if (info.length > 0 || info.headers['content-type']) upload = await this.readBody(handle, req, info, route);
      const result = await (route.handler as Handler)(req, reply);
      if (!reply.sent && result !== undefined && result !== reply) reply.send(result);
      else if (!reply.sent && result === undefined) reply.code(204).send();
    } catch (err) {
      await this.fail(err as Error & { statusCode?: number }, req, reply);
    }
    await reply.finished;
    if (upload && !upload.destroyed) upload.destroy();
  }

  /** Reads the request's body into req.body: the spooled upload's stream when the route's parser takes one. */
  private async readBody(handle: object, req: Request, info: Incoming, route: Route): Promise<Readable | null> {
    const type = (info.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
    const custom = route.scope.parserFor(type);
    const limit = custom?.limit ?? route.options.bodyLimit ?? BODY_LIMIT;
    if (info.length > limit) throw httpError(413, 'FST_ERR_CTP_BODY_TOO_LARGE', 'Request body is too large');
    if (custom && !custom.asBuffer) {
      // The parser wants the payload as a stream: big uploads go to a file on the card first.
      const file = `${UPLOAD_DIR}/upload-${randomBytes(6).toString('hex')}.partial`;
      const size = (await __http.read(handle, limit, file)) as number;
      const stream = fileStream(file, size);
      req.body = await new Promise((resolve, reject) => {
        const r = custom.fn(req, stream, (err, body) => (err ? reject(err) : resolve(body)));
        if (r && typeof (r as Promise<unknown>).then === 'function') (r as Promise<unknown>).then(resolve, reject);
      });
      return stream;
    }
    if (info.length > MEMORY_BODY && !custom) throw httpError(413, 'FST_ERR_CTP_BODY_TOO_LARGE', 'Request body is too large');
    const bytes = info.length > 0 ? ((await __http.read(handle, limit)) as Uint8Array) : new Uint8Array(0);
    if (custom) {
      const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      req.body = await new Promise((resolve, reject) => {
        const r = custom.fn(req, buf, (err, body) => (err ? reject(err) : resolve(body)));
        if (r && typeof (r as Promise<unknown>).then === 'function') (r as Promise<unknown>).then(resolve, reject);
      });
      return null;
    }
    const text = new TextDecoder().decode(bytes);
    if (type === 'application/json' || type.endsWith('+json')) {
      if (!text.trim())
        throw httpError(400, 'FST_ERR_CTP_EMPTY_JSON_BODY', "Body cannot be empty when content-type is set to 'application/json'");
      try {
        req.body = JSON.parse(text);
      } catch {
        throw httpError(400, 'FST_ERR_CTP_INVALID_JSON_BODY', "Body is not valid JSON but content-type is set to 'application/json'");
      }
    } else if (type === 'text/plain' || type === '') {
      req.body = text;
    } else if (type === 'application/x-www-form-urlencoded') {
      req.body = parseQuery(text);
    } else {
      throw httpError(415, 'FST_ERR_CTP_INVALID_MEDIA_TYPE', `Unsupported Media Type: ${type}`);
    }
    return null;
  }

  private async fail(err: Error & { statusCode?: number; code?: string }, req: Request, reply: Reply): Promise<void> {
    if (reply.sent) return;
    try {
      if (this.root.errorHandler) {
        const r = await this.root.errorHandler(err, req, reply);
        if (!reply.sent && r !== undefined) reply.send(r);
        if (reply.sent) return;
      }
    } catch (again) {
      err = again as Error & { statusCode?: number };
    }
    if (reply.sent) return;
    const status = err.statusCode && err.statusCode >= 400 ? err.statusCode : 500;
    if (status >= 500) this.log.error({ err: err.stack ?? String(err) }, err.message);
    reply.code(status).send({ statusCode: status, code: err.code, error: STATUS[status] ?? 'Error', message: err.message });
  }

  private async openSocket(fd: number, info: Incoming): Promise<void> {
    const req = new Request(info, this);
    const found = this.match('GET', info.url.split('?')[0]!);
    const socket = new Socket(fd);
    this.root.sockets.set(fd, socket);
    // The hub's checks (a page on another website, say) still apply: they can't answer with an HTTP error once the
    // socket is open, so a refused socket is closed.
    const reply = new Reply({}, req, this);
    reply.send = function (this: Reply) {
      this.sent = true;
      return this;
    };
    try {
      for (const hook of (found?.route.scope ?? this).hookChain('onRequest')) {
        await hook(req, reply);
        if (reply.sent) return socket.close();
      }
      if (!found?.route.options.websocket) return socket.close();
      await (found.route.handler as WsHandler)(socket, req);
    } catch (err) {
      this.log.error({ err: (err as Error).message }, 'live socket failed');
      socket.close();
    }
  }
}

/** A finished upload, read back from its file on the card as a stream (and removed once read). */
function fileStream(file: string, size: number): Readable {
  let fd: number | null = null;
  let at = 0;
  const done = () => {
    if (fd !== null) __node.close(fd);
    fd = null;
    rmSync(file, { force: true });
  };
  const s = new Readable({
    read() {
      try {
        fd ??= __node.open(file, 'r');
        const chunk = at < size ? __node.read(fd, Math.min(32 * 1024, size - at), at) : new Uint8Array(0);
        at += chunk.length;
        if (chunk.length) this.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
        else {
          done();
          this.push(null);
        }
      } catch (err) {
        done();
        this.destroy(err as Error);
      }
    },
    destroy(err, cb) {
      done();
      cb(err);
    },
  });
  return s;
}

/** LogController, which the server passes to Fastify to switch request logging off (it never logs requests here). */
export class LogController {
  constructor(readonly opts: Record<string, unknown> = {}) {}
}

let first: Instance | null = null;

/** The hub's web server (the first made), for in-process requests (inject). */
export const hubApp = (): Instance | null => first;

export default function Fastify(opts: { loggerInstance?: Logger; logger?: boolean | Logger } = {}): Instance {
  const log = opts.loggerInstance ?? (typeof opts.logger === 'object' ? opts.logger : silent);
  const app = new Instance(null, null, log);
  first ??= app;
  return app;
}

/** @fastify/cookie: signed cookies with the given secret. */
export async function cookiePlugin(app: Instance, opts: { secret?: string } = {}): Promise<void> {
  app.root.cookieSecret = opts.secret ?? null;
}

/** @fastify/websocket: nothing to set up here (routes with `websocket: true` are sockets). */
export async function websocketPlugin(): Promise<void> {}

/** @fastify/static: the board's web server serves the web app itself. */
export async function staticPlugin(): Promise<void> {}

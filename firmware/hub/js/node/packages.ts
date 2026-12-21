/**
 * Packages the hub uses, for the ESP32: MQTT on ESP-IDF's client (main/js_mqtt.c), email (SMTP) over main/js_net.c's
 * connections, and those it doesn't do yet, which fail the way the hub already reports. web-push's keys are real P-256
 * keys, as they're saved the first time the hub starts.
 */
import { EventEmitter } from 'events';
import { Buffer } from 'buffer';

const notYet = (what: string): Error => Object.assign(new Error(`${what} isn't available on the ESP32 hub yet`), { code: 'ENOTSUP' });

// ---------------------------------------------------------------- mqtt

type MqttCallback = (err?: Error) => void;

interface MqttOptions {
  clientId?: string;
  username?: string;
  password?: string;
  keepalive?: number;
  connectTimeout?: number;
  clean?: boolean;
  will?: { topic: string; payload: string | Uint8Array; qos?: number; retain?: boolean };
}

const mqttClients = new Map<number, EspMqttClient>();
let mqttHandlerSet = false;

/** The mqtt package's client, as much of it as the hub uses, on ESP-IDF's MQTT client (main/js_mqtt.c). */
class EspMqttClient extends EventEmitter {
  connected = false;
  private id = 0;
  private acks = new Map<number, MqttCallback>();
  private ended = false;
  private endCallbacks: (() => void)[] = [];

  constructor(url: string, opts: MqttOptions) {
    super();
    if (!mqttHandlerSet) {
      __mqtt.setHandler((id, what, a, b, c) => mqttClients.get(id)?.event(what, a, b, c));
      mqttHandlerSet = true;
    }
    const m = /^(mqtts?|tcp|ssl|tls|wss?):\/\//i.exec(url.trim());
    if (!m) throw Object.assign(new Error(`Missing protocol in ${url}`), { code: 'ERR_INVALID_URL' });
    const scheme = m[1]!.toLowerCase();
    const uri = (scheme === 'tcp' ? 'mqtt' : scheme === 'ssl' || scheme === 'tls' ? 'mqtts' : scheme) + url.trim().slice(m[0].length - 3);
    this.id = __mqtt.connect({
      uri,
      clientId: opts.clientId ?? `mqttjs_${Math.random().toString(16).slice(2, 10)}`,
      username: opts.username,
      password: opts.password,
      keepalive: opts.keepalive ?? 60,
      timeoutMs: opts.connectTimeout ?? 30_000,
      clean: opts.clean ?? true,
      will: opts.will
        ? { topic: opts.will.topic, payload: opts.will.payload, qos: opts.will.qos ?? 0, retain: opts.will.retain ?? false }
        : undefined,
    });
    mqttClients.set(this.id, this);
  }

  event(what: string, a?: unknown, b?: unknown, c?: unknown): void {
    switch (what) {
      case 'connect':
        this.connected = true;
        this.emit('connect', { cmd: 'connack', returnCode: 0 });
        break;
      case 'error':
        this.emit('error', Object.assign(new Error((a as { message: string }).message), { code: (a as { code: unknown }).code }));
        break;
      case 'close': {
        this.connected = false;
        const waiting = [...this.acks.values()];
        this.acks.clear();
        for (const cb of waiting) cb(new Error('Connection closed'));
        this.emit('close');
        break;
      }
      case 'message':
        this.emit('message', a as string, Buffer.from(b as Uint8Array), { cmd: 'publish', topic: a, retain: c === true });
        break;
      case 'ack': {
        const cb = this.acks.get(a as number);
        this.acks.delete(a as number);
        cb?.();
        break;
      }
      case 'end': {
        mqttClients.delete(this.id);
        const cbs = this.endCallbacks;
        this.endCallbacks = [];
        for (const cb of cbs) cb();
        this.emit('end');
        break;
      }
    }
  }

  publish(topic: string, payload: string | Uint8Array, opts?: { qos?: number; retain?: boolean } | MqttCallback, cb?: MqttCallback): this {
    if (typeof opts === 'function') [cb, opts] = [opts, {}];
    const qos = opts?.qos ?? 0;
    if (!this.connected || this.ended) {
      cb?.(new Error('client disconnecting'));
      return this;
    }
    const id = __mqtt.publish(this.id, topic, payload, qos, opts?.retain === true);
    if (id < 0) cb?.(new Error("Couldn't queue the message"));
    else if (qos > 0 && id > 0 && cb) this.acks.set(id, cb);
    else if (cb) setTimeout(() => cb(), 0);
    return this;
  }

  subscribe(topics: string | string[], opts?: { qos?: number } | MqttCallback, cb?: (err: Error | null) => void): this {
    if (typeof opts === 'function') [cb, opts] = [opts as (err: Error | null) => void, {}];
    const list = Array.isArray(topics) ? topics : [topics];
    const id = this.connected && !this.ended ? __mqtt.subscribe(this.id, list, opts?.qos ?? 0) : -1;
    if (id < 0) setTimeout(() => cb?.(new Error("Couldn't subscribe")), 0);
    else if (cb) this.acks.set(id, (err) => cb(err ?? null));
    return this;
  }

  unsubscribe(): this {
    return this;
  }

  end(force?: boolean | (() => void), opts?: object | (() => void), cb?: () => void): this {
    if (typeof force === 'function') [cb, force] = [force, false];
    if (typeof opts === 'function') cb = opts as () => void;
    if (this.ended) {
      if (cb) {
        if (mqttClients.has(this.id)) this.endCallbacks.push(cb);
        else setTimeout(cb, 0);
      }
      return this;
    }
    this.ended = true;
    if (cb) this.endCallbacks.push(cb);
    if (!__mqtt.end(this.id, force === true)) this.event('end');
    return this;
  }

  endAsync(force?: boolean): Promise<void> {
    return new Promise((resolve) => this.end(force === true, {}, resolve));
  }

  removeOutgoingMessage(): this {
    return this;
  }
}

export const mqtt = {
  connect: (url: string, opts: MqttOptions = {}) => new EspMqttClient(url, opts),
  connectAsync: (url: string, opts: MqttOptions = {}) =>
    new Promise<EspMqttClient>((resolve, reject) => {
      const c = new EspMqttClient(url, opts);
      c.once('connect', () => resolve(c));
      c.once('error', reject);
    }),
};

// ---------------------------------------------------------------- nodemailer (SMTP)

interface SmtpOptions {
  host?: string;
  port?: number;
  secure?: boolean;
  requireTLS?: boolean;
  ignoreTLS?: boolean;
  auth?: { user: string; pass: string };
  connectionTimeout?: number;
  greetingTimeout?: number;
  socketTimeout?: number;
  name?: string;
}

interface SmtpMail {
  from: string;
  to: string | string[];
  subject?: string;
  text?: string;
  priority?: 'high' | 'normal' | 'low';
}

interface SmtpReply {
  code: number;
  lines: string[];
  text: string;
}

const smtpError = (message: string, code: string, response?: SmtpReply): Error =>
  Object.assign(new Error(message), { code, ...(response ? { response: response.text, responseCode: response.code } : {}) });

const netConnections = new Map<number, SmtpConnection>();
let netHandlerSet = false;

/** A connection (main/js_net.c), read as SMTP replies. */
class SmtpConnection {
  readonly id: number;
  private partial = '';
  private lines: string[] = [];
  private replies: SmtpReply[] = [];
  private failure: Error | null = null;
  private closed = false;
  private wake: (() => void) | null = null;
  private onSecure: ((err?: Error) => void) | null = null;
  private onConnect: ((err?: Error) => void) | null = null;

  constructor(host: string, port: number, tls: boolean, timeoutMs: number) {
    if (!netHandlerSet) {
      __net.setHandler((id, what, a) => netConnections.get(id)?.event(what, a));
      netHandlerSet = true;
    }
    this.id = __net.open(host, port, tls, timeoutMs);
    netConnections.set(this.id, this);
  }

  connected(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.onConnect = (err) => (err ? reject(err) : resolve());
    });
  }

  event(what: string, a?: unknown): void {
    if (what === 'data') {
      const bytes = a as Uint8Array;
      let s = '';
      for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]!);
      this.partial += s;
      let at: number;
      while ((at = this.partial.indexOf('\n')) >= 0) {
        const line = this.partial.slice(0, at).replace(/\r$/, '');
        this.partial = this.partial.slice(at + 1);
        this.lines.push(line);
        // "250-..." goes on; "250 ..." (or just "250") ends the reply.
        if (!/^\d{3}-/.test(line)) {
          const lines = this.lines.map((l) => l.slice(4));
          this.replies.push({ code: Number(line.slice(0, 3)) || 0, lines, text: this.lines.join('\n') });
          this.lines = [];
        }
      }
    } else if (what === 'connect') {
      this.onConnect?.();
      this.onConnect = null;
    } else if (what === 'secure') {
      this.onSecure?.();
      this.onSecure = null;
    } else if (what === 'error') {
      const e = a as { code: string; message: string };
      this.failure = smtpError(e.message, e.code === 'ETIMEDOUT' ? 'ETIMEDOUT' : e.code === 'ENOTFOUND' ? 'EDNS' : 'ESOCKET');
      (this.failure as Error & { errno?: string }).errno = e.code;
    } else if (what === 'close') {
      this.closed = true;
      netConnections.delete(this.id);
      const err = this.failure ?? smtpError('Connection closed', 'ECONNECTION');
      this.onConnect?.(err);
      this.onSecure?.(err);
      this.onConnect = this.onSecure = null;
    }
    this.wake?.();
  }

  async reply(timeoutMs: number, what = 'Timeout'): Promise<SmtpReply> {
    const until = Date.now() + timeoutMs;
    for (;;) {
      const next = this.replies.shift();
      if (next) return next;
      if (this.failure) throw this.failure;
      if (this.closed) throw smtpError('Connection closed unexpectedly', 'ECONNECTION');
      const left = until - Date.now();
      if (left <= 0) throw smtpError(what, 'ETIMEDOUT');
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left);
        this.wake = () => {
          clearTimeout(timer);
          this.wake = null;
          resolve();
        };
      });
    }
  }

  send(text: string): void {
    if (!this.closed) __net.write(this.id, text);
  }

  command(line: string, timeoutMs: number): Promise<SmtpReply> {
    this.send(`${line}\r\n`);
    return this.reply(timeoutMs);
  }

  startTls(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.onSecure = (err) => (err ? reject(err) : resolve());
      if (!__net.startTls(this.id)) this.event('close');
    });
  }

  close(): void {
    if (!this.closed) __net.close(this.id);
  }
}

/** The address in "Name <address>" (or the whole thing). */
const addressOf = (s: string): string => /<([^>]*)>/.exec(s)?.[1]?.trim() ?? s.trim();

const isAscii = (s: string): boolean => /^[\x20-\x7e]*$/.test(s);

/** A header value with anything beyond ASCII as RFC 2047 words (each under 76 characters). */
function encodeWords(s: string): string {
  if (isAscii(s)) return s;
  const words: string[] = [];
  let chunk = '';
  for (const ch of s) {
    if (Buffer.byteLength(chunk + ch, 'utf8') > 45) {
      words.push(chunk);
      chunk = '';
    }
    chunk += ch;
  }
  if (chunk) words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w, 'utf8').toString('base64')}?=`).join('\r\n ');
}

function encodeFrom(from: string): string {
  const m = /^\s*"?([^"<]*?)"?\s*<([^>]*)>\s*$/.exec(from);
  if (!m) return from.trim();
  return m[1] ? `${isAscii(m[1]) ? `"${m[1].replace(/"/g, '')}"` : encodeWords(m[1])} <${m[2]}>` : `<${m[2]}>`;
}

function buildMessage(mail: SmtpMail, to: string[], messageId: string): string {
  const headers = [
    `From: ${encodeFrom(mail.from)}`,
    `To: ${to.join(', ')}`,
    `Subject: ${encodeWords(mail.subject ?? '')}`,
    `Date: ${new Date().toUTCString().replace(/GMT$/, '+0000')}`,
    `Message-ID: ${messageId}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
  ];
  if (mail.priority === 'high') headers.push('X-Priority: 1 (Highest)', 'X-MSMail-Priority: High', 'Importance: High');
  const body = Buffer.from((mail.text ?? '').replace(/\r?\n/g, '\r\n'), 'utf8').toString('base64');
  const wrapped = body.match(/.{1,76}/g)?.join('\r\n') ?? '';
  // Lines starting with "." are doubled (none can in base64, but the headers are ours too).
  return `${headers.join('\r\n')}\r\n\r\n${wrapped}`.replace(/^\./gm, '..');
}

/** nodemailer's SMTP transport, as much of it as the hub uses: sendMail, verify and close. */
class SmtpTransport {
  constructor(private readonly opts: SmtpOptions) {}

  private async open(): Promise<SmtpConnection> {
    const o = this.opts;
    const port = o.port ?? (o.secure ? 465 : 587);
    const socketTimeout = o.socketTimeout ?? 60_000;
    const conn = new SmtpConnection(o.host ?? 'localhost', port, o.secure === true, o.connectionTimeout ?? 120_000);
    try {
      await conn.connected();
      const greeting = await conn.reply(o.greetingTimeout ?? 30_000, 'Greeting never received');
      if (greeting.code !== 220) throw smtpError(`Invalid greeting. response=${greeting.text}`, 'EPROTOCOL', greeting);
      const name = o.name ?? (__node.networkName().has || 'rapthooker');
      let ehlo = await conn.command(`EHLO ${name}`, socketTimeout);
      if (ehlo.code !== 250) {
        ehlo = await conn.command(`HELO ${name}`, socketTimeout);
        if (ehlo.code !== 250) throw smtpError(`Invalid response for HELO: ${ehlo.text}`, 'EPROTOCOL', ehlo);
      }
      let caps = ehlo.lines.slice(1).map((l) => l.toUpperCase());
      if (!o.secure && !o.ignoreTLS) {
        if (caps.some((c) => c.startsWith('STARTTLS'))) {
          const r = await conn.command('STARTTLS', socketTimeout);
          if (r.code !== 220) throw smtpError(`Error initiating TLS - ${r.text}`, 'ETLS', r);
          await conn.startTls();
          ehlo = await conn.command(`EHLO ${name}`, socketTimeout);
          caps = ehlo.lines.slice(1).map((l) => l.toUpperCase());
        } else if (o.requireTLS) {
          throw smtpError("Can't upgrade connection to TLS: the server doesn't offer STARTTLS", 'ETLS');
        }
      }
      if (o.auth?.user) {
        const auth = caps.find((c) => c.startsWith('AUTH')) ?? '';
        let r: SmtpReply;
        if (/\bLOGIN\b/.test(auth) && !/\bPLAIN\b/.test(auth)) {
          r = await conn.command('AUTH LOGIN', socketTimeout);
          if (r.code === 334) r = await conn.command(Buffer.from(o.auth.user, 'utf8').toString('base64'), socketTimeout);
          if (r.code === 334) r = await conn.command(Buffer.from(o.auth.pass, 'utf8').toString('base64'), socketTimeout);
        } else {
          const token = Buffer.from(`\u0000${o.auth.user}\u0000${o.auth.pass}`, 'utf8').toString('base64');
          r = await conn.command(`AUTH PLAIN ${token}`, socketTimeout);
        }
        if (r.code !== 235) throw smtpError(`Invalid login: ${r.text}`, 'EAUTH', r);
      }
      return conn;
    } catch (err) {
      conn.close();
      throw err;
    }
  }

  async verify(): Promise<true> {
    const conn = await this.open();
    try {
      await conn.command('QUIT', 5000).catch(() => undefined);
    } finally {
      conn.close();
    }
    return true;
  }

  async sendMail(mail: SmtpMail): Promise<{ accepted: string[]; rejected: string[]; response: string; messageId: string }> {
    const socketTimeout = this.opts.socketTimeout ?? 60_000;
    const to = (Array.isArray(mail.to) ? mail.to : mail.to.split(',')).map(addressOf).filter(Boolean);
    if (!to.length) throw smtpError('No recipients defined', 'EENVELOPE');
    const from = addressOf(mail.from);
    const domain = from.split('@')[1] || 'rapthooker';
    const messageId = `<${Buffer.from(__node.random(12)).toString('hex')}@${domain}>`;
    const conn = await this.open();
    try {
      const m = await conn.command(`MAIL FROM:<${from}>`, socketTimeout);
      if (m.code !== 250) throw smtpError(`Mail command failed: ${m.text}`, 'EENVELOPE', m);
      const accepted: string[] = [];
      const rejected: string[] = [];
      let refusal: SmtpReply | null = null;
      for (const address of to) {
        const r = await conn.command(`RCPT TO:<${address}>`, socketTimeout);
        if (r.code === 250 || r.code === 251) accepted.push(address);
        else {
          rejected.push(address);
          refusal ??= r;
        }
      }
      if (!accepted.length)
        throw smtpError(`Can't send mail - all recipients were rejected: ${refusal?.text ?? ''}`, 'EENVELOPE', refusal ?? undefined);
      const d = await conn.command('DATA', socketTimeout);
      if (d.code !== 354) throw smtpError(`Data command failed: ${d.text}`, 'EENVELOPE', d);
      conn.send(`${buildMessage(mail, to, messageId)}\r\n.\r\n`);
      const done = await conn.reply(socketTimeout);
      if (done.code !== 250) throw smtpError(`Message failed: ${done.text}`, 'EMESSAGE', done);
      await conn.command('QUIT', 5000).catch(() => undefined);
      return { accepted, rejected, response: done.text, messageId };
    } finally {
      conn.close();
    }
  }

  close(): void {}
}

export const nodemailer = {
  createTransport: (opts: SmtpOptions) => new SmtpTransport(opts),
};

// ---------------------------------------------------------------- web-push

const b64url = (b: Uint8Array): string => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export const webPush = {
  generateVAPIDKeys(): { publicKey: string; privateKey: string } {
    const k = __node.ecKeys();
    return { publicKey: b64url(k.publicKey), privateKey: b64url(k.privateKey) };
  },
  setVapidDetails(): void {},
  sendNotification: (): Promise<never> => Promise.reject(notYet('Browser notifications')),
};

// ---------------------------------------------------------------- multicast-dns, dbus-next

export function multicastDns(): EventEmitter & { query: () => void; respond: () => void; destroy: (cb?: () => void) => void } {
  const m = new EventEmitter() as EventEmitter & { query: () => void; respond: () => void; destroy: (cb?: () => void) => void };
  m.query = () => undefined;
  m.respond = () => undefined;
  m.destroy = (cb?: () => void) => cb?.();
  return m;
}

export const dbus = {
  systemBus: () => {
    throw notYet('D-Bus');
  },
  Message: class {},
  Variant: class {},
  MessageType: {},
};

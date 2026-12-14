/**
 * Packages the hub uses, for the ESP32: MQTT on ESP-IDF's client (main/js_mqtt.c), and those it doesn't do yet, which
 * fail the way the hub already reports (email says so in its status). web-push's keys are real P-256 keys, as they're
 * saved the first time the hub starts.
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

// ---------------------------------------------------------------- nodemailer

export const nodemailer = {
  createTransport: () => ({
    sendMail: () => Promise.reject(notYet('Email')),
    verify: () => Promise.reject(notYet('Email')),
    close: () => undefined,
  }),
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

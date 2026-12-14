/**
 * Packages the hub uses for things the ESP32 hub doesn't do yet, or does natively: until they're done, each fails the
 * way the hub already reports (MQTT and email say so in their status). web-push's keys are real P-256 keys, as they're
 * saved the first time the hub starts.
 */
import { EventEmitter } from 'events';
import { Buffer } from 'buffer';

const notYet = (what: string): Error => Object.assign(new Error(`${what} isn't available on the ESP32 hub yet`), { code: 'ENOTSUP' });

// ---------------------------------------------------------------- mqtt

class MqttClientStub extends EventEmitter {
  connected = false;
  constructor() {
    super();
    setTimeout(() => this.emit('error', notYet('MQTT')), 0);
  }
  publish(_topic: string, _payload: unknown, _opts?: unknown, cb?: (err?: Error) => void): this {
    cb?.(notYet('MQTT'));
    return this;
  }
  subscribe(_topic: unknown, _opts?: unknown, cb?: (err?: Error) => void): this {
    cb?.(notYet('MQTT'));
    return this;
  }
  unsubscribe(): this {
    return this;
  }
  end(_force?: unknown, _opts?: unknown, cb?: () => void): this {
    cb?.();
    return this;
  }
  endAsync(): Promise<void> {
    return Promise.resolve();
  }
  removeOutgoingMessage(): this {
    return this;
  }
}

export const mqtt = {
  connect: () => new MqttClientStub(),
  connectAsync: () => Promise.reject(notYet('MQTT')),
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

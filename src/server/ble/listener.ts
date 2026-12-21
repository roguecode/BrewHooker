import { EventEmitter } from 'node:events';
import type { MessageBus, Message as DbusMessage } from 'dbus-next';
import type { Logger } from '../log.js';
import { manufacturerMap, type Dbus } from './bluez.js';

/** Everything an advert says, from any device at all: what a Bluetooth recording keeps. */
export interface RawAdvert {
  /** AA:BB:CC:DD:EE:FF */
  address: string;
  at: number;
  /** null when only its data changed. */
  rssi: number | null;
  /** 'public' or 'random', when BlueZ says. */
  addressType?: string | null;
  name?: string | null;
  /** Manufacturer data by company id. */
  manufacturer?: Map<number, Uint8Array> | null;
  /** Service data by UUID. */
  serviceData?: Map<string, Uint8Array> | null;
  /** Service UUIDs it advertises. */
  uuids?: string[] | null;
  txPower?: number | null;
  appearance?: number | null;
  /** Where it was heard: an adapter (hci0), a relay ("relay:kitchen") or 'simulated'. */
  source: string;
}

/** Listens to every device nearby, for as long as a recording runs. */
export interface Listener extends EventEmitter {
  start(): Promise<void>;
  stop(): Promise<void>;
  on(event: 'advert', listener: (advert: RawAdvert) => void): this;
  /** It stopped hearing anything (the D-Bus connection went, say). */
  on(event: 'error', listener: (err: Error) => void): this;
}

const BLUEZ = 'org.bluez';
const DEVICE = 'org.bluez.Device1';
const ADAPTER = 'org.bluez.Adapter1';
const PROPS = 'org.freedesktop.DBus.Properties';
const OBJECT_MANAGER = 'org.freedesktop.DBus.ObjectManager';
const CALL_TIMEOUT_MS = 15_000;
/** Devices kept track of at once (BlueZ forgets ones it no longer hears). */
const MAX_DEVICES = 2000;
/** What a device's PropertiesChanged has to include to count as it being heard. */
const ADVERT_PROPS = ['RSSI', 'ManufacturerData', 'ServiceData', 'Name', 'UUIDs', 'TxPower', 'Appearance'];

type Props = Record<string, unknown>;
type Objects = Record<string, Record<string, Props>>;

const unwrap = (v: unknown): unknown =>
  v !== null && typeof v === 'object' && 'signature' in v && 'value' in v ? (v as { value: unknown }).value : v;

const addressFromPath = (path: string): string | null => {
  const m = /\/dev_([0-9A-F]{2}(?:_[0-9A-F]{2}){5})$/i.exec(path);
  return m ? m[1]!.replace(/_/g, ':').toUpperCase() : null;
};

const adapterOf = (path: string): string | null => /^\/org\/bluez\/([^/]+)\/dev_/.exec(path)?.[1] ?? null;

function serviceDataMap(value: unknown): Map<string, Uint8Array> | null {
  const raw = unwrap(value);
  if (raw === null || typeof raw !== 'object') return null;
  const map = new Map<string, Uint8Array>();
  for (const [uuid, entry] of Object.entries(raw as Record<string, unknown>)) {
    const bytes = unwrap(entry);
    if (bytes instanceof Uint8Array) map.set(uuid.toLowerCase(), bytes);
    else if (Array.isArray(bytes)) map.set(uuid.toLowerCase(), Uint8Array.from(bytes as number[]));
  }
  return map;
}

const text = (v: unknown): string | null => {
  const raw = unwrap(v);
  return typeof raw === 'string' ? raw : null;
};
const num = (v: unknown): number | null => {
  const raw = unwrap(v);
  return typeof raw === 'number' ? raw : null;
};

function describe(err: unknown): string {
  const e = err as { type?: string; text?: string; message?: string } | null;
  if (e?.type && e.text) return `${e.text} (${e.type})`;
  return e?.message ?? String(err);
}

export interface BluezListenerOptions {
  /** The adapters the hub listens with (hci0...). Empty: every adapter BlueZ has. */
  adapters: string[];
  dbus?: Dbus;
  now?: () => number;
}

/**
 * Hears every Bluetooth device nearby while a recording runs. It has its own D-Bus connection and asks BlueZ for its own
 * discovery session, so the hub's scanner carries on exactly as before (BlueZ keeps scanning while either wants it), and
 * closing the connection ends the session even if the hub stops without saying.
 */
export class BluezListener extends EventEmitter implements Listener {
  private dbus: Dbus | undefined;
  private bus: MessageBus | undefined;
  private readonly devices = new Map<string, Props>();
  private adapters: string[] = [];
  private readonly now: () => number;
  private stopped = false;

  constructor(
    private readonly log: Logger,
    private readonly opts: BluezListenerOptions,
  ) {
    super();
    this.now = opts.now ?? Date.now;
  }

  async start(): Promise<void> {
    this.stopped = false;
    this.dbus = this.opts.dbus ?? (await import('dbus-next'));
    const bus = this.dbus.systemBus();
    this.bus = bus;
    bus.on('error', (err: Error) => this.lost(bus, err));
    (bus as unknown as { _connection?: EventEmitter })._connection?.on('end', () => this.lost(bus, new Error('connection closed')));
    bus.on('message', (msg: DbusMessage) => {
      if (this.bus === bus) this.onMessage(msg);
    });
    try {
      await this.addMatch(bus, `type='signal',sender='${BLUEZ}',interface='${OBJECT_MANAGER}',member='InterfacesAdded'`);
      await this.addMatch(bus, `type='signal',sender='${BLUEZ}',interface='${OBJECT_MANAGER}',member='InterfacesRemoved'`);
      await this.addMatch(bus, `type='signal',sender='${BLUEZ}',interface='${PROPS}',member='PropertiesChanged'`);
      const reply = await this.call(bus, '/', OBJECT_MANAGER, 'GetManagedObjects');
      const objects = (reply?.body[0] ?? {}) as Objects;
      const present = Object.keys(objects)
        .filter((p) => objects[p]![ADAPTER])
        .map((p) => p.split('/').pop()!)
        .sort();
      const wanted = this.opts.adapters.filter((a) => present.includes(a));
      this.adapters = wanted.length ? wanted : this.opts.adapters.length ? [] : present;
      if (this.adapters.length === 0) throw new Error('No Bluetooth adapter found');
      // BlueZ only signals what changed, so a device it already knows is heard first as just a signal strength.
      for (const [path, ifaces] of Object.entries(objects)) {
        const props = ifaces[DEVICE];
        if (props && this.adapters.includes(adapterOf(path) ?? '')) this.devices.set(path, { ...props });
      }
      const started: string[] = [];
      const problems: string[] = [];
      for (const name of this.adapters) {
        try {
          await this.discover(bus, name);
          started.push(name);
        } catch (err) {
          problems.push(`${name}: ${describe(err)}`);
        }
      }
      if (started.length === 0) throw new Error(problems.join('; '));
      this.log.info({ adapters: started, problems }, 'recording everything Bluetooth hears');
    } catch (err) {
      await this.stop();
      throw err;
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    const bus = this.bus;
    this.bus = undefined;
    this.devices.clear();
    if (!bus) return;
    await Promise.allSettled(this.adapters.map((name) => this.call(bus, `/org/bluez/${name}`, ADAPTER, 'StopDiscovery')));
    try {
      bus.disconnect();
    } catch {
      // already gone
    }
  }

  private async discover(bus: MessageBus, name: string): Promise<void> {
    const { Variant } = this.dbus!;
    const path = `/org/bluez/${name}`;
    await this.call(bus, path, ADAPTER, 'SetDiscoveryFilter', 'a{sv}', [
      { Transport: new Variant('s', 'le'), DuplicateData: new Variant('b', true) },
    ]);
    try {
      await this.call(bus, path, ADAPTER, 'StartDiscovery');
    } catch (err) {
      // This connection's session is already running.
      if (!/InProgress/i.test(String((err as { type?: string }).type ?? (err as Error).message))) throw err;
    }
  }

  private lost(bus: MessageBus, err: Error): void {
    if (this.bus !== bus || this.stopped) return;
    this.emit('error', new Error(`Lost the D-Bus connection: ${err.message}`));
  }

  private call(bus: MessageBus, path: string, iface: string, member: string, signature?: string, body?: unknown[]) {
    const { Message } = this.dbus!;
    return this.timed(bus.call(new Message({ destination: BLUEZ, path, interface: iface, member, signature, body })), `BlueZ ${member}`);
  }

  private async addMatch(bus: MessageBus, rule: string): Promise<void> {
    const { Message } = this.dbus!;
    await this.timed(
      bus.call(
        new Message({
          destination: 'org.freedesktop.DBus',
          path: '/org/freedesktop/DBus',
          interface: 'org.freedesktop.DBus',
          member: 'AddMatch',
          signature: 's',
          body: [rule],
        }),
      ),
      'Subscribing to Bluetooth signals',
    );
  }

  private timed<T>(promise: Promise<T>, what: string): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} timed out`)), CALL_TIMEOUT_MS);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  }

  private onMessage(msg: DbusMessage): void {
    const bus = this.bus;
    if (!bus || !this.dbus || msg.type !== this.dbus.MessageType.SIGNAL) return;
    try {
      if (msg.member === 'InterfacesAdded' && msg.interface === OBJECT_MANAGER) {
        const [path, ifaces] = msg.body as [string, Record<string, Props>];
        const props = ifaces[DEVICE];
        if (!props || !this.adapters.includes(adapterOf(path) ?? '')) return;
        if (!this.devices.has(path) && this.devices.size >= MAX_DEVICES) return;
        this.devices.set(path, { ...props });
        this.heard(path, props);
        return;
      }
      if (msg.member === 'InterfacesRemoved' && msg.interface === OBJECT_MANAGER) {
        const [path, ifaces] = msg.body as [string, string[]];
        if (ifaces.includes(DEVICE)) this.devices.delete(path);
        return;
      }
      if (msg.member !== 'PropertiesChanged' || msg.interface !== PROPS) return;
      const [iface, changed] = msg.body as [string, Props, string[]];
      if (iface === ADAPTER) {
        // Discovery ended under it (the adapter was reset or switched off and on): ask again.
        const name = msg.path.split('/').pop()!;
        const off = unwrap(changed.Discovering) === false || unwrap(changed.Powered) === true;
        if (off && this.adapters.includes(name) && !this.stopped) {
          this.discover(bus, name).catch((err: unknown) =>
            this.log.warn({ adapter: name, err: describe(err) }, "couldn't carry on recording with this adapter"),
          );
        }
        return;
      }
      if (iface !== DEVICE || !this.adapters.includes(adapterOf(msg.path) ?? '')) return;
      if (!ADVERT_PROPS.some((p) => p in changed)) return;
      let props = this.devices.get(msg.path);
      if (!props) {
        if (this.devices.size >= MAX_DEVICES) return;
        props = {};
        this.devices.set(msg.path, props);
      }
      Object.assign(props, changed);
      this.heard(msg.path, props, 'RSSI' in changed);
    } catch (err) {
      this.log.warn({ err: (err as Error).message }, 'could not read a Bluetooth signal for the recording');
    }
  }

  /** Hands on what the device is advertising now (BlueZ's picture of it), with the signal strength if it was just given. */
  private heard(path: string, props: Props, withRssi = true): void {
    const address = text(props.Address)?.toUpperCase() ?? addressFromPath(path);
    if (!address) return;
    this.emit('advert', {
      address,
      at: this.now(),
      rssi: withRssi ? num(props.RSSI) : null,
      addressType: text(props.AddressType),
      name: text(props.Name),
      manufacturer: manufacturerMap(props.ManufacturerData),
      serviceData: serviceDataMap(props.ServiceData),
      uuids: (() => {
        const raw = unwrap(props.UUIDs);
        return Array.isArray(raw) ? raw.filter((u): u is string => typeof u === 'string').map((u) => u.toLowerCase()) : null;
      })(),
      txPower: num(props.TxPower),
      appearance: num(props.Appearance),
      source: adapterOf(path) ?? 'bluetooth',
    } satisfies RawAdvert);
  }
}

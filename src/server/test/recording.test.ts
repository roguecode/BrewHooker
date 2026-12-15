import { EventEmitter } from 'node:events';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DBusError, Message, MessageType, Variant, type MessageBus } from 'dbus-next';
import type { BleStatus, BluetoothRecording } from '@rapthooker/shared';
import type { Dbus } from '../ble/bluez.js';
import { BluezListener, type Listener, type RawAdvert } from '../ble/listener.js';
import { KEG_COMPANY_ID, RAPT_COMPANY_ID } from '../ble/rapt.js';
import { BluetoothRecorder, recordingText, RecordingError, type RecordingFile } from '../ble/recording.js';
import { RelayHub } from '../ble/relays.js';
import type { Advert, Scanner } from '../ble/scanner.js';
import { bluetoothRoutes } from '../routes/bluetooth.js';
import type { RouteContext } from '../routes/context.js';
import { CAPTURED, silent } from './helpers.js';

const START = Date.UTC(2026, 11, 3, 9);
const GADGET = 'F0:0D:5E:ED:00:40';
const PHONE = '5A:3C:11:9E:20:7B';
const PILL = '08:B6:1F:00:00:66';

class FakeScanner extends EventEmitter {
  status: BleStatus = {
    state: 'scanning',
    adapter: 'hci0',
    adapters: ['hci0'],
    mode: 'passive',
    error: null,
    lastAdvertAt: null,
    since: START,
    relays: [],
  };

  constructor(readonly relays: RelayHub) {
    super();
    // Like the hub's own: relays' adverts, as far as the hub reads them, come in with the radio's.
    relays.on('advert', (a: Advert) => this.emit('advert', a));
  }
}

class FakeListener extends EventEmitter implements Listener {
  start = vi.fn(async () => undefined);
  stop = vi.fn(async () => undefined);
}

function setup(listen: () => Listener | string = () => new FakeListener()) {
  let now = START;
  const scanner = new FakeScanner(new RelayHub(silent, () => now));
  const listeners: FakeListener[] = [];
  const recorder = new BluetoothRecorder({
    listen: () => {
      const l = listen();
      if (l instanceof FakeListener) listeners.push(l);
      return l;
    },
    scanner: scanner as unknown as Scanner,
    log: silent,
    version: '9.9.9',
    now: () => now,
  });
  const at = (ms: number) => {
    now = START + ms;
    return now;
  };
  const hear = (ms: number, a: Partial<RawAdvert> & { address: string }) =>
    listeners.at(-1)!.emit('advert', { at: at(ms), rssi: null, source: 'hci0', ...a } satisfies RawAdvert);
  return { recorder, scanner, listeners, at, hear };
}

const bytes = (hex: string) => Buffer.from(hex, 'hex');
const latin1 = (text: string) => Buffer.from(text, 'latin1');

afterEach(() => {
  vi.useRealTimers();
});

describe('Bluetooth recording', () => {
  it('keeps what each device sends whenever it changes, with notes, and puts only the devices asked for in the file', async () => {
    const { recorder, listeners, at, hear } = setup();
    expect((await recorder.start()).state).toBe('recording');
    expect(listeners[0]!.start).toHaveBeenCalledTimes(1);

    hear(1000, { address: GADGET, rssi: -50, name: 'Brew Gadget', addressType: 'public', manufacturer: new Map([[0xffff, bytes('aa')]]) });
    // The same again, only closer: heard, but nothing changed.
    hear(2000, { address: GADGET, rssi: -45, name: 'Brew Gadget', manufacturer: new Map([[0xffff, bytes('aa')]]) });
    at(2500);
    recorder.note('Set it to 18 °C');
    hear(3000, {
      address: GADGET,
      rssi: -47,
      manufacturer: new Map([[0xffff, bytes('ab')]]),
      serviceData: new Map([['fe95', bytes('01')]]),
    });
    hear(3200, { address: PHONE, rssi: -80, addressType: 'random', manufacturer: new Map([[0x004c, bytes('1005031c')]]) });
    hear(3400, { address: PILL, rssi: -70, manufacturer: new Map([[RAPT_COMPANY_ID, bytes(CAPTURED.metricsFalling)]]) });
    hear(3500, { address: PILL, rssi: -70, manufacturer: new Map([[RAPT_COMPANY_ID, latin1('PTdPillG1')]]) });
    hear(3600, { address: PILL, rssi: null, manufacturer: new Map([[KEG_COMPANY_ID, latin1('G20250319')]]), source: 'relay:shed' });

    const status = recorder.status();
    expect(status.devices.map((d) => d.address)).toEqual([GADGET, PILL, PHONE]);
    expect(status.deviceCount).toBe(3);
    expect(status.devices[0]).toMatchObject({
      name: 'Brew Gadget',
      addressType: 'public',
      known: null,
      manufacturer: { '0xffff': 'ab' },
      serviceData: { fe95: '01' },
      rssi: -47,
      bestRssi: -45,
      heard: 3,
      changes: 2,
      firstAt: START + 1000,
      lastAt: START + 3000,
      sources: ['hci0'],
    });
    expect(status.devices[1]).toMatchObject({ known: 'pill', deviceType: 'PillG1', firmware: '20250319', sources: ['hci0', 'relay:shed'] });
    expect(status.notes).toEqual([{ at: START + 2500, text: 'Set it to 18 °C' }]);

    at(4000);
    expect((await recorder.stop()).state).toBe('stopped');
    expect(listeners[0]!.stop).toHaveBeenCalledTimes(1);
    // Nothing more once stopped.
    hear(5000, { address: GADGET, rssi: -40, manufacturer: new Map([[0xffff, bytes('ac')]]) });
    expect(recorder.status().devices[0]!.manufacturer).toEqual({ '0xffff': 'ab' });
    expect(() => recorder.note('Too late')).toThrow(RecordingError);

    const file = recorder.file([GADGET.toLowerCase(), PILL]);
    expect(file).toMatchObject({
      recording: 'RaptHooker Bluetooth recording',
      format: 1,
      hub: { version: '9.9.9', bluetooth: { state: 'scanning', mode: 'passive', adapters: ['hci0'], relays: 0 } },
      startedAt: new Date(START).toISOString(),
      stoppedAt: new Date(START + 4000).toISOString(),
      notes: [{ t: 2500, text: 'Set it to 18 °C' }],
    });
    expect(file.devices.map((d) => d.address)).toEqual([GADGET, PILL]);
    expect(file.devices[0]).toMatchObject({ heard: 3, rssi: { min: -50, max: -45 }, firstT: 1000, lastT: 3000, changesNotKept: 0 });
    expect(file.devices[0]!.changes).toEqual([
      { t: 1000, rssi: -50, source: 'hci0', name: 'Brew Gadget', manufacturer: { '0xffff': 'aa' } },
      { t: 3000, rssi: -47, manufacturer: { '0xffff': 'ab' }, serviceData: { fe95: '01' } },
    ]);
    expect(file.devices[1]!.changes.at(-1)).toEqual({
      t: 3600,
      rssi: null,
      source: 'relay:shed',
      manufacturer: { '0x454b': '473230323530333139' },
    });
    expect(JSON.stringify(file)).not.toContain(PHONE);

    // The file as downloaded: the same, with a change to a line.
    const text = recordingText(file);
    expect(JSON.parse(text)).toEqual(file);
    expect(text.split('\n').map((line) => line.trim())).toContain(
      '{"t":3000,"rssi":-47,"manufacturer":{"0xffff":"ab"},"serviceData":{"fe95":"01"}}',
    );
    expect(text).toContain('\n  "startedAt": "2026-12-03T09:00:00.000Z",\n');
  });

  it("records everything relays post, and carries on with them alone when the hub's Bluetooth can't record", async () => {
    const { recorder, scanner, at } = setup(() => "The hub's Bluetooth is switched off in Settings");
    const relays = scanner.relays;
    expect(relays.recording).toBe(false);
    expect((await recorder.start()).radioError).toBe("The hub's Bluetooth is switched off in Settings");
    expect(relays.recording).toBe(true);
    const pill = { address: PILL, rssi: -66, manufacturerData: { [RAPT_COMPANY_ID]: CAPTURED.metricsFalling } };
    // A device the hub doesn't know, which the hub itself leaves out: only a recording takes all of it.
    const gadget = {
      address: GADGET.toLowerCase(),
      rssi: -50,
      manufacturerData: { [0xffff]: 'aa' },
      serviceData: { '0000FE95-0000-1000-8000-00805F9B34FB': '01' },
      serviceUuids: ['FE95'],
      name: 'Brew Gadget',
    };

    at(1000);
    expect(relays.ingest('shed', [pill, gadget])).toEqual({ accepted: 1, ignored: 1, recording: true });
    expect(recorder.status().devices).toEqual([
      expect.objectContaining({
        address: GADGET,
        name: 'Brew Gadget',
        known: null,
        manufacturer: { '0xffff': 'aa' },
        serviceData: { '0000fe95-0000-1000-8000-00805f9b34fb': '01' },
        uuids: ['fe95'],
        sources: ['relay:shed'],
      }),
      // Once, though the hub read it as well.
      expect.objectContaining({ address: PILL, known: 'pill', heard: 1, sources: ['relay:shed'] }),
    ]);
    // A relay's batch can hold adverts heard before the recording started.
    at(2000);
    relays.ingest('shed', [{ ...pill, address: PHONE, ageMs: 5000 }]);
    expect(recorder.status().deviceCount).toBe(2);

    await recorder.stop();
    expect(relays.recording).toBe(false);
    relays.ingest('shed', [{ ...pill, address: PHONE }]);
    expect(recorder.status().deviceCount).toBe(2);
    expect(relays.listenerCount('raw')).toBe(0);
  });

  it("says when it couldn't listen, or stopped hearing, with the hub's Bluetooth", async () => {
    const failing = new FakeListener();
    failing.start.mockRejectedValueOnce(new Error('No Bluetooth adapter found'));
    const { recorder } = setup(() => failing);
    expect((await recorder.start()).radioError).toBe("Couldn't listen with the hub's Bluetooth: No Bluetooth adapter found");

    const { recorder: second, listeners } = setup();
    await second.start();
    listeners[0]!.emit('error', new Error('Lost the D-Bus connection: connection closed'));
    expect(second.status()).toMatchObject({ state: 'recording', radioError: 'Lost the D-Bus connection: connection closed' });
    expect(listeners[0]!.stop).toHaveBeenCalledTimes(1);
  });

  it('stops listening when Bluetooth is switched off, and stops by itself in time', async () => {
    vi.useFakeTimers();
    const { recorder, scanner, listeners } = setup();
    expect((await recorder.start(1)).endsAt).toBe(START + 60_000);
    scanner.emit('status', { ...scanner.status, state: 'off', offBy: 'settings' });
    expect(listeners[0]!.stop).toHaveBeenCalledTimes(1);
    expect(recorder.status()).toMatchObject({ state: 'recording', radioError: "The hub's Bluetooth was switched off" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(recorder.status().state).toBe('stopped');
    expect(scanner.listenerCount('status')).toBe(0);
  });

  it('runs one recording at a time, and forgets it when discarded', async () => {
    const { recorder, listeners, hear } = setup();
    expect(() => recorder.note('Nothing yet')).toThrow(expect.objectContaining({ statusCode: 409 }));
    expect(() => recorder.file([GADGET])).toThrow(expect.objectContaining({ statusCode: 404 }));
    await recorder.start();
    await expect(recorder.start()).rejects.toMatchObject({ statusCode: 409 });
    hear(1000, { address: GADGET, rssi: -50, manufacturer: new Map([[0xffff, bytes('aa')]]) });
    expect((await recorder.discard()).state).toBe('idle');
    expect(listeners[0]!.stop).toHaveBeenCalledTimes(1);
    expect(recorder.status()).toMatchObject({ startedAt: null, devices: [], deviceCount: 0, notes: [] });
    // Starting again begins afresh, with a new listener.
    await recorder.start();
    expect(listeners).toHaveLength(2);
    expect(recorder.status().deviceCount).toBe(0);
  });

  it('keeps to its limits on a busy street', async () => {
    const { recorder, hear } = setup();
    await recorder.start();
    for (let i = 0; i < 1001; i++) {
      const address = `02:00:00:00:${(i >> 8).toString(16).padStart(2, '0')}:${(i & 0xff).toString(16).padStart(2, '0')}`.toUpperCase();
      hear(1000, { address, rssi: -90 + (i % 40), manufacturer: new Map([[0x0006, bytes('01')]]) });
    }
    const status = recorder.status();
    expect(status).toMatchObject({ full: true, deviceCount: 1000 });
    expect(status.devices).toHaveLength(300);
    expect(status.devices[0]!.bestRssi).toBe(-51);
  });
});

const OBJECT_MANAGER = 'org.freedesktop.DBus.ObjectManager';
const PROPS = 'org.freedesktop.DBus.Properties';
const DEVICE = 'org.bluez.Device1';
const ADAPTER = 'org.bluez.Adapter1';

/** Just enough of the system bus and bluetoothd for the listener. */
class FakeBluez {
  readonly objects: Record<string, Record<string, Record<string, unknown>>> = {};
  readonly calls: { path: string; member: string; body: unknown[] }[] = [];
  readonly buses: (EventEmitter & { disconnected: boolean })[] = [];
  discoveryError: string | null = null;

  readonly dbus = {
    systemBus: () => {
      const bus = Object.assign(new EventEmitter(), {
        disconnected: false,
        call: async (msg: Message) => ({ body: this.handle(msg) }),
        disconnect: () => {
          bus.disconnected = true;
        },
      });
      this.buses.push(bus);
      return bus as unknown as MessageBus;
    },
    Message,
    Variant,
    MessageType,
  } as unknown as Dbus;

  addAdapter(name: string): void {
    this.objects[`/org/bluez/${name}`] = { [ADAPTER]: { Powered: new Variant('b', true) } };
  }

  callsTo(member: string): string[] {
    return this.calls.filter((c) => c.member === member).map((c) => c.path);
  }

  private handle(msg: Message): unknown[] {
    this.calls.push({ path: msg.path, member: msg.member, body: msg.body });
    if (msg.member === 'GetManagedObjects') return [this.objects];
    if (msg.member === 'StartDiscovery' && this.discoveryError) throw new DBusError(this.discoveryError, 'Not ready');
    return [];
  }

  signal(path: string, iface: string, member: string, signature: string, body: unknown[]): void {
    this.buses.at(-1)!.emit('message', Message.newSignal(path, iface, member, signature, body));
  }

  changed(path: string, iface: string, props: Record<string, Variant>): void {
    this.signal(path, PROPS, 'PropertiesChanged', 'sa{sv}as', [iface, props, []]);
  }
}

const devicePath = (adapter: string, address: string) => `/org/bluez/${adapter}/dev_${address.replace(/:/g, '_')}`;

describe('BlueZ listener for recordings', () => {
  function listen(adapters: string[] = ['hci0']) {
    const bluez = new FakeBluez();
    bluez.addAdapter('hci0');
    bluez.addAdapter('hci1');
    const heard: RawAdvert[] = [];
    const listener = new BluezListener(silent, { adapters, dbus: bluez.dbus, now: () => START });
    listener.on('advert', (a) => heard.push(a));
    return { bluez, listener, heard };
  }

  it("scans on a connection of its own with the hub's adapters, and hands on whatever it hears", async () => {
    const { bluez, listener, heard } = listen();
    const cached = devicePath('hci0', GADGET);
    bluez.objects[cached] = {
      [DEVICE]: {
        Address: new Variant('s', GADGET),
        AddressType: new Variant('s', 'public'),
        Name: new Variant('s', 'Brew Gadget'),
        ManufacturerData: new Variant('a{qv}', { 0xffff: new Variant('ay', bytes('cafe')) }),
      },
    };
    await listener.start();
    expect(bluez.buses).toHaveLength(1);
    const filter = bluez.calls.find((c) => c.member === 'SetDiscoveryFilter')!;
    expect(filter.path).toBe('/org/bluez/hci0');
    expect(filter.body[0]).toMatchObject({ Transport: { value: 'le' }, DuplicateData: { value: true } });
    expect(bluez.callsTo('StartDiscovery')).toEqual(['/org/bluez/hci0']);
    expect(bluez.calls.filter((c) => c.member === 'AddMatch').map((c) => c.body[0])).toContain(
      "type='signal',sender='org.bluez',interface='org.freedesktop.DBus.Properties',member='PropertiesChanged'",
    );

    // A device BlueZ already knew: only its signal strength is signalled, but what it advertises comes too.
    bluez.changed(cached, DEVICE, { RSSI: new Variant('n', -52) });
    expect(heard).toEqual([
      expect.objectContaining({
        address: GADGET,
        at: START,
        rssi: -52,
        addressType: 'public',
        name: 'Brew Gadget',
        manufacturer: new Map([[0xffff, bytes('cafe')]]),
        source: 'hci0',
      }),
    ]);
    // New data without a new signal strength.
    bluez.changed(cached, DEVICE, { ManufacturerData: new Variant('a{qv}', { 0xffff: new Variant('ay', bytes('cafd')) }) });
    expect(heard[1]).toMatchObject({ rssi: null, manufacturer: new Map([[0xffff, bytes('cafd')]]) });
    // Nothing advertised.
    bluez.changed(cached, DEVICE, { Connected: new Variant('b', false) });
    expect(heard).toHaveLength(2);

    // A new device, with service data, and one heard by an adapter the hub doesn't use.
    bluez.signal('/', OBJECT_MANAGER, 'InterfacesAdded', 'oa{sa{sv}}', [
      devicePath('hci0', PHONE),
      {
        [DEVICE]: {
          Address: new Variant('s', PHONE),
          RSSI: new Variant('n', -80),
          ServiceData: new Variant('a{sv}', { '0000FE95-0000-1000-8000-00805F9B34FB': new Variant('ay', bytes('3050')) }),
          UUIDs: new Variant('as', ['0000FE95-0000-1000-8000-00805F9B34FB']),
          TxPower: new Variant('n', 4),
        },
      },
    ]);
    bluez.changed(devicePath('hci1', PILL), DEVICE, { RSSI: new Variant('n', -60) });
    expect(heard).toHaveLength(3);
    expect(heard[2]).toMatchObject({
      address: PHONE,
      rssi: -80,
      serviceData: new Map([['0000fe95-0000-1000-8000-00805f9b34fb', bytes('3050')]]),
      uuids: ['0000fe95-0000-1000-8000-00805f9b34fb'],
      txPower: 4,
    });

    await listener.stop();
    expect(bluez.callsTo('StopDiscovery')).toEqual(['/org/bluez/hci0']);
    expect(bluez.buses[0]!.disconnected).toBe(true);
    bluez.changed(cached, DEVICE, { RSSI: new Variant('n', -40) });
    expect(heard).toHaveLength(3);
  });

  it('uses every adapter when the hub has none in use, and starts discovery again when it stops under it', async () => {
    const { bluez, listener } = listen([]);
    await listener.start();
    expect(bluez.callsTo('StartDiscovery')).toEqual(['/org/bluez/hci0', '/org/bluez/hci1']);
    bluez.changed('/org/bluez/hci1', ADAPTER, { Discovering: new Variant('b', false) });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(bluez.callsTo('StartDiscovery')).toEqual(['/org/bluez/hci0', '/org/bluez/hci1', '/org/bluez/hci1']);
    await listener.stop();
  });

  it("fails to start when it can't scan, closing its connection", async () => {
    const { bluez, listener } = listen(['hci2']);
    await expect(listener.start()).rejects.toThrow('No Bluetooth adapter found');
    expect(bluez.buses[0]!.disconnected).toBe(true);

    const busy = listen();
    busy.bluez.discoveryError = 'org.bluez.Error.NotReady';
    await expect(busy.listener.start()).rejects.toThrow('hci0: Not ready (org.bluez.Error.NotReady)');
    expect(busy.bluez.buses[0]!.disconnected).toBe(true);
  });

  it('says when its connection goes', async () => {
    const { bluez, listener } = listen();
    const errors: Error[] = [];
    listener.on('error', (err) => errors.push(err));
    await listener.start();
    bluez.buses[0]!.emit('error', new Error('connection reset'));
    expect(errors.map((e) => e.message)).toEqual(['Lost the D-Bus connection: connection reset']);
    await listener.stop();
  });
});

describe('Bluetooth recording routes', () => {
  async function routes() {
    const { recorder, listeners, hear } = setup();
    const app = Fastify();
    const isOwner = (req: FastifyRequest) => req.headers['x-owner'] === '1';
    bluetoothRoutes({
      app,
      s: { recorder },
      isOwner,
      owner: {
        preHandler: async (req: FastifyRequest, reply: FastifyReply) => {
          if (!isOwner(req)) return reply.code(403).send({ error: 'owner only' });
        },
      },
    } as unknown as RouteContext);
    await app.ready();
    return { app, listeners, hear };
  }
  const asOwner = { 'x-owner': '1' };

  it('records, takes notes and gives the devices picked as a file, for the owner only', async () => {
    const { app, hear } = await routes();
    expect((await app.inject({ url: '/api/bluetooth/recording' })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/bluetooth/recording' })).statusCode).toBe(403);
    expect((await app.inject({ url: '/api/bluetooth/recording', headers: asOwner })).json<BluetoothRecording>().state).toBe('idle');

    const started = await app.inject({ method: 'POST', url: '/api/bluetooth/recording', headers: asOwner, payload: { minutes: 10 } });
    expect(started.json<BluetoothRecording>()).toMatchObject({ state: 'recording', endsAt: START + 600_000 });
    expect((await app.inject({ method: 'POST', url: '/api/bluetooth/recording', headers: asOwner, payload: {} })).statusCode).toBe(409);

    hear(1000, { address: GADGET, rssi: -50, manufacturer: new Map([[0xffff, bytes('aa')]]) });
    hear(1000, { address: PHONE, rssi: -80, manufacturer: new Map([[0x004c, bytes('10')]]) });
    const noted = await app.inject({
      method: 'POST',
      url: '/api/bluetooth/recording/notes',
      headers: asOwner,
      payload: { text: ' In iced water ' },
    });
    expect(noted.json<BluetoothRecording>().notes).toEqual([{ at: START + 1000, text: 'In iced water' }]);
    expect(
      (await app.inject({ method: 'POST', url: '/api/bluetooth/recording/stop', headers: asOwner })).json<BluetoothRecording>().state,
    ).toBe('stopped');

    const file = await app.inject({ url: `/api/bluetooth/recording/file?devices=${GADGET},nonsense`, headers: asOwner });
    expect(file.headers['content-disposition']).toMatch(/^attachment; filename="rapthooker-bluetooth-\d{4}-\d\d-\d\d-\d{4}\.json"$/);
    expect(file.json<RecordingFile>().devices.map((d) => d.address)).toEqual([GADGET]);
    expect((await app.inject({ url: `/api/bluetooth/recording/file?devices=${GADGET}` })).statusCode).toBe(403);

    expect(
      (await app.inject({ method: 'DELETE', url: '/api/bluetooth/recording', headers: asOwner })).json<BluetoothRecording>().state,
    ).toBe('idle');
    expect((await app.inject({ url: '/api/bluetooth/recording/file?devices=', headers: asOwner })).statusCode).toBe(404);
    await app.close();
  });
});

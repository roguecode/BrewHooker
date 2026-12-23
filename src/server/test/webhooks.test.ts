import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PILL_MODEL,
  DEFAULT_WEBHOOK_OPTIONS,
  PRESETS,
  webhookImportSchema,
  type Brew,
  type Keg,
  type Pill,
  type PillModel,
  type Reading,
  type WebhookInput,
} from '@rapthooker/shared';
import { CATCH_UP_PER_MIN, WebhookService, maskWebhook } from '../webhooks.js';
import { AlertService } from '../alerts.js';
import { calibrate, type Derived, type MeasuredBy } from '../pills.js';
import { silent, tempStore } from './helpers.js';

let cleanup: (() => void) | undefined;
afterEach(() => cleanup?.());

const pill: Pill = {
  id: 'p1',
  kind: 'pill',
  address: '08:B6:1F:00:00:66',
  raptId: '08:B6:1F:00:00:64',
  name: 'Kveik',
  color: '#a78bfa',
  createdAt: 0,
  archived: false,
  offsets: { gravity: 0, temperature: 0 },
  model: DEFAULT_PILL_MODEL,
  order: 0,
  info: { firmware: null, deviceType: null, payloadVersion: 2 },
  live: {
    lastHeardAt: null,
    lastReadingAt: null,
    firstReadingAt: null,
    online: true,
    rssi: -50,
    intervalSec: 120,
    latest: null,
    computedVelocity: null,
    caught: null,
  },
  brew: null,
};

const MIN = 60_000;

/** A stored reading with nothing measured. */
const rawReading = (ts: number) => ({
  ts,
  sg: null,
  temp: null,
  velocity: null,
  battery: null,
  rssi: -50,
  x: null,
  y: null,
  z: null,
  flags: 0,
});

function setup(
  opts: {
    pills?: Pill[];
    hubName?: string;
    model?: PillModel;
    derivedAt?: (id: string, ts: number) => Derived;
    kegs?: { at(id: string, ts: number): Keg | null };
    measuredBy?: (id: string) => (ts: number) => MeasuredBy;
  } = {},
) {
  const t = tempStore();
  cleanup = t.cleanup;
  const list = opts.pills ?? [pill];
  let now = Date.UTC(2026, 9, 1, 12);
  const first: Reading = {
    ts: now,
    gravity: 1.04,
    temperature: 20,
    velocity: -5,
    battery: 90,
    rssi: -50,
    tilt: 40,
    x: 1,
    y: 2,
    z: 3,
    plausible: true,
    pillGravity: 1.04,
    pillVelocity: -5,
  };
  const readings = new Map<string, Reading>(list.map((p) => [p.id, first]));
  let brew: Brew | null = null;
  const fetchMock = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response('{"result":"OK"}', { status: 200 }));
  const svc = new WebhookService(
    t.store,
    {
      pills: {
        get: (id) => {
          const p = list.find((x) => x.id === id);
          return p ? { ...p, live: { ...p.live, latest: readings.get(id) ?? null } } : null;
        },
        activeIds: () => list.map((p) => p.id),
        latest: (id) => readings.get(id) ?? null,
        ...(opts.measuredBy ? { measuredBy: opts.measuredBy } : {}),
        ...(opts.model ? { model: () => opts.model! } : {}),
        ...(opts.derivedAt ? { derivedAt: opts.derivedAt } : {}),
      },
      brews: { activeFor: () => brew },
      kegs: opts.kegs,
      clockTrusted: () => true,
      fetch: fetchMock as unknown as typeof fetch,
      now: () => now,
      version: 'test',
      hubName: () => opts.hubName ?? 'RaptHooker',
    },
    silent,
  );
  svc.load();
  return {
    store: t.store,
    svc,
    fetchMock,
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
    /** A new reading now, 1 point lower. */
    newReading: (id = 'p1') => {
      const r = readings.get(id)!;
      readings.set(id, { ...r, ts: now, gravity: Math.round((r.gravity! - 0.001) * 1e6) / 1e6 });
    },
    /** A new reading now with these values. */
    setReading: (change: Partial<Reading>, id = 'p1') => readings.set(id, { ...readings.get(id)!, ts: now, ...change }),
    /** Stores a reading (catch-up reads them from the database) and makes it the pill's latest. */
    record: (sg: number, id = 'p1') => {
      const raw = { ts: now, sg, temp: 20, velocity: null, battery: 90, rssi: -50, x: 0, y: 0, z: 1000, flags: 0 };
      t.store.addReading(id, raw);
      readings.set(id, calibrate(raw, { gravity: 0, temperature: 0 }));
    },
    setLatest: (r: Reading, id = 'p1') => readings.set(id, r),
    setBrew: (b: Brew | null) => (brew = b),
    run: async () => {
      await svc.tick();
      await svc.idle();
    },
    /** Request bodies sent so far, parsed. */
    bodies: () => fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)) as Record<string, unknown>),
  };
}

const brewfather = (): WebhookInput => {
  const p = PRESETS.find((x) => x.id === 'brewfather')!;
  return {
    name: 'Brewfather',
    enabled: true,
    preset: p.id,
    url: 'https://log.brewfather.net/stream?id=abc',
    method: p.method,
    headers: [],
    bodyFormat: p.bodyFormat,
    body: p.body,
    intervalMin: 15,
    pillIds: 'all',
    onlyDuringBrew: false,
    onlyNewReadings: true,
    gravityUnit: 'sg',
    temperatureUnit: 'C',
    timeoutSec: 10,
    skipImplausible: true,
    batch: false,
    batchBody: '',
    minChangeGravity: null,
    minChangeTemp: null,
    maxSilenceMin: null,
    pausedUntil: null,
    catchUp: false,
  };
};

const custom = (): WebhookInput => ({
  ...brewfather(),
  name: 'Mine',
  preset: 'custom',
  url: 'https://example.com/hook',
  body: '{"name": "{{name}}", "ts": {{timestamp_ms}}, "sg": {{gravity_sg}}}',
});

describe('webhook scheduler', () => {
  it('sends the latest reading once per interval', async () => {
    const t = setup();
    const hook = t.svc.create(brewfather());
    await t.svc.tick();
    await t.svc.idle();
    expect(t.fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = t.fetchMock.mock.calls[0]!;
    expect(url).toBe('https://log.brewfather.net/stream?id=abc');
    expect(JSON.parse(String(init?.body))).toMatchObject({ name: 'Kveik', gravity: 1.04, temp: 20 });
    expect(new Headers(init?.headers).get('content-type')).toBe('application/json');

    // New readings inside the interval wait for it.
    t.advance(5 * 60_000);
    t.newReading();
    await t.svc.tick();
    await t.svc.idle();
    expect(t.fetchMock).toHaveBeenCalledTimes(1);
    t.advance(10 * 60_000 + 10_000);
    await t.svc.tick();
    await t.svc.idle();
    expect(t.fetchMock).toHaveBeenCalledTimes(2);

    // Nothing new: nothing sent.
    t.advance(20 * 60_000);
    await t.svc.tick();
    await t.svc.idle();
    expect(t.fetchMock).toHaveBeenCalledTimes(2);
    expect(t.svc.get(hook.id)!.status.sent24h).toBe(2);
  });

  it('carries on after a restart without sending again early', async () => {
    const t = setup();
    t.svc.create(brewfather());
    await t.svc.tick();
    await t.svc.idle();
    const again = new WebhookService(
      t.store,
      {
        pills: {
          get: () => pill,
          activeIds: () => ['p1'],
          latest: () => ({
            ts: Date.UTC(2026, 9, 1, 12, 1),
            gravity: 1.03,
            temperature: 20,
            velocity: null,
            battery: 90,
            rssi: -50,
            tilt: 40,
            x: 1,
            y: 2,
            z: 3,
            plausible: true,
            pillGravity: 1.04,
            pillVelocity: null,
          }),
        },
        brews: { activeFor: () => null },
        clockTrusted: () => true,
        fetch: t.fetchMock as unknown as typeof fetch,
        now: () => Date.UTC(2026, 9, 1, 12, 2),
        version: 'test',
      },
      silent,
    );
    again.load();
    await again.tick();
    await again.idle();
    expect(t.fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries failures with a backoff', async () => {
    const t = setup();
    t.fetchMock.mockResolvedValueOnce(new Response('nope', { status: 500 }));
    const hook = t.svc.create(brewfather());
    await t.svc.tick();
    await t.svc.idle();
    expect(t.svc.get(hook.id)!.status).toMatchObject({ lastOk: false, lastHttpStatus: 500 });
    t.advance(30_000);
    await t.svc.tick();
    await t.svc.idle();
    expect(t.fetchMock).toHaveBeenCalledTimes(1);
    t.advance(31_000);
    await t.svc.tick();
    await t.svc.idle();
    expect(t.fetchMock).toHaveBeenCalledTimes(2);
    expect(t.svc.get(hook.id)!.status.lastOk).toBe(true);
  });

  it('only sends while a brew runs when asked to, and skips disabled webhooks', async () => {
    const t = setup();
    t.svc.create({ ...brewfather(), onlyDuringBrew: true });
    t.svc.create({ ...brewfather(), enabled: false });
    await t.svc.tick();
    await t.svc.idle();
    expect(t.fetchMock).not.toHaveBeenCalled();
    t.setBrew({
      id: 'b',
      pillId: 'p1',
      name: 'B',
      style: 'APA',
      notes: '',
      og: null,
      targetFg: null,
      startedAt: 0,
      endedAt: null,
      fg: null,
      stats: {} as Brew['stats'],
      events: [],
    });
    await t.svc.tick();
    await t.svc.idle();
    expect(t.fetchMock).toHaveBeenCalledTimes(1);
  });

  it('logs deliveries and hides secrets from viewers', async () => {
    const t = setup();
    const hook = t.svc.create({ ...brewfather(), headers: [{ name: 'X-Key', value: 'secret' }] });
    await t.svc.tick();
    await t.svc.idle();
    const log = t.svc.deliveries(hook.id);
    expect(log[0]).toMatchObject({ ok: true, status: 200, responseBody: '{"result":"OK"}' });
    const masked = maskWebhook(t.svc.get(hook.id)!);
    expect(masked.url).not.toContain('abc');
    expect(masked.headers[0]!.value).not.toBe('secret');
    expect(masked.body).toBe('');
  });

  it('sends a header with an emoji in it as UTF-8 rather than failing', async () => {
    const t = setup({ pills: [{ ...pill, name: 'Kveik 🍺 Weißbier' }] });
    const hook = t.svc.create({ ...brewfather(), headers: [{ name: 'X-Device', value: '{{name}}' }] });
    await t.run();
    expect(t.svc.deliveries(hook.id)[0]).toMatchObject({ ok: true });
    const sent = new Headers(t.fetchMock.mock.calls[0]![1]?.headers).get('x-device')!;
    // Headers hold one byte per character: these are the UTF-8 bytes.
    expect(Buffer.from(sent, 'latin1').toString('utf8')).toBe('Kveik 🍺 Weißbier');
  });

  it('reports timeouts and network errors without leaking the URL', async () => {
    const t = setup();
    t.fetchMock.mockRejectedValueOnce(
      Object.assign(new Error('fetch failed'), { cause: { code: 'ENOTFOUND', message: 'getaddrinfo ENOTFOUND x' } }),
    );
    const d = await t.svc.test(brewfather(), null, 'p1');
    expect(d).toMatchObject({ ok: false, error: 'getaddrinfo ENOTFOUND x' });
    t.fetchMock.mockRejectedValueOnce(
      new TypeError('Request cannot be constructed from a URL that includes credentials: https://a:b@x/?key=abc'),
    );
    const hook = t.svc.create({ ...brewfather(), url: 'https://log.brewfather.net/stream?id=abc' });
    await t.svc.idle();
    const status = t.svc.get(hook.id)!.status;
    expect(status.lastError).not.toContain('key=abc');
    expect(maskWebhook(t.svc.get(hook.id)!).status.lastError).toBe('Send failed');
  });
});

describe('webhook options', () => {
  it('gives webhooks saved before the newer options their defaults', async () => {
    const t = setup();
    const { skipImplausible: _a, batch: _b, batchBody: _c, minChangeGravity: _d, minChangeTemp: _e, ...rest } = brewfather();
    const { maxSilenceMin: _f, pausedUntil: _g, catchUp: _h, ...old } = rest;
    t.store.saveWebhook('old', old, 1, 1);
    t.svc.load();
    expect(t.svc.get('old')).toMatchObject({ ...DEFAULT_WEBHOOK_OPTIONS, name: 'Brewfather', enabled: true });
    await t.run();
    expect(t.fetchMock).toHaveBeenCalledTimes(1);
  });

  it('skips readings that look wrong, without counting it as a failure', async () => {
    const t = setup();
    t.setReading({ plausible: false });
    const hook = t.svc.create(brewfather());
    await t.run();
    expect(t.fetchMock).not.toHaveBeenCalled();
    let status = t.svc.get(hook.id)!.status;
    expect(status.pills[0]!.skipped).toMatch(/looks wrong/);
    expect(status).toMatchObject({ lastOk: null, failed24h: 0 });
    expect(t.svc.deliveries(hook.id)).toEqual([]);

    // Someone who wants everything gets it anyway.
    t.svc.create({ ...brewfather(), name: 'Everything', skipImplausible: false });
    await t.run();
    expect(t.fetchMock).toHaveBeenCalledTimes(1);

    t.advance(MIN);
    t.setReading({ plausible: true, gravity: 1.039 });
    await t.run();
    expect(t.fetchMock).toHaveBeenCalledTimes(2);
    status = t.svc.get(hook.id)!.status;
    expect(status.pills[0]!.skipped).toBeNull();
    expect(status.lastOk).toBe(true);
  });

  it('sends every pill in one request in batch mode', async () => {
    const stout: Pill = { ...pill, id: 'p2', name: 'Stout', address: '08:B6:1F:00:00:77' };
    const t = setup({ pills: [pill, stout], hubName: 'Cellar' });
    const input: WebhookInput = {
      ...custom(),
      batch: true,
      body: '{"name": "{{name}}", "sg": {{gravity_sg}}}',
      batchBody: '{"hub": "{{hub_name}}", "count": {{count}}, "readings": [{{items}}]}',
    };
    expect(JSON.parse(t.svc.preview(input, null).body!)).toMatchObject({ count: 2 });
    const text = t.svc.preview({ ...input, bodyFormat: 'text', body: '{{name}}: {{gravity_sg}}', batchBody: 'Readings\n{{items}}' }, null);
    expect(text.body).toBe('Readings\nKveik: 1.04\nStout: 1.04');

    const hook = t.svc.create(input);
    await t.run();
    expect(t.fetchMock).toHaveBeenCalledTimes(1);
    expect(t.bodies()[0]).toEqual({
      hub: 'Cellar',
      count: 2,
      readings: [
        { name: 'Kveik', sg: 1.04 },
        { name: 'Stout', sg: 1.04 },
      ],
    });
    expect(
      t.store
        .webhookStates(hook.id)
        .map((s) => s.pill_id)
        .sort(),
    ).toEqual(['p1', 'p2']);

    // Once per interval, with only the pills that have something new.
    t.advance(5 * MIN);
    t.newReading('p2');
    await t.run();
    expect(t.fetchMock).toHaveBeenCalledTimes(1);
    t.advance(10 * MIN + 10_000);
    await t.run();
    expect(t.fetchMock).toHaveBeenCalledTimes(2);
    expect(t.bodies()[1]).toEqual({ hub: 'Cellar', count: 1, readings: [{ name: 'Stout', sg: 1.039 }] });
    t.advance(20 * MIN);
    await t.run();
    expect(t.fetchMock).toHaveBeenCalledTimes(2);
  });

  it('only sends big enough changes, but at least every maxSilenceMin', async () => {
    const t = setup();
    const hook = t.svc.create({ ...brewfather(), minChangeGravity: 2, minChangeTemp: 1, maxSilenceMin: 120 });
    await t.run();
    expect(t.fetchMock).toHaveBeenCalledTimes(1);
    const step = async (change: Partial<Reading>, ms = 16 * MIN) => {
      t.advance(ms);
      t.setReading(change);
      await t.run();
    };

    await step({ gravity: 1.0395, temperature: 20.4 });
    expect(t.fetchMock).toHaveBeenCalledTimes(1);
    expect(t.svc.get(hook.id)!.status.pills[0]!.skipped).toMatch(/gravity moves 2 points or the temperature 1 °C/);
    await step({ gravity: 1.0385, temperature: 19.5 });
    expect(t.fetchMock).toHaveBeenCalledTimes(1);
    await step({ gravity: 1.0379 });
    expect(t.fetchMock).toHaveBeenCalledTimes(2);
    expect(t.svc.get(hook.id)!.status.pills[0]!.skipped).toBeNull();

    // A big change still waits for the interval.
    await step({ temperature: 22 }, 5 * MIN);
    expect(t.fetchMock).toHaveBeenCalledTimes(2);
    await step({}, 11 * MIN);
    expect(t.fetchMock).toHaveBeenCalledTimes(3);

    // Small changes stay quiet until two hours have gone by without a send.
    for (let i = 0; i < 7; i++) await step({ gravity: 1.0379 - (i % 2) * 0.0001 });
    expect(t.fetchMock).toHaveBeenCalledTimes(3);
    await step({ gravity: 1.0378 });
    expect(t.fetchMock).toHaveBeenCalledTimes(4);
  });

  it('pauses for a while or until resumed', async () => {
    const t = setup();
    const hook = t.svc.create(brewfather());
    await t.run();
    const until = t.now() + 60 * MIN;
    expect(t.svc.pause(hook.id, until).pausedUntil).toBe(until);
    t.advance(20 * MIN);
    t.newReading();
    await t.run();
    expect(t.fetchMock).toHaveBeenCalledTimes(1);
    t.advance(41 * MIN);
    t.newReading();
    await t.run();
    expect(t.fetchMock).toHaveBeenCalledTimes(2);

    t.svc.pause(hook.id, Date.UTC(9999, 0, 1));
    t.advance(20 * MIN);
    t.newReading();
    await t.run();
    expect(t.fetchMock).toHaveBeenCalledTimes(2);
    expect(t.svc.pause(hook.id, null).pausedUntil).toBeNull();
    await t.run();
    expect(t.fetchMock).toHaveBeenCalledTimes(3);
  });

  it('duplicates a webhook, switched off', () => {
    const t = setup();
    const hook = t.svc.create(brewfather());
    const copy = t.svc.duplicate(hook.id);
    expect(copy).toMatchObject({ name: 'Brewfather (copy)', enabled: false, url: hook.url, body: hook.body });
    expect(copy.id).not.toBe(hook.id);
    expect(t.svc.list()).toHaveLength(2);
  });

  it('exports webhooks with their secrets and imports them switched off', () => {
    const t = setup();
    t.svc.create({ ...brewfather(), headers: [{ name: 'X-Key', value: 'secret' }] });
    t.svc.create({ ...brewfather(), name: 'Gone pill', pillIds: ['p9'] });
    t.svc.create({ ...brewfather(), name: 'Mixed', pillIds: ['p1', 'p9'], batch: true, batchBody: '[{{items}}]' });
    const file = JSON.parse(JSON.stringify(t.svc.exportAll())) as unknown;
    expect(file).toMatchObject({ app: 'rapthooker', kind: 'webhooks', version: 1 });
    expect(JSON.stringify(file)).toContain('secret');

    const created = t.svc.importAll(webhookImportSchema.parse(file).webhooks as WebhookInput[]);
    expect(created.map((w) => [w.name, w.enabled, w.pillIds])).toEqual([
      ['Brewfather', false, 'all'],
      ['Gone pill', false, 'all'],
      ['Mixed', false, ['p1']],
    ]);
    expect(created[0]!.headers).toEqual([{ name: 'X-Key', value: 'secret' }]);
    expect(created[2]).toMatchObject({ batch: true, batchBody: '[{{items}}]' });
    expect(t.svc.list()).toHaveLength(6);
  });

  it('catches up after an outage: oldest first, one reading per interval, rate-limited', async () => {
    const t = setup();
    const start = t.now();
    t.record(1.05);
    const hook = t.svc.create({ ...custom(), catchUp: true });
    await t.run();
    expect(t.fetchMock).toHaveBeenCalledTimes(1);

    // Three hours of failures, with a reading every 5 minutes.
    t.fetchMock.mockImplementation(async () => new Response('down', { status: 503 }));
    for (let i = 1; i <= 36; i++) {
      t.advance(5 * MIN);
      t.record(1.05 - i * 0.0002);
      await t.run();
    }
    expect(t.svc.get(hook.id)!.status.lastOk).toBe(false);
    const before = t.fetchMock.mock.calls.length;
    const sent = () =>
      t
        .bodies()
        .slice(before)
        .map((b) => b.ts);
    const windowEnd = (k: number) => start + k * 15 * MIN;
    const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => windowEnd(from + i));

    // Back up: the missed readings go first, at most CATCH_UP_PER_MIN a minute.
    t.fetchMock.mockImplementation(async () => new Response('ok'));
    const { retry_at } = t.store.webhookStates(hook.id)[0]!;
    t.advance(retry_at! - t.now() + 1000);
    await t.run();
    expect(CATCH_UP_PER_MIN).toBe(10);
    expect(sent()).toEqual(range(1, 10));
    t.advance(MIN + 1000);
    await t.run();
    expect(sent()).toEqual(range(1, 11));

    // Then back to normal: the latest reading once the interval is up.
    t.advance(10 * MIN);
    await t.run();
    expect(sent()).toHaveLength(11);
    t.advance(5 * MIN + 10_000);
    await t.run();
    expect(sent()).toEqual([...range(1, 11), start + 180 * MIN]);
    expect(t.svc.get(hook.id)!.status.lastOk).toBe(true);
  });

  it("doesn't replay the time a webhook was switched off", async () => {
    const t = setup();
    const start = t.now();
    t.record(1.05);
    const hook = t.svc.create({ ...custom(), catchUp: true });
    await t.run();
    t.fetchMock.mockImplementation(async () => new Response('down', { status: 503 }));
    for (let i = 1; i <= 12; i++) {
      t.advance(5 * MIN);
      t.record(1.05 - i * 0.0002);
      await t.run();
    }
    t.svc.setEnabled(hook.id, false);
    const before = t.fetchMock.mock.calls.length;
    t.fetchMock.mockImplementation(async () => new Response('ok'));
    t.advance(MIN);
    t.svc.setEnabled(hook.id, true);
    await t.run();
    t.advance(MIN);
    await t.run();
    expect(
      t
        .bodies()
        .slice(before)
        .map((b) => b.ts),
    ).toEqual([start + 60 * MIN]);
  });

  it('replays a missed reading of a keg with the beer and the keg that were on then', async () => {
    const start = Date.UTC(2026, 9, 1, 12);
    const beer = (name: string, startVolume: number) => ({ id: name, name, startVolume, keggedAt: start, abv: null }) as unknown as Keg;
    const scale = { container: 'keg' as const, capacityG: 19_190, density: 1 };
    const platform: Pill = { ...pill, kind: 'scale', keg: beer('Pale', 18) };
    const t = setup({
      pills: [platform],
      kegs: { at: (_id, ts) => (ts < start + 65 * MIN ? beer('Pale', 18) : beer('Stout', 9)) },
      measuredBy: () => (ts) => ({ platform: { ...scale, emptyG: ts < start + 65 * MIN ? 5000 : 3000 } }),
    });
    const weigh = (weight: number) => {
      const raw = { ...rawReading(t.now()), weight };
      t.store.addReading('p1', raw);
      const emptyG = t.now() < start + 65 * MIN ? 5000 : 3000;
      t.setLatest(calibrate(raw, { gravity: 0, temperature: 0 }, undefined, undefined, undefined, { ...scale, emptyG }));
    };
    weigh(23_000);
    t.svc.create({ ...custom(), catchUp: true, body: '{"keg": "{{keg_name}}", "left": {{keg_left_l}}, "poured": {{keg_poured_l}}}' });
    await t.run();
    t.fetchMock.mockImplementation(async () => new Response('', { status: 500 }));
    // The hub on the other side is away while the Pale is poured from and then swapped for the Stout.
    for (const weight of [20_000, 20_000, 20_000, 20_000, 12_000, 11_000]) {
      t.advance(15 * MIN);
      if (weight === 12_000) platform.keg = beer('Stout', 9);
      weigh(weight);
      await t.run();
    }
    const before = t.fetchMock.mock.calls.length;
    t.fetchMock.mockImplementation(async () => new Response('', { status: 200 }));
    t.advance(61 * MIN);
    weigh(11_000);
    await t.run();
    const sent = t.bodies().slice(before);
    // Its newest reading can be from before a keg up too: it was still the beer before's.
    t.setLatest({
      ...calibrate({ ...rawReading(start + 64 * MIN), weight: 6000 }, { gravity: 0, temperature: 0 }),
      volume: 3,
      contents: 3000,
    });
    const test = await t.svc.test({ ...custom(), body: '{"keg": "{{keg_name}}", "left": {{keg_left_l}}}' }, null, 'p1');
    expect(JSON.parse(test.requestBody ?? '')).toEqual({ keg: 'Pale', left: 1 });
    expect(t.bodies()[0]).toEqual({ keg: 'Pale', left: 18, poured: 0 });
    expect(sent[0]).toEqual({ keg: 'Pale', left: 15, poured: 3 });
    expect(sent.at(-1)).toEqual({ keg: 'Stout', left: 8, poured: 1 });
  });

  it("replays a Pressure Controller's missed readings with their pressure", async () => {
    const t = setup({ pills: [{ ...pill, kind: 'pressure-controller' }] });
    const press = (pressure: number) => {
      const raw = { ...rawReading(t.now()), pressure };
      t.store.addReading('p1', raw);
      t.setLatest(calibrate(raw, { gravity: 0, temperature: 0 }));
    };
    press(100);
    t.svc.create({ ...custom(), catchUp: true, body: '{"pressure": {{pressure_kpa}}}' });
    await t.run();
    t.fetchMock.mockImplementation(async () => new Response('', { status: 500 }));
    for (const kpa of [110, 120]) {
      t.advance(15 * MIN);
      press(kpa);
      await t.run();
    }
    const before = t.fetchMock.mock.calls.length;
    t.fetchMock.mockImplementation(async () => new Response('', { status: 200 }));
    t.advance(61 * MIN);
    press(130);
    await t.run();
    expect(t.bodies()[before]).toEqual({ pressure: 110 });
  });

  it("replays missed readings with RaptHooker's velocity when the pill uses it", async () => {
    const derivedAt = vi.fn((_id: string, _ts: number): Derived => ({ velocity: -3.5, smoothed: null, caught: null }));
    const t = setup({ model: { ...DEFAULT_PILL_MODEL, velocitySource: 'computed' }, derivedAt });
    const start = t.now();
    t.record(1.05);
    const hook = t.svc.create({ ...custom(), catchUp: true, body: '{"ts": {{timestamp_ms}}, "velocity": {{velocity}}}' });
    await t.run();
    t.fetchMock.mockImplementation(async () => new Response('down', { status: 503 }));
    for (let i = 1; i <= 6; i++) {
      t.advance(5 * MIN);
      t.record(1.05 - i * 0.0002);
      await t.run();
    }
    const before = t.fetchMock.mock.calls.length;
    t.fetchMock.mockImplementation(async () => new Response('ok'));
    const { retry_at } = t.store.webhookStates(hook.id)[0]!;
    t.advance(retry_at! - t.now() + 1000);
    await t.run();
    expect(t.bodies()[before]).toEqual({ ts: start + 15 * MIN, velocity: -3.5 });
    expect(derivedAt).toHaveBeenCalledWith('p1', start + 15 * MIN);
  });
});

describe('alerts', () => {
  it('fires once when the temperature goes too high and clears with hysteresis', () => {
    const t = tempStore();
    cleanup = t.cleanup;
    let temperature = 20;
    const sent: string[] = [];
    const alerts = new AlertService(
      t.store,
      {
        pills: {
          get: () => pill,
          activeIds: () => ['p1'],
          latest: () => ({
            ts: Date.now(),
            gravity: 1.04,
            temperature,
            velocity: null,
            battery: 90,
            rssi: -50,
            tilt: 40,
            x: 1,
            y: 2,
            z: 3,
            plausible: true,
            pillGravity: 1.04,
            pillVelocity: null,
          }),
          lastHeardAt: () => Date.now(),
          offsets: () => ({ gravity: 0, temperature: 0 }),
        },
        brews: { activeFor: () => null },
        units: () => ({ temperature: 'C', gravity: 'sg' }),
      },
      { send: async (m) => void sent.push(m.body) },
      silent,
    );
    alerts.load();
    alerts.create({
      name: 'Too warm',
      enabled: true,
      pillIds: 'all',
      kind: 'temp_above',
      threshold: 22,
      hours: 48,
      onlyDuringBrew: false,
      cooldownMin: 0,
      channelIds: 'all',
    });
    temperature = 23;
    alerts.evaluatePill('p1');
    alerts.evaluatePill('p1');
    expect(sent).toEqual(['Kveik is at 23.0 °C, above 22.0 °C']);
    temperature = 21.8;
    alerts.evaluatePill('p1');
    expect(alerts.list()[0]!.active).toEqual(['p1']);
    temperature = 21.4;
    alerts.evaluatePill('p1');
    expect(alerts.list()[0]!.active).toEqual([]);
    expect(alerts.events(10).map((e) => e.kind)).toEqual(['resolved', 'fired']);
  });
});

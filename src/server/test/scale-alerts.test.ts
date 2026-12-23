import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_WEBHOOK_OPTIONS, scaleAddress, type AlertRuleInput, type ScaleLive, type WebhookInput } from '@rapthooker/shared';
import { AlertService } from '../alerts.js';
import { BrewService } from '../brews.js';
import { ClockGuard } from '../clock.js';
import { KegService } from '../kegs.js';
import { statePayload } from '../mqtt.js';
import { PillService } from '../pills.js';
import { WebhookService } from '../webhooks.js';
import { silent, tempStore } from './helpers.js';

const MIN = 60_000;
let cleanup: (() => void) | undefined;
afterEach(() => cleanup?.());

function setup() {
  const t = tempStore();
  cleanup = t.cleanup;
  let now = Date.UTC(2026, 10, 3, 12);
  const events: string[] = [];
  const start = () => {
    const clock = new ClockGuard({ syncFile: null, maxWaitMs: 0, now: () => now, mono: () => now });
    const pills = new PillService(t.store, clock, silent, () => now);
    const brews = new BrewService(t.store, pills, silent);
    pills.brewOf = (id) => brews.activeFor(id);
    const kegs = new KegService(t.store, pills, silent, () => now);
    pills.load();
    brews.load();
    kegs.load();
    const alerts = new AlertService(
      t.store,
      { pills, brews, units: () => ({ temperature: 'C', gravity: 'sg' }), now: () => now },
      { send: async () => undefined },
      silent,
    );
    alerts.load();
    alerts.on('event', (e: { kind: string; message: string }) => events.push(`${e.kind}: ${e.message}`));
    const webhooks = new WebhookService(
      t.store,
      {
        pills,
        brews,
        kegs,
        clockTrusted: () => true,
        version: 't',
        now: () => now,
        fetch: (async () => new Response('ok')) as typeof fetch,
      },
      silent,
    );
    webhooks.load();
    pills.on('reading', (id: string) => alerts.evaluatePill(id));
    return { pills, kegs, alerts, webhooks };
  };
  const live = (over: Partial<ScaleLive> = {}): ScaleLive => ({
    at: now,
    ok: true,
    stable: true,
    removed: false,
    fault: false,
    low: false,
    empty: false,
    leak: false,
    lossRate: null,
    grossG: null,
    day: null,
    ...over,
  });
  return { ...t, start, events, live, now: () => now, advance: (ms: number) => (now += ms) };
}

const low: AlertRuleInput = {
  name: 'Low',
  kind: 'fill_below',
  threshold: 15,
  hours: 24,
  pillIds: 'all',
  onlyDuringBrew: false,
  enabled: true,
  cooldownMin: 0,
  channelIds: 'all',
} as AlertRuleInput;

const hook: WebhookInput = {
  ...DEFAULT_WEBHOOK_OPTIONS,
  name: 'h',
  url: 'https://x.test/',
  method: 'POST',
  headers: [],
  contentType: 'text/plain',
  body: 'c={{contents_g}} f={{fill_percent}} v={{volume_l}} left={{keg_left_l}}',
  pillIds: 'all',
  enabled: false,
} as unknown as WebhookInput;

/** 14.4 L in a 19 L keg, then it's lifted off for a few minutes. */
function lifted() {
  const t = setup();
  const hub = t.start();
  const { id } = hub.pills.adopt(scaleAddress('3c84279a1b2c', 0), { name: 'Keezer', scale: { container: 'keg' } });
  hub.pills.setPlatform(id, { emptyG: 4800, capacityG: 19_190, calibrated: true });
  hub.pills.scaleHeard(id, t.live({ grossG: 19_300 }), t.now(), -50);
  hub.pills.scaleReadings(id, [{ ts: t.now(), weight: 19_300 }], -50);
  hub.kegs.start(id, { name: 'Pale' });
  hub.alerts.create(low);
  t.advance(MIN);
  hub.pills.scaleHeard(id, t.live({ removed: true, grossG: 0 }), t.now(), -50);
  hub.pills.scaleReadings(id, [{ ts: t.now(), weight: 0 }], -50);
  hub.alerts.evaluateAll();
  expect(t.events).toEqual([]);
  expect(hub.pills.latest(id)).toMatchObject({ weight: 0, contents: null, fill: null });
  return { t, hub, id };
}

describe('a container lifted off a scale', () => {
  it("isn't running low once it's back, before the next minute is logged", () => {
    const { t, hub, id } = lifted();
    // Put back 20 s later: the scale says so at once ('placed'); the next logged minute is still to come.
    t.advance(20_000);
    hub.pills.scaleHeard(id, t.live({ grossG: 19_300 }), t.now(), -50);
    t.advance(10_000);
    hub.alerts.evaluateAll();
    t.advance(30_000);
    hub.pills.scaleReadings(id, [{ ts: t.now(), weight: 19_300 }], -50);
    expect(t.events).toEqual([]);
  });

  it("isn't running low, or less than empty over MQTT, when the hub starts while it's off", () => {
    const { t, id } = lifted();
    t.advance(MIN);
    const again = t.start();
    const pill = again.pills.get(id)!;
    const mqtt = statePayload(pill, pill.live.latest!);
    again.alerts.evaluateAll();
    expect({ events: t.events, contents: mqtt.contents, fill: mqtt.fill, volume: mqtt.volume }).toEqual({
      events: [],
      contents: null,
      fill: null,
      volume: null,
    });
  });

  it('has nothing about what is in it in webhooks', () => {
    const { hub, id } = lifted();
    const sent = hub.webhooks.preview(hook, id);
    expect(sent.body).toBe('c= f= v= left=');
  });

  it("isn't running low when it was off for part of a minute, which the scale logs the average of", () => {
    const { t, hub, id } = lifted();
    // Off for the first 40 s of this minute, back on for the last 20: the scale logs 19,300 g x 20/60.
    t.advance(40_000);
    hub.pills.scaleHeard(id, t.live({ grossG: 19_300 }), t.now(), -50);
    t.advance(20_000);
    hub.pills.scaleHeard(id, t.live({ grossG: 19_300 }), t.now(), -50);
    hub.pills.scaleReadings(id, [{ ts: t.now(), weight: 6433.3 }], -50);
    t.advance(MIN);
    hub.pills.scaleReadings(id, [{ ts: t.now(), weight: 19_300 }], -50);
    expect(t.events).toEqual([]);
  });

  it("shows what's going in while it's filled as soon as it's back, though what's logged lags behind", () => {
    const { t, hub, id } = lifted();
    let weight = 4800;
    const seen: (number | null)[] = [];
    for (let i = 0; i < 4; i++) {
      t.advance(MIN);
      weight += 1500;
      hub.pills.scaleHeard(id, t.live({ grossG: weight, stable: false }), t.now(), -50);
      hub.pills.scaleReadings(id, [{ ts: t.now(), weight: weight - 750 }], -50);
      seen.push(hub.pills.latest(id)!.contents ?? null);
    }
    expect(seen).toEqual([null, 2250, 3750, 5250]);
  });

  it('leaves a hole in the volume on its chart, not less than empty', () => {
    const { t, hub, id } = lifted();
    const h = hub.pills.withContents(
      t.store.history(id, t.now() - 10 * MIN, t.now(), { maxPoints: 500, gapMs: 600_000, offsets: { gravity: 0, temperature: 0 } }),
    );
    expect(h.volume).toEqual([14.356, null]);
  });
});

describe('alerts about a scale', () => {
  it("lets go of a temperature alert from an older version, which took a scale's missing temperature for 0 °C", () => {
    const t = setup();
    const hub = t.start();
    const { id } = hub.pills.adopt(scaleAddress('3c84279a1b2c', 0), { name: 'Keezer', scale: { container: 'keg' } });
    hub.pills.scaleReadings(id, [{ ts: t.now(), weight: 19_300 }], -50);
    const rule = hub.alerts.create({ ...low, name: 'Cold', kind: 'temp_below', threshold: 2 });
    // What 0.13.0 leaves: it reads the platform's missing temperature as 0 °C.
    t.store.saveAlertState(rule.id, id, true, t.now());
    const again = t.start();
    t.advance(MIN);
    again.pills.scaleReadings(id, [{ ts: t.now(), weight: 19_300 }], -50);
    again.alerts.evaluateAll();
    expect(again.alerts.list()[0]!.active).toEqual([]);
  });

  it('goes off again for a new cylinder that leaks too', () => {
    const t = setup();
    const hub = t.start();
    const { id } = hub.pills.adopt(scaleAddress('3c84279a1b2c', 0), { name: 'Gas', scale: { container: 'co2' } });
    hub.pills.setPlatform(id, { emptyG: 6800, capacityG: 6350, calibrated: true });
    hub.alerts.create({ ...low, name: 'Leak', kind: 'leak_rate', threshold: 25 });
    const minute = (weight: number, over: Partial<ScaleLive>) => {
      t.advance(MIN);
      hub.pills.scaleHeard(id, t.live(over), t.now(), -50);
      hub.pills.scaleReadings(id, [{ ts: t.now(), weight }], -50);
      hub.alerts.evaluateAll();
    };
    minute(8000, { lossRate: 40, leak: true });
    // The leaking cylinder is taken off for ten minutes (the scale forgets its rate), and a full one put on.
    for (let i = 0; i < 10; i++) minute(0, { removed: true });
    for (let i = 0; i < 60; i++) minute(13_150 - i, {});
    minute(13_000, { lossRate: 60, leak: true });
    expect(t.events.filter((e) => e.startsWith('fired'))).toHaveLength(2);
    // Changed too quickly for the hub to see it off: the scale starts again all the same.
    minute(13_150, {});
    minute(13_000, { lossRate: 50, leak: true });
    expect(t.events.filter((e) => e.startsWith('fired'))).toHaveLength(3);
  });

  it('goes off for the next keg too when it warns at nearly full', () => {
    const t = setup();
    const hub = t.start();
    const { id } = hub.pills.adopt(scaleAddress('3c84279a1b2c', 0), { name: 'Keezer', scale: { container: 'keg' } });
    hub.pills.setPlatform(id, { emptyG: 4800, capacityG: 19_190, calibrated: true });
    hub.alerts.create({ ...low, threshold: 98 });
    const weigh = (pct: number) => {
      t.advance(MIN);
      hub.pills.scaleReadings(id, [{ ts: t.now(), weight: 4800 + (19_190 * pct) / 100 }], -50);
    };
    for (const p of [100, 97, 40, 5, 100, 97]) weigh(p);
    expect(t.events.filter((e) => e.startsWith('fired'))).toHaveLength(2);
  });
});

import { describe, expect, it } from 'vitest';
import { flowOf, leftOver, wentOut } from '../keg-left.js';

const S = 1000;
const event = (at: number, kind: string, data: object) => ({ at: at * S, kind, json: JSON.stringify(data) });
const at = (left: (ts: number) => number | null, ...times: number[]) => times.map((t) => left(t * S));

describe("what's left in a keg over time", () => {
  it('goes by when a pour began, with its purge, and only by what happened while the keg was on', () => {
    const flow = flowOf(
      [
        event(90, 'pour', { g: 400, started: 90 }),
        event(130, 'pour', { g: 500, started: 120, purged_g: 50 }),
        event(300, 'pour', { g: 9 }),
      ],
      100 * S,
      200 * S,
    );
    expect(flow.steps).toEqual([{ at: 120 * S, out: 550, added: 0 }]);
    expect(at(leftOver(flow, 10_000, 9450), 100, 119, 120, 199)).toEqual([10_000, 10_000, 9450, 9450]);
  });

  it('ends at what the scale says, whatever it knows of from before', () => {
    const flow = flowOf([event(10, 'pour', { g: 500 })], 0, 100 * S);
    // A pour from before the log starts isn't known of.
    expect(at(leftOver(flow, 10_000, 8000), 0, 10)).toEqual([8500, 8000]);
  });

  it('is never more than went in, and less what was put in later before then', () => {
    const flow = flowOf([event(10, 'pour', { g: 500 }), event(20, 'added', { g: 3000 }), event(30, 'gone', { g: 200 })], 0, 100 * S);
    expect(wentOut(flow)).toBe(700);
    expect(at(leftOver(flow, 13_000, 12_300), 0, 10, 20, 30)).toEqual([10_000, 9500, 12_500, 12_300]);
    expect(at(leftOver(flow, 13_000, 12_900), 0, 10, 20, 30)).toEqual([10_000, 10_000, 13_000, 12_900]);
  });

  it('comes down from what went in when more was poured than that, or nobody knows what is left', () => {
    const flow = flowOf([event(10, 'pour', { g: 600 }), event(20, 'pour', { g: 600 })], 0, 100 * S);
    expect(at(leftOver(flow, 1000, 0), 0, 10, 20)).toEqual([1000, 400, -200]);
    expect(at(leftOver(flow, 5000, null), 0, 10, 20)).toEqual([5000, 4400, 3800]);
    expect(at(leftOver(flow, null, null), 0, 20)).toEqual([null, null]);
  });

  it("puts what was logged before each calibration in the last one's grams", () => {
    const flow = flowOf(
      [
        event(10, 'pour', { g: 500 }),
        event(20, 'calibrate', { mass_g: 5000, ratio: 1.1 }),
        event(30, 'pour', { g: 500 }),
        event(40, 'calibrate', { ratio: 0.8 }),
        event(45, 'calibrate', { mass_g: 5000 }),
        // So far out that it's no calibration of the same platform.
        event(46, 'calibrate', { mass_g: 5000, ratio: 30 }),
        event(50, 'pour', { g: 500 }),
      ],
      0,
      100 * S,
    );
    expect([0, 19, 20, 39, 40, 99].map((t) => Math.round(flow.ratio(t * S) * 100) / 100)).toEqual([0.88, 0.88, 0.8, 0.8, 1, 1]);
    expect(flow.steps.map((x) => Math.round(x.out))).toEqual([440, 400, 500]);
  });

  it('only counts the calibrations a keg was on for', () => {
    const events = [event(10, 'pour', { g: 500 }), event(20, 'calibrate', { ratio: 1.1 })];
    const ratio = (...more: Parameters<typeof flowOf>[3][]) => flowOf(events, 0, 100 * S, ...more).ratio(0);
    // Nothing says it was, unless something went from it after.
    expect(ratio()).toBe(1);
    expect(ratio('all')).toBe(1.1);
    // What the scale makes of what went in does.
    const at = 5 * S;
    expect(ratio({ at, weight: 19_000, now: 19_000, on: true })).toBe(1);
    expect(ratio({ at, weight: 19_000, now: 20_900, on: true })).toBe(1.1);
    // It was settled in the new grams.
    expect(ratio({ at: 25 * S, weight: 20_900, now: 20_900, on: true })).toBe(1.1);
    // Beer was put in before that, and it was on for the first of two.
    events.push(event(30, 'added', { g: 3000 }), event(40, 'calibrate', { ratio: 1.05 }));
    expect(ratio({ at, weight: 19_000, now: 23_900, on: true })).toBe(1.1);
    expect(ratio({ at, weight: 19_000, now: 25_095, on: true })).toBeCloseTo(1.155, 6);
    events.push(event(50, 'gone', { g: 20 }));
    expect(ratio()).toBeCloseTo(1.155, 6);
  });

  it('brings what it goes by for that up to now, unless it makes no sense', () => {
    const events = [event(20, 'calibrate', { ratio: 1.1 }), event(30, 'added', { g: 3000 }), event(40, 'calibrate', { ratio: 1.05 })];
    const settled = (n: number, at: number, weight: number, now: number, on = false) =>
      flowOf(events.slice(0, n), 0, 100 * S, { at: at * S, weight, now, on }).settled;
    // 900 g that had rested on it was taken off.
    expect(settled(0, 5, 20_100, 19_200)).toEqual({ at: 5 * S, weight: 19_200 });
    expect(settled(1, 5, 19_000, 20_900)).toEqual({ at: 20 * S, weight: 20_900 });
    expect(settled(2, 20, 20_900, 23_900)).toEqual({ at: 30 * S, weight: 23_900 });
    // Not on for the second.
    expect(settled(3, 5, 19_000, 23_900)).toEqual({ at: 30 * S, weight: 23_900 });
    // Neither: the weight was taken off as well. If it's on now, it was on for that.
    expect(settled(1, 5, 20_100, 21_120)).toBeNull();
    expect(settled(1, 5, 20_100, 21_120, true)).toEqual({ at: 20 * S, weight: 21_120 });
    expect(flowOf(events.slice(0, 1), 0, 100 * S, { at: 5 * S, weight: 20_100, now: 20_160, on: true }).ratio(0)).toBe(1.1);
  });

  it('knows what was put in while a keg was off is in the grams of when it was back', () => {
    const flow = flowOf([event(10, 'added', { g: 3000, grams_at: 20 }), event(20, 'calibrate', { ratio: 1.1 })], 0, 100 * S);
    expect(flow.steps).toEqual([{ at: 10 * S, out: 0, added: 3000 }]);
    expect(flow.ratio(0)).toBe(1.1);
  });

  it('takes back what turned out not to have been put in, or gone', () => {
    const events = [
      event(10, 'added', { g: 3000 }),
      event(20, 'pour', { g: 500 }),
      event(30, 'added', { g: -400 }),
      event(40, 'gone', { g: 200 }),
      event(50, 'gone', { g: -150 }),
    ];
    const flow = flowOf(events, 0, 100 * S);
    // 10 kg went in, and 2.6 kg more in the end: none of what was undone went out of it.
    expect(wentOut(flow)).toBe(550);
    expect(at(leftOver(flow, 12_600, 12_050), 0, 10, 20, 30, 40, 50)).toEqual([10_000, 13_000, 12_500, 12_100, 11_900, 12_050]);
    expect(at(leftOver(flow, 12_600, 0), 50)).toEqual([0]);
  });

  it("doesn't take a keg settling as it was put down for a pour", () => {
    const flow = flowOf(
      [
        event(95, 'placed', { change_g: 9000 }),
        event(110, 'pour', { g: 120, started: 105 }),
        event(200, 'placed', { change_g: 0 }),
        event(210, 'pour', { g: 90, started: 205, purged_g: 40 }),
        event(212, 'pour', { g: 90, started: 212, top_up: true }),
        event(230, 'pour', { g: 400, started: 220 }),
        event(290, 'pour', { g: 130, started: 270 }),
      ],
      100 * S,
      300 * S,
    );
    expect(flow.steps.map((x) => x.out)).toEqual([40, 90, 400, 130]);
  });

  it('goes by what went in until the scale lost the keg, and by the scale from when it got it back', () => {
    const flow = flowOf(
      [event(10, 'pour', { g: 500 }), event(20, 'pour', { g: 500 }), event(40, 'pour', { g: 300 }), event(50, 'pour', { g: 300 })],
      0,
      100 * S,
    );
    // It weighed 200 g less than was left by then: it had wandered.
    const again = { at: 30 * S, start: 8800 };
    expect(at(leftOver(flow, 10_000, 8200, again), 0, 10, 20, 29, 30, 40, 50)).toEqual([10_000, 9500, 9000, 9000, 8800, 8500, 8200]);
    // Empty: it comes down from what the scale started from.
    expect(at(leftOver(flow, 10_000, 0, { ...again, start: 500 }), 20, 30, 40, 50)).toEqual([9000, 500, 200, -100]);
  });
});

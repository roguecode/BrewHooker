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
    expect(flow.steps).toEqual([{ at: 120 * S, g: 550 }]);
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
        event(40, 'calibrate', { ratio: 0.5 }),
        event(45, 'calibrate', { mass_g: 5000 }),
        event(50, 'pour', { g: 500 }),
      ],
      0,
      100 * S,
    );
    expect([0, 19, 20, 39, 40, 99].map((t) => flow.ratio(t * S))).toEqual([0.55, 0.55, 0.5, 0.5, 1, 1]);
    expect(flow.steps.map((x) => Math.round(x.g))).toEqual([275, 250, 500]);
  });
});

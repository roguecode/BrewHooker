import { describe, expect, it } from 'vitest';
import type { AlertEvent, History, Keg, KegKind } from '@rapthooker/shared';
import {
  allByPours,
  axisIncrs,
  stepDecimals,
  checkCustomRange,
  clampWindow,
  detailRange,
  flowLayout,
  isZoomed,
  markLineX,
  mergeHistory,
  panWindow,
  pinchWindow,
  placeTip,
  plotHeight,
  pngFileName,
  pngLayout,
  presetRange,
  resizeWindow,
  skipImplausible,
  smoothColumn,
  smoothLeft,
  splitImplausible,
  stackLabels,
  windowFromSelection,
  zoomWindow,
} from './chartMath';
import { alertAnnotations, brewAnnotations, kegAnnotations } from './annotations';

const MIN = 60_000;
const H = 60 * MIN;
const D = 24 * H;
const bounds = { from: 0, to: 10 * D };

describe('clampWindow', () => {
  it('leaves a window inside the bounds alone', () => {
    expect(clampWindow({ from: D, to: 2 * D }, bounds)).toEqual({ from: D, to: 2 * D });
  });

  it('slides a window back inside, keeping its span', () => {
    expect(clampWindow({ from: -D, to: D }, bounds)).toEqual({ from: 0, to: 2 * D });
    expect(clampWindow({ from: 9 * D, to: 11 * D }, bounds)).toEqual({ from: 8 * D, to: 10 * D });
  });

  it('shrinks a window wider than the bounds to the bounds', () => {
    expect(clampWindow({ from: -5 * D, to: 20 * D }, bounds)).toEqual(bounds);
  });

  it('widens a too-narrow window around its middle', () => {
    expect(clampWindow({ from: D, to: D + MIN }, bounds, 10 * MIN)).toEqual({ from: D - 4.5 * MIN, to: D + 5.5 * MIN });
  });

  it('uses the bounds when they are narrower than the smallest span', () => {
    expect(clampWindow({ from: 0, to: MIN }, { from: 0, to: 5 * MIN }, 15 * MIN)).toEqual({ from: 0, to: 5 * MIN });
  });
});

describe('zoomWindow', () => {
  it('keeps the anchor at the same place on screen', () => {
    const w = zoomWindow({ from: 2 * D, to: 6 * D }, 3 * D, 0.5, bounds);
    expect(w.to - w.from).toBe(2 * D);
    expect((3 * D - w.from) / (w.to - w.from)).toBeCloseTo(0.25);
  });

  it('stops at the bounds when zooming out', () => {
    expect(zoomWindow({ from: 2 * D, to: 6 * D }, 4 * D, 10, bounds)).toEqual(bounds);
  });

  it("doesn't zoom in past the smallest span", () => {
    const w = zoomWindow({ from: D, to: D + 20 * MIN }, D + 10 * MIN, 0.1, bounds, 15 * MIN);
    expect(w.to - w.from).toBe(15 * MIN);
  });
});

describe('panWindow', () => {
  it('moves the window and stops at the ends', () => {
    expect(panWindow({ from: D, to: 3 * D }, D, bounds)).toEqual({ from: 2 * D, to: 4 * D });
    expect(panWindow({ from: D, to: 3 * D }, -5 * D, bounds)).toEqual({ from: 0, to: 2 * D });
    expect(panWindow({ from: D, to: 3 * D }, 50 * D, bounds)).toEqual({ from: 8 * D, to: 10 * D });
  });
});

describe('pinchWindow', () => {
  const start = { from: 2 * D, to: 6 * D };

  it('halves the span when the fingers spread to twice the distance, around their midpoint', () => {
    const w = pinchWindow(start, [400, 600], [300, 700], 1000, bounds);
    expect(w.to - w.from).toBeCloseTo(2 * D);
    // The midpoint (half way across: day 4) stays half way across.
    expect((w.from + w.to) / 2).toBeCloseTo(4 * D);
  });

  it('pans when both fingers move together', () => {
    const w = pinchWindow(start, [400, 600], [500, 700], 1000, bounds);
    expect(w.to - w.from).toBeCloseTo(4 * D);
    // Dragging right by a tenth of the plot shows a tenth of the span earlier.
    expect(w.from).toBeCloseTo(2 * D - 0.4 * D);
  });

  it('stays inside the bounds', () => {
    const w = pinchWindow(start, [400, 600], [490, 510], 1000, bounds);
    expect(w).toEqual(bounds);
  });

  it("doesn't jump when the fingers are almost on top of each other", () => {
    const w = pinchWindow(start, [500, 501], [500, 502], 1000, bounds);
    expect(w.to - w.from).toBeCloseTo(4 * D);
  });
});

describe('windowFromSelection', () => {
  it('turns a drag across the plot into a time window', () => {
    expect(windowFromSelection({ from: 0, to: 10 * D }, 200, 300, 1000, bounds)).toEqual({ from: 2 * D, to: 5 * D });
  });
});

describe('resizeWindow', () => {
  const start = { from: 2 * D, to: 4 * D };

  it('moves one end', () => {
    expect(resizeWindow(start, 'from', -D, bounds)).toEqual({ from: D, to: 4 * D });
    expect(resizeWindow(start, 'to', D, bounds)).toEqual({ from: 2 * D, to: 5 * D });
  });

  it('stops at the bounds and keeps the smallest span', () => {
    expect(resizeWindow(start, 'from', -10 * D, bounds)).toEqual({ from: 0, to: 4 * D });
    expect(resizeWindow(start, 'to', -3 * D, bounds, 15 * MIN)).toEqual({ from: 2 * D, to: 2 * D + 15 * MIN });
  });
});

describe('isZoomed', () => {
  it('is false for the whole range', () => {
    expect(isZoomed(bounds, bounds)).toBe(false);
    expect(isZoomed({ from: D, to: 3 * D }, bounds)).toBe(true);
  });
});

describe('presetRange', () => {
  const now = 100 * D;
  const ctx = { now, firstAt: 50 * D };

  it('rolls back from now for the timed presets', () => {
    expect(presetRange('6h', ctx)).toEqual({ from: now - 6 * H, to: now, live: true });
    expect(presetRange('14d', ctx)).toEqual({ from: now - 14 * D, to: now, live: true });
  });

  it('starts at the first reading for "all", and at the brew for "brew"', () => {
    expect(presetRange('all', ctx)).toEqual({ from: 50 * D, to: now, live: true });
    expect(presetRange('brew', { ...ctx, brewStart: 90 * D })).toEqual({ from: 90 * D, to: now, live: true });
    expect(presetRange('brew', { ...ctx, brewStart: 90 * D, brewEnd: 95 * D })).toEqual({ from: 90 * D, to: 95 * D, live: false });
    expect(presetRange('brew', ctx)).toEqual(presetRange('all', ctx));
  });

  it('starts at the keg for "keg", showing at least the last hour', () => {
    expect(presetRange('keg', { ...ctx, kegStart: 90 * D })).toEqual({ from: 90 * D, to: now, live: true });
    expect(presetRange('keg', { ...ctx, kegStart: now - 60_000 })).toEqual({ from: now - 60_000, to: now - 60_000 + H, live: true });
    expect(presetRange('keg', ctx)).toEqual(presetRange('all', ctx));
  });

  it('uses the custom range, following new readings only when it runs to now', () => {
    expect(presetRange('custom', { ...ctx, custom: { from: 60 * D, to: 70 * D } })).toEqual({ from: 60 * D, to: 70 * D, live: false });
    expect(presetRange('custom', { ...ctx, custom: { from: 60 * D, to: now + H } })).toEqual({ from: 60 * D, to: now, live: true });
    expect(presetRange('custom', { ...ctx, custom: null })).toEqual(presetRange('all', ctx));
  });
});

describe('checkCustomRange', () => {
  const now = new Date('2026-06-10T12:00').getTime();

  it('accepts a sensible range', () => {
    expect(checkCustomRange('2026-06-01T08:00', '2026-06-02T08:00', now)).toEqual({
      from: new Date('2026-06-01T08:00').getTime(),
      to: new Date('2026-06-02T08:00').getTime(),
    });
  });

  it('explains what is wrong', () => {
    expect(checkCustomRange('', '2026-06-02T08:00', now)).toMatch(/start and an end/);
    expect(checkCustomRange('2026-06-02T08:00', '2026-06-01T08:00', now)).toMatch(/before the end/);
    expect(checkCustomRange('2026-06-11T08:00', '2026-06-12T08:00', now)).toMatch(/future/);
    expect(checkCustomRange('2026-06-01T08:00', '2026-06-01T08:05', now)).toMatch(/15 minutes/);
  });
});

describe('detailRange', () => {
  it('needs nothing more when the overview has every reading or shows most of the range', () => {
    expect(detailRange({ from: D, to: 2 * D }, bounds, 0, true)).toBeNull();
    expect(detailRange({ from: 0, to: 8 * D }, bounds, 15 * MIN, true)).toBeNull();
    expect(detailRange(null, bounds, 15 * MIN, true)).toBeNull();
  });

  it('pads the view and snaps it to a grid, so small pans fetch nothing new', () => {
    const a = detailRange({ from: 3 * D + H, to: 4 * D + H }, bounds, 15 * MIN, true)!;
    expect(a.from).toBeLessThanOrEqual(2.5 * D + H);
    expect(a.to).toBeGreaterThanOrEqual(4.5 * D + H);
    expect(a.live).toBe(false);
    const b = detailRange({ from: 3 * D + H + 10 * MIN, to: 4 * D + H + 10 * MIN }, bounds, 15 * MIN, true)!;
    expect(b).toEqual(a);
  });

  it('follows new readings when the view reaches the end of a live range', () => {
    const r = detailRange({ from: 9 * D, to: 10 * D }, bounds, 15 * MIN, true)!;
    expect(r.to).toBeGreaterThanOrEqual(bounds.to);
    expect(r.live).toBe(true);
    expect(detailRange({ from: 9 * D, to: 10 * D }, bounds, 15 * MIN, false)!.live).toBe(false);
  });
});

const hist = (ts: number[], extra: Partial<History> = {}): History => ({
  pillId: 'p',
  from: ts[0] ?? 0,
  to: ts[ts.length - 1] ?? 0,
  bucketMs: 0,
  ts,
  gravity: ts.map((t) => 1 + t / 1e6),
  temperature: ts.map(() => 20),
  velocity: ts.map(() => null),
  battery: ts.map(() => 90),
  rssi: ts.map(() => -60),
  tilt: ts.map(() => 45),
  implausible: ts.map(() => false),
  ...extra,
});

describe('mergeHistory', () => {
  it('swaps the detailed part in where it covers', () => {
    const base = { ...hist([0, 100, 200, 300, 400]), bucketMs: 100 };
    const detail = { ...hist([150, 175, 200, 225, 250]), from: 150, to: 250 };
    const m = mergeHistory(base, detail)!;
    expect(m.ts).toEqual([0, 100, 150, 175, 200, 225, 250, 300, 400]);
    expect(m.gravity).toHaveLength(m.ts.length);
    expect(m.implausible).toHaveLength(m.ts.length);
    expect(m.bucketMs).toBe(0);
  });

  it('fills columns only one side has with nulls', () => {
    const base = hist([0, 100, 200], { pillGravity: [1, 1, 1] });
    const detail = { ...hist([110, 120]), from: 105, to: 125 };
    const m = mergeHistory(base, detail)!;
    expect(m.pillGravity).toEqual([1, 1, null, null, 1]);
  });

  it("swaps in a scale's weight, a Laser Level's distance and a pressure too, so they stay in line with the times", () => {
    const base = hist([0, 100, 200, 300], { weight: [10, 11, 12, 13], distance: [1, 2, 3, 4], pressure: [5, 6, 7, 8] });
    const detail = { ...hist([150, 160, 170], { weight: [20, 21, 22], distance: [5, 6, 7], pressure: [9, 9, 9] }), from: 150, to: 170 };
    const m = mergeHistory(base, detail)!;
    expect(m.ts).toEqual([0, 100, 150, 160, 170, 200, 300]);
    expect(m.weight).toEqual([10, 11, 20, 21, 22, 12, 13]);
    expect(m.distance).toEqual([1, 2, 5, 6, 7, 3, 4]);
    expect(m.pressure).toEqual([5, 6, 9, 9, 9, 7, 8]);
  });

  it('returns whichever exists', () => {
    const base = hist([0]);
    expect(mergeHistory(base, null)).toBe(base);
    expect(mergeHistory(null, base)).toBe(base);
    expect(mergeHistory(null, null)).toBeNull();
  });
});

describe('splitImplausible', () => {
  it('leaves implausible readings out of the line without breaking it, and pulls them into the plausible range', () => {
    const s = splitImplausible([1.05, 1.5, 1.04, null, 1.03], [false, true, false, null, false]);
    expect(s.main).toEqual([1.05, undefined, 1.04, null, 1.03]);
    expect(s.faded).toEqual([null, 1.05, null, null, null]);
    expect(s.fadedRaw).toEqual([null, 1.5, null, null, null]);
    expect(s.any).toBe(true);
  });

  it("doesn't move them when nothing is plausible", () => {
    const s = splitImplausible([0.9, 1.3], [true, true]);
    expect(s.faded).toEqual([0.9, 1.3]);
    expect(s.main).toEqual([undefined, undefined]);
  });

  it('keeps everything without the flags', () => {
    expect(splitImplausible([1, null], undefined)).toMatchObject({ main: [1, null], any: false });
    expect(skipImplausible([1, 2, null], [true, false, true])).toEqual([undefined, 2, null]);
    expect(skipImplausible([1], undefined)).toEqual([1]);
  });
});

describe('smoothColumn', () => {
  const M = MIN;

  it('averages over a window around each reading, following the trend at the ends', () => {
    const ts = [0, 1, 2, 3, 4, 5, 6].map((m) => m * M);
    const zigzag = [1, 3, 1, 3, 1, 3, 1];
    const s = smoothColumn(ts, zigzag, 4 * M);
    // In the middle, the plain average of ±2 minutes; at the ends, a line through what there is, not the raw reading.
    expect(s[3]).toBeCloseTo(11 / 5, 9);
    expect(s[1]).toBeCloseTo(1.8, 9);
    expect(s[0]).toBeCloseTo(5 / 3, 9);
    expect(s[6]).toBeCloseTo(5 / 3, 9);
    expect(smoothColumn(ts, zigzag, 0)).toEqual(zigzag);
  });

  it("doesn't make a steady trend lean either way, even with readings missing", () => {
    const ts = [...Array(20)].map((_, i) => i * 15 * M + (i % 3) * 2 * M);
    const falling = ts.map((t) => 1.05 - t / D / 100);
    smoothColumn(ts, falling, 2 * H).forEach((v, i) => expect(v).toBeCloseTo(falling[i]!, 12));
  });

  it('keeps gaps and leaves out what the line leaves out', () => {
    const ts = [0, 1, 2, 3, 4, 5, 6].map((m) => m * M);
    const s = smoothColumn(ts, [2, undefined, 4, null, 10, 20, 31], 10 * M);
    expect(s[1]).toBeUndefined();
    expect(s[3]).toBeNull();
    // 2 and 4 don't mix with 10, 20, 31 across the gap.
    expect(s[0]).toBeCloseTo(2, 9);
    expect(s[2]).toBeCloseTo(4, 9);
    expect(s[5]).toBeCloseTo(61 / 3, 9);
  });
});

describe('stackLabels', () => {
  it('puts overlapping labels on the next row, and drops them when the rows run out', () => {
    const rows = stackLabels(
      [
        { x: 0, width: 50 },
        { x: 20, width: 50 },
        { x: 40, width: 50 },
        { x: 60, width: 50 },
        { x: 200, width: 50 },
      ],
      2,
    );
    expect(rows).toEqual([0, 1, -1, 0, 0]);
  });
});

describe('markLineX', () => {
  it("draws a mark's line where it is, on a pixel", () => {
    expect(markLineX(500.3, 80, 1000)).toBe(500.5);
    expect(markLineX(80, 80, 1000)).toBe(80.5);
  });

  it('keeps a mark at the right edge just inside the plot, so its line is not clipped', () => {
    expect(markLineX(1080, 80, 1000)).toBe(1079.5);
    expect(markLineX(1079.8, 80, 1000)).toBe(1079.5);
    // On a high-DPI screen the line is wider.
    expect(markLineX(2160, 160, 2000, 2)).toBe(2158.5);
  });
});

describe('placeTip', () => {
  const area = { left: 0, top: 10, right: 600, bottom: 370 };

  it('puts the tooltip to the right of the pointer, level with it', () => {
    expect(placeTip(100, 200, 160, 80, area)).toEqual({ left: 116, top: 160 });
  });

  it('flips it to the left near the right edge', () => {
    expect(placeTip(500, 200, 160, 80, area)).toEqual({ left: 324, top: 160 });
  });

  it('keeps it inside the plot near the top and the bottom', () => {
    expect(placeTip(100, 15, 160, 80, area).top).toBe(10);
    expect(placeTip(100, 365, 160, 80, area).top).toBe(290);
  });

  it('goes above the pointer when neither side has room, or below when that has none either', () => {
    const narrow = { left: 0, top: 0, right: 300, bottom: 260 };
    expect(placeTip(150, 200, 200, 80, narrow)).toEqual({ left: 50, top: 104 });
    expect(placeTip(150, 40, 200, 80, narrow)).toEqual({ left: 50, top: 56 });
  });
});

describe('exported image', () => {
  it('flows legend items onto new rows', () => {
    expect(flowLayout([40, 40, 40], 100, 10)).toEqual([
      { x: 0, row: 0 },
      { x: 50, row: 0 },
      { x: 0, row: 1 },
    ]);
  });

  it('makes room for the title, the plot and the legend', () => {
    const one = pngLayout({ plotWidth: 1000, plotHeight: 500, scale: 2, legendWidths: [100, 100] });
    const two = pngLayout({ plotWidth: 1000, plotHeight: 500, scale: 2, legendWidths: [600, 600] });
    expect(one.width).toBe(1000 + 2 * one.pad);
    expect(one.plot.y).toBeGreaterThan(one.subtitleY);
    expect(one.legend[0]!.y).toBeGreaterThan(one.plot.y + 500);
    expect(two.height).toBeGreaterThan(one.height);
    expect(one.footerY).toBeLessThan(one.height);
  });

  it('names the file after the pill and the day', () => {
    const at = new Date(2026, 9, 4, 13, 0).getTime();
    expect(pngFileName('Pale Ale #2 (Fermenter)', at)).toBe('pale-ale-2-fermenter-2026-10-04.png');
    expect(pngFileName('Bière', at)).toBe('biere-2026-10-04.png');
    expect(pngFileName('***', at)).toBe('chart-2026-10-04.png');
  });
});

describe('kegAnnotations', () => {
  it('marks each keg and cylinder going on, and coming off if nothing took its place', () => {
    const keg = (name: string, keggedAt: number, endedAt: number | null, kind: KegKind = 'keg') =>
      ({ id: name, name, keggedAt, endedAt, container: { kind } }) as unknown as Keg;
    const marks = kegAnnotations([keg('', 4000, null, 'co2'), keg('Stout', 2000, 3000), keg('Pale', 1000, 2000)]);
    expect(marks.map((m) => [m.ts, m.label])).toEqual([
      [1000, 'Kegged up: Pale'],
      [2000, 'Kegged up: Stout'],
      [3000, 'Keg empty'],
      [4000, 'New cylinder'],
    ]);
    expect(kegAnnotations(null)).toEqual([]);
  });
});

describe('brewAnnotations', () => {
  it('marks the start and each event, in time order', () => {
    const a = brewAnnotations({
      startedAt: 1000,
      endedAt: null,
      events: [
        { id: 'b', brewId: 'x', at: 3000, endAt: null, kind: 'cold_crash', text: '', hidden: false, remind: false },
        {
          id: 'a',
          brewId: 'x',
          at: 2000,
          endAt: null,
          kind: 'dry_hop',
          text: 'Citra and Mosaic, 50 g each, day three',
          hidden: false,
          remind: false,
        },
      ],
    });
    expect(a.map((x) => x.label)).toEqual(['Brew started', 'Dry hop: Citra and Mosaic,…', 'Cold crash']);
    expect(a.map((x) => x.ts)).toEqual([1000, 2000, 3000]);
    expect(brewAnnotations(null)).toEqual([]);
  });

  it('spans an event that lasted a while, and leaves out those hidden from the charts', () => {
    const a = brewAnnotations({
      startedAt: 1000,
      endedAt: 9000,
      events: [
        { id: 'a', brewId: 'x', at: 2000, endAt: 5000, kind: 'dry_hop', text: 'Citra', hidden: false, remind: false },
        { id: 'b', brewId: 'x', at: 3000, endAt: null, kind: 'note', text: 'Krausen dropped', hidden: true, remind: false },
        { id: 'c', brewId: 'x', at: 6000, endAt: 6000, kind: 'cold_crash', text: '', hidden: false, remind: false },
      ],
    });
    expect(a.map((x) => [x.label, x.ts, x.endTs])).toEqual([
      ['Brew started', 1000, undefined],
      ['Dry hop: Citra', 2000, 5000],
      ['Cold crash', 6000, undefined],
      ['Brew ended', 9000, undefined],
    ]);
  });

  it("leaves an alert's note to its alert, and alerts taken off the charts out", () => {
    const alert = (id: number, ruleId: string, at: number, hidden = false): AlertEvent => ({
      id,
      ruleId,
      ruleName: ruleId,
      pillId: 'p',
      at,
      kind: 'fired',
      message: '',
      value: null,
      ackedAt: null,
      brewId: 'x',
      hidden,
    });
    const brew = {
      startedAt: 1000,
      endedAt: null,
      events: [
        {
          id: 'a',
          brewId: 'x',
          at: 2001,
          endAt: null,
          kind: 'note' as const,
          text: 'Started',
          hidden: false,
          remind: false,
          alertId: 'r1',
        },
        {
          id: 'b',
          brewId: 'x',
          at: 3001,
          endAt: null,
          kind: 'note' as const,
          text: 'Too warm',
          hidden: false,
          remind: false,
          alertId: 'r2',
        },
      ],
    };
    const alerts = [alert(1, 'r1', 2000), alert(2, 'r3', 4000, true)];
    // r2's alert is no longer kept: its note stands on its own.
    expect(brewAnnotations(brew, alerts).map((x) => x.label)).toEqual(['Brew started', 'Note: Too warm']);
    expect(alertAnnotations(alerts).map((x) => x.label)).toEqual(['Alert: r1']);
  });
});

describe('axis ticks', () => {
  it('are never finer than the labels can tell apart', () => {
    expect([1, 2.5, 5, 0.5, 0.25, 0.1, 0.02, 0.025, 20].map(stepDecimals)).toEqual([0, 1, 0, 1, 2, 1, 2, 3, 0]);
    expect(axisIncrs(3).slice(0, 6)).toEqual([0.001, 0.002, 0.005, 0.01, 0.02, 0.025]);
    expect(axisIncrs(4).slice(0, 4)).toEqual([0.0001, 0.0002, 0.0005, 0.001]);
    expect(axisIncrs(1).slice(0, 5)).toEqual([0.1, 0.2, 0.5, 1, 2]);
    expect(axisIncrs(0).slice(0, 4)).toEqual([1, 2, 5, 10]);
    for (const d of [0, 1, 2, 3, 4, 6]) for (const step of axisIncrs(d)) expect(Number(step.toFixed(d)), `${d}: ${step}`).toBe(step);
  });
});

describe('plot height', () => {
  const desktop = { width: 1920, height: 1080 };
  const ultrawide = { width: 5120, height: 1300 };

  it('is the usual height on a standard page, however wide the chart', () => {
    expect(plotHeight({ width: 1200, viewport: desktop })).toBe(360);
    expect(plotHeight({ width: 4900, viewport: ultrawide })).toBe(360);
    expect(plotHeight({ width: 380, viewport: { width: 412, height: 915 } })).toBe(260);
    expect(plotHeight({ width: 300, viewport: desktop, compact: true })).toBe(180);
  });

  it('grows with a wider page, keeping its shape, up to what fits on the screen', () => {
    // As wide as on a standard page: no change.
    expect(plotHeight({ width: 1200, viewport: desktop, grow: true })).toBe(360);
    expect(plotHeight({ width: 900, viewport: desktop, grow: true })).toBe(360);
    expect(plotHeight({ width: 1800, viewport: desktop, grow: true })).toBe(540);
    expect(plotHeight({ width: 4900, viewport: ultrawide, grow: true })).toBe(780);
    // Never shorter than usual on a short window, and phones and small charts keep their size.
    expect(plotHeight({ width: 1800, viewport: { width: 1920, height: 500 }, grow: true })).toBe(360);
    expect(plotHeight({ width: 380, viewport: { width: 412, height: 915 }, grow: true })).toBe(260);
    expect(plotHeight({ width: 1800, viewport: desktop, compact: true, grow: true })).toBe(180);
  });
});

describe("what's left by the pours", () => {
  const ts = [0, 1, 2, 3, 4, 5].map((i) => i * MIN);

  it('is drawn in steps when nothing else is on the chart, not even a gap making a difference', () => {
    expect(allByPours([true, null, true])).toBe(true);
    expect(allByPours([false, true, true])).toBe(false);
    expect(allByPours([null])).toBe(false);
    expect(allByPours(undefined)).toBe(false);
  });

  it("isn't smoothed, but a keg that goes by its weight beside it is", () => {
    const left = [10, 12, 10, 2, 2, 1];
    expect(smoothLeft(ts, left, undefined, 2 * MIN)).toEqual(smoothColumn(ts, left, 2 * MIN));
    const some = smoothLeft(ts, left, [false, false, false, true, true, true], 2 * MIN);
    expect(some.slice(3)).toEqual([2, 2, 1]);
    expect(some[1]).toBeCloseTo((10 + 12 + 10) / 3);
    // The pours next to it don't pull it down.
    expect(some[2]).toBeGreaterThan(9.9);
    expect(smoothColumn(ts, left, 2 * MIN)[2]).toBeCloseTo(8);
  });

  it("keeps the weight's line when zoomed in on a keg that goes by its weight", () => {
    const h = (at: number[], more: Partial<History>): History => {
      const none = at.map(() => null);
      return {
        ...{ pillId: 'p', from: at[0]!, to: at.at(-1)!, bucketMs: 0, ts: at },
        ...{ gravity: none, temperature: none, velocity: none, battery: none, rssi: none, tilt: none, implausible: none },
        ...more,
      };
    };
    const base = h(ts, {
      ...{ contents: [9, 9, 9, 5, 5, 4], volume: [9, 9, 9, 5, 5, 4] },
      ...{ weighed: [9, 9, 9, 4, 4, 3], weighedVolume: [9, 9, 9, 4, 4, 3], byPours: [false, false, false, true, true, true] },
    });
    const zoomed = mergeHistory(base, h([0, MIN / 2, MIN], { contents: [9, 8.5, 9], volume: [9, 8.5, 9] }))!;
    expect(zoomed.weighedVolume).toEqual([9, 8.5, 9, 9, 4, 4, 3]);
  });
});

import { describe, expect, it } from 'vitest';
import { CHART_GAP, CHART_SKIP, chartSeries } from './screen-series';

describe('chartSeries', () => {
  it('averages each slice, breaks the line where the device was quiet and leaves out skipped readings', () => {
    const ts = [0, 50, 100, 250, 300, 350, 500];
    const values = [1.0, 1.01, 1.02, null, 1.04, 1.05, 1.06];
    const skip = [false, false, false, false, false, true, false];
    const series = chartSeries(ts, values, { from: 0, to: 500, points: 5, pad: 0.1, minSpan: 0.004, skip });
    // 1.005, 1.020, quiet, 1.040 (1.05 left out), nothing; the reading at `to` is outside.
    expect(series).toEqual([100, 443, CHART_GAP, 900, CHART_SKIP]);
  });

  it('centres a line flatter than the smallest span', () => {
    const series = chartSeries([0, 100], [1.01, 1.011], { from: 0, to: 200, points: 2, pad: 0, minSpan: 0.004 });
    expect(series).toEqual([375, 625]);
  });

  it('draws nothing with fewer than two slices', () => {
    expect(chartSeries([0, 10], [1.01, 1.02], { from: 0, to: 200, points: 2, pad: 0, minSpan: 0.004 })).toEqual([]);
    expect(chartSeries([0], [1.01], { from: 100, to: 100, points: 2, pad: 0, minSpan: 0.004 })).toEqual([]);
  });
});

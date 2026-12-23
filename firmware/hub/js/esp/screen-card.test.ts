import { describe, expect, it } from 'vitest';
import { DEFAULT_HUB_SETTINGS, DEFAULT_PLATFORM, type History, type Pill } from '@rapthooker/shared';
import { demoDevices } from './screen-demo.js';
import { card } from './screen-card.js';

const NOW = Date.UTC(2026, 11, 23, 12);
const H = 3_600_000;

/** A scale's platform, with what a pill of the demo has apart from that. */
function platform(over: Partial<Pill>, latest: object): Pill {
  const { pill } = demoDevices(NOW)[0]!;
  return {
    ...pill,
    kind: 'scale',
    brew: null,
    ...over,
    live: { ...pill.live, latest: { ...pill.live.latest!, gravity: null, temperature: null, battery: null, ...latest } },
  };
}

const history = (over: Partial<History>): History => {
  const ts = [NOW - 2 * H, NOW - H, NOW];
  const none = ts.map(() => null);
  return {
    pillId: 'x',
    from: ts[0]!,
    to: NOW,
    bucketMs: 0,
    ts,
    gravity: none,
    temperature: none,
    velocity: none,
    battery: none,
    rssi: none,
    tilt: none,
    implausible: none,
    ...over,
  };
};

describe("the board's screen", () => {
  it('shows a keg on a scale by the beer in it, and a cylinder by its gas', () => {
    const container = { kind: 'keg' as const, name: '', emptyG: 4800, capacityG: 19_190, density: 1.01 };
    const keg = {
      id: 'k',
      pillId: 'x',
      name: 'Mass Lager',
      style: '',
      abv: 4.8,
      brewId: null,
      keggedAt: NOW - 2 * H,
      endedAt: null,
      createdAt: 0,
    };
    const scale = { ...DEFAULT_PLATFORM, board: '', index: 0, container: 'keg' as const, emptyG: 4800, capacityG: 19_190, density: 1.01 };
    const beer = card(
      platform({ scale, keg: { ...keg, startVolume: 18, container } }, { weight: 14_900, contents: 10_100, volume: 10, fill: 52.6 }),
      DEFAULT_HUB_SETTINGS,
      history({ volume: [18, 14, 10] }),
      'auto',
      NOW,
    );
    expect(beer).toMatchObject({
      kind: 'keg',
      head: 'Mass Lager',
      day: '4.8% ABV',
      big: '10.0',
      unit: 'L',
      second: '53% full',
      range: 'Since kegged',
    });
    expect(beer.stats.map((s) => [s.l, s.v])).toEqual([
      ['Poured', '8.0'],
      ['Signal', expect.any(String)],
      ['Last seen', expect.any(String)],
    ]);
    expect(beer.chart.main.length).toBeGreaterThan(0);

    const gas = card(
      platform(
        { scale: { ...scale, container: 'co2', capacityG: 6000 }, cylinder: null, keg: null },
        { weight: 9900, contents: 5100, volume: null, fill: 85 },
      ),
      DEFAULT_HUB_SETTINGS,
      history({ contents: [5200, 5150, 5100] }),
      '24h',
      NOW,
    );
    expect(gas).toMatchObject({ kind: 'keg', head: 'CO2 cylinder', big: '5.10', unit: 'kg', second: '85% full' });
    expect(gas.chart.main.length).toBeGreaterThan(0);
  });
});

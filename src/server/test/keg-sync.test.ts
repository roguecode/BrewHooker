import { describe, expect, it } from 'vitest';
import { followsRev, mergeKeg, planTypes, startPush, type SharedKeg, type SharedType } from '../scales/keg-sync.js';
import type { ScaleKegType } from '../scales/client.js';

const keg: SharedKeg = {
  name: 'Pale',
  style: '',
  abv: 5,
  kegged: 1_790_000_000,
  ended: null,
  type: '',
  emptyG: 4800,
  capacityG: 19_190,
  density: 1.01,
};
const type = (name: string, emptyG: number | null, holds = 19_000): SharedType => ({ kind: 'keg', name, emptyG, holds });
const theirs = (id: string, t: SharedType): ScaleKegType => ({ id, name: t.name, kind: t.kind, empty_g: t.emptyG, capacity_ml: t.holds });

describe('keeping kegs level with a scale', () => {
  it('takes what the scale changed, sends what the hub did, and keeps the scale’s where both did', () => {
    const hub = { ...keg, name: 'Hub', abv: 6 };
    const scale = { ...keg, name: 'Scale', style: 'APA', emptyG: 4800.02 };
    expect(mergeKeg(hub, keg, scale)).toEqual({ value: { ...scale, abv: 6 }, send: ['abv'] });
    // Never level before: as the scale has it.
    expect(mergeKeg(hub, null, scale)).toEqual({ value: scale, send: [] });
  });

  it("doesn't tell a scale a keg weighs nothing when nobody has said what it's in", () => {
    expect(startPush('a', 1, 'keg', keg).body).toMatchObject({ empty_g: 4800, capacity_g: 19_190 });
    const { body } = startPush('a', 1, 'keg', { ...keg, emptyG: 0, capacityG: 0 });
    expect(body).toMatchObject({ id: 'a', name: 'Pale' });
    expect(body).not.toHaveProperty('empty_g');
  });

  it('knows a scale that has lost its kegs from one that deleted some', () => {
    expect(followsRev('0000000a', '0000000c')).toBe(true);
    expect(followsRev('ffffffff', '00000001')).toBe(true);
    expect(followsRev('5f3a9c01', '00000000')).toBe(false);
    expect(followsRev('5f3a9c01', '2b00c4d7')).toBe(false);
    expect(followsRev(null, '5f3a9c01')).toBe(false);
  });

  it('puts both sides’ types together', () => {
    const hub = new Map([
      ['a', type('Corny', 4300)],
      ['b', type('Mini', null)],
      ['c', type('Gone there', 1000)],
      ['d', type('New here', 2000)],
      ['e', type('Never weighed', null)],
    ]);
    const base = new Map([
      ['a', type('Corny', 4200)],
      ['c', type('Gone there', 1000)],
      ['g', type('Gone here', 1000)],
    ]);
    const plan = planTypes(hub, base, [
      theirs('a', type('Corny keg', 4200)),
      theirs('b2', type('mini', 900)),
      theirs('f', type('New there', 3000)),
      theirs('g', type('Gone here', 1000)),
      { ...theirs('kegland-19', type('KegLand 19 L', 4800)), built_in: true },
    ]);
    expect(plan.hub).toEqual({
      put: new Map([
        // Changed on both.
        ['a', type('Corny keg', 4200)],
        ['b', type('Mini', 900)],
        ['f', type('New there', 3000)],
      ]),
      remove: ['c'],
    });
    expect(plan.scale).toEqual({
      put: new Map([
        ['b', type('Mini', 900)],
        ['d', type('New here', 2000)],
      ]),
      remove: ['b2', 'g'],
    });
    // A scale that's new to the hub: the hub's, where both have one.
    expect(planTypes(new Map([['a', type('Corny', 4300)]]), null, [theirs('a', type('Corny', 4000))])).toEqual({
      hub: { put: new Map(), remove: [] },
      scale: { put: new Map([['a', type('Corny', 4300)]]), remove: [] },
    });
  });
});

import { describe, expect, it } from 'vitest';
import { FakeDrinks, type PourRules } from '../scales/fake-drinks.js';

/** Pours (ml, for beer of 1 g/ml) with the seconds between them, as the scale tells them: each drink with its purge. */
function drinks(seq: number[], rules: Partial<PourRules> = {}): string[] {
  const said: string[] = [];
  const byDrink = new Map<number, { goes: string[]; g: number; purged: number }>();
  const scale = new FakeDrinks({
    rules: () => ({ pourMin: 40, purgeMax: 100, purgeGap: 60, drinkMax: 600, density: 1, ...rules }),
    pour: (p, how) => {
      const d = byDrink.get(how.drink) ?? { goes: [], g: 0, purged: 0 };
      expect(how.another).toBe(!byDrink.has(how.drink));
      byDrink.set(how.drink, { goes: [...d.goes, `${p.g}${how.topUp ? '+' : ''}`], g: d.g + p.g, purged: d.purged + how.purged });
    },
    purge: () => undefined,
  });
  let t = 1_790_000_000_000;
  seq.forEach((x, i) => {
    if (i % 2) t += x * 1000;
    else {
      scale.add({ start: t, end: t + 5000, g: x, before: 10_000 });
      t += 5000;
    }
  });
  scale.settle(t + 600_000);
  for (const { goes, g, purged } of byDrink.values())
    said.push(`${g}${goes.length > 1 ? ` (${goes.join(' ')})` : ''}${purged ? ` after ${purged}` : ''}`);
  return said;
}

describe('the pretend scale’s drinks', () => {
  it('are what was agreed', () => {
    expect(drinks([50, 5, 500])).toEqual(['500 after 50']);
    expect(drinks([285, 5, 90, 5, 130])).toEqual(['505 (285 90+ 130)']);
    expect(drinks([500, 40, 500])).toEqual(['500', '500']);
    expect(drinks([500, 40, 50, 5, 500])).toEqual(['500', '500 after 50']);
    expect(drinks([500, 5, 50, 40, 500])).toEqual(['550 (500 50+)', '500']);
  });

  it('are a taster, a top-up or another, by what comes just before and after', () => {
    expect(drinks([50])).toEqual(['50']);
    expect(drinks([50, 61, 500])).toEqual(['50', '500']);
    expect(drinks([500, 60, 50])).toEqual(['550 (500 50+)']);
    expect(drinks([500, 61, 50])).toEqual(['500', '50']);
    // About as long on either side: a top-up.
    expect(drinks([500, 20, 50, 21, 500])).toEqual(['550 (500 50+)', '500']);
    // Several in a row: the longest wait is where one ended and the next began.
    expect(drinks([500, 5, 30, 30, 30, 5, 500])).toEqual(['530 (500 30+)', '500 after 30']);
    // Too small to be a pour on its own, but beer all the same when it's part of a drink.
    expect(drinks([250, 5, 20, 5, 250])).toEqual(['520 (250 20+ 250)']);
    expect(drinks([20])).toEqual([]);
  });

  it('go by the settings', () => {
    expect(drinks([500, 40, 500], { drinkMax: 1000 })).toEqual(['1000 (500 500)']);
    expect(drinks([285, 20, 285], { purgeGap: 10 })).toEqual(['285', '285']);
    expect(drinks([50, 5, 500], { purgeMax: 0 })).toEqual(['550 (50 500)']);
  });
});

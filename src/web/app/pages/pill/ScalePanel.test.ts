import { describe, expect, it } from 'vitest';
import { typedNumber } from '../devices/scale';

describe('a number typed into a scale setting', () => {
  it('reads a decimal point or comma, and grouping, and never takes a blank box for 0', () => {
    expect(typedNumber('7356.4')).toBe(7356.4);
    expect(typedNumber('7356,4')).toBe(7356.4);
    expect(typedNumber('1,500.5')).toBe(1500.5);
    expect(typedNumber('1.500,5')).toBe(1500.5);
    expect(typedNumber('1 500')).toBe(1500);
    expect(typedNumber(' 25 ')).toBe(25);
    expect(typedNumber('')).toBeNaN();
    expect(typedNumber('  ')).toBeNaN();
    expect(typedNumber('abc')).toBeNaN();
  });
});

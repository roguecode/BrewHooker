import { describe, expect, it } from 'vitest';
import { demoDevices, demoHistory } from './screen-demo';

const DAY = 86_400_000;

describe('demo devices', () => {
  it("are the seed's devices, apart from any of the hub's", () => {
    const devices = demoDevices(Date.UTC(2026, 11, 12, 9));
    expect(devices.map((d) => d.pill.name)).toEqual([
      'Hazy IPA',
      'Czech Pils',
      'Lager Chamber',
      'Spare pill',
      'Brew fridge',
      'Kegerator',
      'Hazy IPA spunding',
    ]);
    expect(devices.every((d) => d.pill.id.startsWith('demo-'))).toBe(true);
    expect(devices[0]!.pill.brew?.name).toBe('Hazy IPA #4');
    expect(devices[2]!.pill.kind).toBe('ferm-chamber');
    expect(devices[2]!.pill.chamberPillIds).toEqual([devices[1]!.pill.id, devices[0]!.pill.id]);
    expect(devices[3]!.pill.brew).toBeNull();
    expect(devices[5]!.pill.keg?.name).toBe('Munich Helles');
    expect(devices[5]!.pill.live.latest?.volume).toBeGreaterThan(0);
    expect(devices[6]!.pill.kind).toBe('pressure-controller');
    expect(devices[6]!.pill.live.latest?.pressure).toBeGreaterThanOrEqual(0);
  });

  it('have the same history for the same moments, so charts change only where time has moved on', () => {
    const now = Date.UTC(2026, 11, 12, 9);
    const later = now + 30 * 60_000;
    const [a] = demoDevices(now);
    const [b] = demoDevices(later);
    const first = demoHistory(a!, now - DAY, now, now);
    const second = demoHistory(b!, now - DAY, later, later);
    expect(first.ts.length).toBeGreaterThan(90);
    expect(second.ts.slice(0, first.ts.length)).toEqual(first.ts);
    expect(second.gravity.slice(0, first.ts.length)).toEqual(first.gravity);
    expect(second.ts.length).toBeGreaterThan(first.ts.length);
  });
});

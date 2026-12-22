// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEMO_CONTROLLER_THING_NAME,
  DEMO_NEARBY_CONTROLLER_ADDRESS,
  DEMO_NEARBY_PRESSURE_ADDRESS,
  DEMO_PRESSURE_THING_NAME,
} from '@rapthooker/shared';
import { api, ApiError, http } from './api';
import { getDemoSnapshot, isDemoMode, setDemoMode } from './demo';

describe('web demo mode', () => {
  const fetchSpy = vi.fn(async () => new Response('{"error":"should not reach server"}', { status: 500 }));

  beforeEach(() => {
    setDemoMode(false);
    fetchSpy.mockClear();
    vi.stubGlobal('fetch', fetchSpy);
  });

  afterEach(() => {
    setDemoMode(false);
    vi.unstubAllGlobals();
  });

  it('serves linked chamber & controller demo data in memory and never sends mutations to the hub', async () => {
    setDemoMode(true);
    expect(isDemoMode()).toBe(true);

    const snap = getDemoSnapshot();
    const chamber = snap.pills.find((p) => p.kind === 'ferm-chamber');
    expect(chamber).toMatchObject({
      name: 'Lager Chamber',
      hasThingName: true,
      probeOnly: true,
    });
    expect(chamber?.chamberPillIds).toHaveLength(2);
    expect(snap.nearby).toEqual([
      expect.objectContaining({
        address: DEMO_NEARBY_CONTROLLER_ADDRESS,
        kind: 'temp-controller',
        b1Hex: expect.stringMatching(/^5054b1/),
      }),
      expect.objectContaining({ address: DEMO_NEARBY_PRESSURE_ADDRESS, b1Hex: expect.stringMatching(/^5054b1/) }),
    ]);
    // The demo Pressure Controller spunding the Hazy IPA has a pressure history.
    const spunding = snap.pills.find((p) => p.kind === 'pressure-controller');
    expect(spunding?.live.latest?.pressure).toEqual(expect.any(Number));
    const pressureHist = await api.history(spunding!.id, Date.now() - 86_400_000, Date.now(), 120);
    expect(pressureHist.pressure?.length).toBe(pressureHist.ts.length);

    // History for demo devices comes from memory with zero fetch calls.
    const now = Date.now();
    const hist = await api.history(chamber!.id, now - 86_400_000, now, 120);
    expect(hist.ts.length).toBeGreaterThan(20);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Updating chamberPillIds in demo mode mutates only in-memory demo state, never the server.
    const onlyFirst = [chamber!.chamberPillIds![0]!];
    const updated = await api.updatePill(chamber!.id, { chamberPillIds: onlyFirst });
    expect(updated.chamberPillIds).toEqual(onlyFirst);
    expect(getDemoSnapshot().pills.find((p) => p.id === chamber!.id)?.chamberPillIds).toEqual(onlyFirst);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Adopting the nearby demo encrypted controller works in memory too.
    const added = await api.adopt(DEMO_NEARBY_CONTROLLER_ADDRESS, 'Cellar Controller', {
      kind: 'temp-controller',
      thingName: DEMO_CONTROLLER_THING_NAME,
      chamberPillIds: onlyFirst,
    });
    expect(added).toMatchObject({ id: 'demo-e0e2e696b612', kind: 'temp-controller', name: 'Cellar Controller' });
    expect(getDemoSnapshot().nearby.map((n) => n.address)).toEqual([DEMO_NEARBY_PRESSURE_ADDRESS]);

    // And the nearby demo Pressure Controller, by its thingName.
    const regulator = await api.adopt(DEMO_NEARBY_PRESSURE_ADDRESS, undefined, { thingName: DEMO_PRESSURE_THING_NAME });
    expect(regulator).toMatchObject({ kind: 'pressure-controller', name: 'Keg Regulator' });
    expect(regulator.chamberPillIds).toBeUndefined();
    expect(getDemoSnapshot().nearby).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Non-demo hub mutations (like hub settings, webhooks, backups) are blocked before reaching fetch!
    await expect(http.put('/api/settings/hub', { name: 'Oops' })).rejects.toBeInstanceOf(ApiError);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Leaving demo mode resets temporary demo edits cleanly.
    setDemoMode(false);
    expect(isDemoMode()).toBe(false);
    setDemoMode(true);
    expect(getDemoSnapshot().pills.find((p) => p.id === chamber!.id)?.chamberPillIds).toHaveLength(2);
    expect(getDemoSnapshot().nearby).toHaveLength(2);
  });
});

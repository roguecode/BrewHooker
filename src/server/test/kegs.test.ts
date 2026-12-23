import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { KEG_TYPES, scaleAddress, typeCapacityG, type ScalePlatformPatch } from '@rapthooker/shared';
import { writeWeeklyCsv } from '../backup/csv.js';
import { ClockGuard } from '../clock.js';
import { KegService } from '../kegs.js';
import { KEG_TYPES_KEY, KegTypeService } from '../kegTypes.js';
import { PillService } from '../pills.js';
import { csvLines } from '../routes/csv.js';
import { encodeRaptLaser, RAPT_COMPANY_ID } from '../ble/rapt.js';
import { silent, tempStore } from './helpers.js';

const LASER = 'D8:3B:DA:44:55:66';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** KegLand's 19 L keg and 9.5 L of beer in something smaller, as a dialog sends them. */
const BIG = { kind: 'keg' as const, name: 'KegLand 19 L', emptyG: 4800, capacityG: 19_190 };
const SMALL = { kind: 'keg' as const, name: 'Mini', emptyG: 3200, capacityG: 9595 };

let cleanup: (() => void) | undefined;
afterEach(() => cleanup?.());

function setup() {
  const t = tempStore();
  cleanup = t.cleanup;
  let now = Date.UTC(2026, 10, 3, 12);
  const clock = new ClockGuard({ syncFile: null, maxWaitMs: 0, now: () => now, mono: () => now });
  const pills = new PillService(t.store, clock, silent, () => now);
  pills.load();
  const service = () => {
    const kegs = new KegService(t.store, pills, silent, () => now);
    kegs.load();
    kegs.changePlatform = async (id, patch) => {
      sent.push(patch);
      if (offline) throw new Error("the scale didn't answer");
      pills.setPlatform(id, patch);
    };
    return kegs;
  };
  const sent: ScalePlatformPatch[] = [];
  let offline = false;
  const kegs = service();
  return {
    ...t,
    pills,
    kegs,
    /** The hub started again on the same data. */
    again: service,
    sent,
    setOffline: (v: boolean) => (offline = v),
    now: () => now,
    advance: (ms: number) => (now += ms),
    /** A scale's platform with a 19 L keg on it (or a cylinder). */
    platform: (container: 'keg' | 'co2' = 'keg') => {
      const { id } = pills.adopt(scaleAddress('3c84279a1b2c', container === 'keg' ? 0 : 1), { name: 'Keezer', scale: { container } });
      pills.setPlatform(
        id,
        container === 'keg'
          ? { emptyG: BIG.emptyG, capacityG: BIG.capacityG, calibrated: true }
          : { emptyG: 6800, capacityG: 6350, calibrated: true },
      );
      return id;
    },
    weigh: (id: string, weight: number) => pills.scaleReadings(id, [{ ts: now, weight }], -50),
    laser: () => {
      measure(500);
      return pills.adopt(LASER, {}).id;
    },
    measure: (distance: number) => measure(distance),
  };
  function measure(distance: number) {
    const data = encodeRaptLaser({ mac: LASER, distance, battery: 86, temp: 4 });
    pills.handleAdvert({ address: LASER, rssi: -60, manufacturer: new Map([[RAPT_COMPANY_ID, data]]), at: now, mono: now, cached: false });
  }
}

describe('a keg on a scale', () => {
  it('keeps the keg it was in when the next beer is kegged up in another', async () => {
    const t = setup();
    const id = t.platform();
    const first = await t.kegs.kegUp(id, { name: 'Pale', container: BIG });
    // The platform was set up for it already: the scale isn't asked for anything.
    expect(t.sent).toEqual([]);
    t.advance(60_000);
    t.weigh(id, 23_000);
    expect(t.kegs.get(first.id)).toMatchObject({ startVolume: 18.02, startContents: 18_200, container: { ...BIG, density: 1.01 } });
    const during = t.now();

    t.advance(DAY);
    const second = await t.kegs.kegUp(id, { name: 'Stout', container: SMALL });
    expect(t.sent).toEqual([{ emptyG: 3200, capacityG: 9595 }]);
    expect(t.kegs.get(first.id)).toMatchObject({
      endedAt: second.keggedAt,
      startVolume: 18.02,
      container: { name: 'KegLand 19 L', emptyG: 4800 },
    });
    expect(second.container).toMatchObject({ name: 'Mini', emptyG: 3200 });
    expect(t.pills.measuredBy(id)(during).platform).toMatchObject({ emptyG: 4800, capacityG: 19_190 });
    expect(t.pills.measuredBy(id)(t.now()).platform).toMatchObject({ emptyG: 3200, capacityG: 9595 });

    // Its empty weight was a bit out: only the one on tap is worked out again.
    t.advance(60_000);
    t.weigh(id, 12_290);
    expect(t.kegs.get(second.id)?.startVolume).toBe(9);
    t.pills.setPlatform(id, { emptyG: 3301 });
    expect(t.kegs.get(second.id)).toMatchObject({ startVolume: 8.9, container: { name: 'Mini', emptyG: 3301 } });
    expect(t.kegs.get(first.id)?.startVolume).toBe(18.02);
    expect(t.again().get(first.id)?.startVolume).toBe(18.02);
  });

  it("changes nothing when the scale can't be reached, but still kegs up in the same keg", async () => {
    const t = setup();
    const id = t.platform();
    const first = await t.kegs.kegUp(id, { name: 'Pale' });
    t.setOffline(true);
    await expect(t.kegs.kegUp(id, { name: 'Stout', container: SMALL })).rejects.toThrow(/didn't answer/);
    expect(t.kegs.activeFor(id)).toMatchObject({ id: first.id, container: { emptyG: 4800 } });
    await expect(t.kegs.swap(id, () => t.kegs.changePlatform!(id, { emptyG: 3200 }))).rejects.toThrow(/didn't answer/);
    expect(t.kegs.activeFor(id)?.id).toBe(first.id);
    expect(await t.kegs.kegUp(id, { name: 'Stout', container: BIG })).toMatchObject({ name: 'Stout' });
    // One that can't be kegged up isn't asked of the scale.
    t.sent.length = 0;
    await expect(t.kegs.kegUp(id, { keggedAt: 1, container: SMALL })).rejects.toThrow(/after that/);
    expect(t.sent).toEqual([]);
  });

  it('is empty when the platform is set up for a different keg, and keeps what it was in', async () => {
    const t = setup();
    const id = t.platform();
    const keg = await t.kegs.kegUp(id, { container: BIG });
    t.advance(HOUR);
    await t.kegs.swap(id, () => t.kegs.changePlatform!(id, { emptyG: 3200 }));
    expect(t.kegs.get(keg.id)).toMatchObject({ endedAt: t.now(), container: { emptyG: 4800 } });
    expect(t.pills.get(id)).toMatchObject({ keg: null, scale: { emptyG: 3200 } });
  });

  it('goes by what the platform was set up for before the first, and between two', async () => {
    const t = setup();
    const id = t.platform();
    const at: Record<string, number> = { start: t.now() };
    const empty = (when: string) => t.pills.measuredBy(id)(at[when]!).platform?.emptyG;
    t.advance(DAY);
    const first = await t.kegs.kegUp(id, { container: SMALL });
    at.first = t.now();
    expect(empty('start')).toBe(4800);
    t.advance(DAY);
    t.kegs.end(first.id);
    t.pills.setPlatform(id, { emptyG: 5000 });
    at.between = t.now() + 1;
    t.advance(DAY);
    expect(empty('between')).toBe(5000);
    await t.kegs.kegUp(id, { container: BIG });
    at.second = t.now();
    expect([empty('start'), empty('first'), empty('between'), empty('second')]).toEqual([4800, 3200, 5000, 4800]);
  });

  it('had more go in than it seemed, if it was filled while the hub was away', async () => {
    const t = setup();
    const id = t.platform();
    const keg = await t.kegs.kegUp(id, { name: 'Pale', container: BIG });
    const start = t.now();
    t.advance(60_000);
    t.weigh(id, 4800);
    // Filled an hour later, and back after what went in was settled.
    t.advance(8 * HOUR);
    t.weigh(id, 22_000);
    expect(t.kegs.get(keg.id)?.startContents).toBe(0);
    t.pills.scaleReadings(id, [{ ts: start + HOUR, weight: 23_000 }], null, { quiet: true });
    expect(t.kegs.get(keg.id)?.startContents).toBe(18_200);
    expect(t.again().get(keg.id)?.startContents).toBe(18_200);
  });

  it('is empty, not less, when it weighs less than its type says', async () => {
    const t = setup();
    const id = t.platform();
    t.weigh(id, 4500);
    expect(t.pills.get(id)!.live.latest).toMatchObject({ weight: 4500, contents: 0, fill: 0, volume: 0 });
  });

  it('has a line for its volume before anything is on it, and one for anything on a platform with no empty weight', async () => {
    const t = setup();
    const history = (id: string) =>
      t.pills.withContents(
        t.store.history(id, t.now() - HOUR, t.now(), { maxPoints: 500, gapMs: HOUR, offsets: { gravity: 0, temperature: 0 } }),
      );
    const id = t.platform();
    t.weigh(id, 0);
    expect(history(id)).toMatchObject({ volume: [null], contents: [null] });
    t.pills.setPlatform(id, { container: 'other', emptyG: 0, capacityG: 0 });
    expect(history(id)).toMatchObject({ contents: [0] });
    t.advance(60_000);
    t.weigh(id, 150);
    expect(history(id).contents).toEqual([0, 150]);
  });

  it('has its chart and CSVs worked out by the keg it was in', async () => {
    const t = setup();
    const id = t.platform();
    const from = t.now();
    await t.kegs.kegUp(id, { name: 'Pale', container: BIG });
    t.weigh(id, 14_900);
    t.advance(DAY);
    await t.kegs.kegUp(id, { name: 'Stout', container: SMALL });
    t.weigh(id, 8250);
    const to = t.now() + 1;

    const history = t.pills.withContents(
      t.store.history(id, from, to, { maxPoints: 500, gapMs: DAY * 2, offsets: { gravity: 0, temperature: 0 } }),
    );
    expect(history.weight).toEqual([14_900, 8250]);
    expect(history.contents).toEqual([10_100, 5050]);
    expect(history.volume).toEqual([10, 5]);

    const pill = t.pills.get(id)!;
    const measuredBy = t.pills.measuredBy.bind(t.pills);
    const litres = (csv: string[]) => csv.slice(1).map((l) => l.trim().split(',').at(-1));
    expect(litres([...csvLines(t.store, pill, from, to, measuredBy(id))])).toEqual(['10.000', '5.000']);
    const dir = join(t.dir, 'csv');
    const [file] = await writeWeeklyCsv(t.store, [pill], [], dir, to, measuredBy);
    expect(litres(readFileSync(join(dir, file!), 'utf8').trim().split('\n'))).toEqual(['10.000', '5.000']);
  });

  it('can be put right later, on its own', async () => {
    const t = setup();
    const id = t.platform();
    const first = await t.kegs.kegUp(id, { name: 'Pale', container: BIG });
    t.weigh(id, 23_000);
    t.advance(DAY);
    const second = await t.kegs.kegUp(id, { name: 'Stout' });
    const fixed = await t.kegs.change(first.id, { name: 'Pale ale', container: { ...BIG, emptyG: 5000 } });
    expect(fixed).toMatchObject({ name: 'Pale ale', startContents: 18_000, container: { emptyG: 5000, density: 1.01 } });
    expect(t.pills.platform(id)?.emptyG).toBe(4800);
    // The one on tap: that's what the platform is set up for.
    expect((await t.kegs.change(second.id, { container: SMALL })).container).toMatchObject({ name: 'Mini', emptyG: 3200 });
    expect(t.pills.platform(id)?.emptyG).toBe(3200);
    await expect(t.kegs.change(first.id, { container: { ...BIG, kind: 'co2' } })).rejects.toThrow(/isn't what it was in/);
    // One that can't be changed isn't changed in part.
    t.advance(HOUR);
    await expect(t.kegs.change(first.id, { keggedAt: second.keggedAt + 1, container: SMALL })).rejects.toThrow(/after it was kegged up/);
    expect(t.kegs.get(first.id)).toMatchObject({ container: { emptyG: 5000 } });
  });
});

describe('kegs saved before they kept the keg they were in', () => {
  /** A keg as versions up to 0.13.0 saved it. */
  const old = (t: ReturnType<typeof setup>, id: string, name: string, from: number, to: number | null) =>
    t.store.saveKeg({
      id: name,
      pill_id: id,
      json: JSON.stringify({ name, style: '', abv: null, brewId: null, startDistance: 293 }),
      kegged_at: from,
      ended_at: to,
      created_at: from,
    });

  it("take the device's as it's set up when the hub starts, so they look the same, and don't change after that", () => {
    const t = setup();
    const id = t.laser();
    const vessel = { capacity: 23, emptyMm: 560, fullMm: 26 };
    t.pills.update(id, { vessel });
    old(t, id, 'Pale', t.now() - 9 * DAY, t.now() - 2 * DAY);
    old(t, id, 'Stout', t.now() - DAY, null);
    const kegs = t.again();
    expect(kegs.list(id).map((k) => k.startVolume)).toEqual([11.5, 11.5]);
    t.pills.update(id, { vessel: { ...vessel, capacity: 19 } });
    expect(kegs.get('Pale')).toMatchObject({ startVolume: 11.5, vessel });
    expect(kegs.get('Stout')).toMatchObject({ startVolume: 9.5, vessel: { capacity: 19 } });
    // Starting again doesn't touch it, though the device is set up for another now.
    expect(t.again().get('Pale')?.startVolume).toBe(11.5);
  });

  it('cope with an older version put back: one it ends keeps its keg, and one it changes the keg of follows it', async () => {
    const t = setup();
    const id = t.laser();
    const first = await t.kegs.kegUp(id, { name: 'Pale' });
    const second = async () => {
      // 0.13.0 ends a keg by saving its JSON again as it was, and changes the vessel without telling the keg.
      const row = t.store.getKegRow(first.id)!;
      t.store.saveKeg({ ...row, ended_at: t.now() });
      old(t, id, 'Theirs', t.now(), null);
    };
    t.advance(DAY);
    await second();
    // As 0.13.0 leaves it, without this version's kegs noticing.
    t.pills.containerChanged = () => undefined;
    t.pills.update(id, { vessel: { capacity: 9.5, emptyMm: 290, fullMm: 26 } });
    const kegs = t.again();
    expect(kegs.get(first.id)?.vessel?.capacity).toBe(19);
    expect(kegs.get('Theirs')?.vessel?.capacity).toBe(9.5);
  });
});

describe('a keg under a Laser Level', () => {
  it('keeps the keg it was in, or is put right later', async () => {
    const t = setup();
    const id = t.laser();
    const first = await t.kegs.kegUp(id, { name: 'Pale' });
    t.advance(60_000);
    t.measure(293);
    const during = t.now();
    t.advance(DAY);
    await t.kegs.swap(id, () => t.pills.update(id, { vessel: { capacity: 9.5, emptyMm: 290, fullMm: 26 } }));
    expect(t.kegs.get(first.id)).toMatchObject({ startVolume: 9.5, endedAt: t.now(), vessel: { capacity: 19 } });
    expect(t.pills.measuredBy(id)(during).vessel?.capacity).toBe(19);
    expect(t.pills.measuredBy(id)(t.now()).vessel?.capacity).toBe(9.5);
    expect(await t.kegs.change(first.id, { vessel: { capacity: 23, emptyMm: 560, fullMm: 26 } })).toMatchObject({ startVolume: 11.5 });
    await expect(t.kegs.kegUp(id, { container: BIG })).rejects.toThrow(/in its settings/);
  });
});

describe('a CO2 cylinder on a scale', () => {
  it('is put on, followed and replaced like a keg, without being one', async () => {
    const t = setup();
    const id = t.platform('co2');
    const co2 = { kind: 'co2' as const, name: 'CO2 6 kg', emptyG: 7000, capacityG: 6000 };
    await expect(t.kegs.kegUp(id, { name: 'Pale' })).rejects.toThrow(/weighing a keg/);
    const first = await t.kegs.kegUp(id, { name: 'Left one', abv: 5, style: 'Dry', container: co2 });
    t.weigh(id, 13_000);
    expect(t.pills.get(id)).toMatchObject({
      keg: null,
      cylinder: { id: first.id, name: 'Left one', style: '', abv: null, startVolume: null, startContents: 6000, container: co2 },
    });
    t.advance(DAY);
    const second = await t.kegs.kegUp(id, { container: { ...co2, emptyG: 7100 } });
    expect(t.kegs.get(first.id)).toMatchObject({ endedAt: second.keggedAt, startContents: 6000, container: { emptyG: 7000 } });
    expect(t.kegs.at(id, first.keggedAt)?.id).toBe(first.id);
    expect(t.kegs.at(id, first.keggedAt - 1)).toBeNull();
    await expect(t.kegs.kegUp(t.platform(), { container: co2 })).rejects.toThrow(/CO2 cylinder/);
  });
});

describe('types of keg', () => {
  const input = { kind: 'keg' as const, name: 'My 12 L', capacityL: 12, capacityG: 99, emptyG: 3900 };

  it("are the common ones, which can't be changed, and people's own, which can", () => {
    const t = setup();
    const types = new KegTypeService(t.store);
    expect(types.list()).toEqual(KEG_TYPES);
    const mine = types.create(input);
    // A keg's size is in litres only, whatever was sent.
    expect(mine).toEqual({ ...input, capacityG: null, id: mine.id, builtIn: false });
    expect(types.create({ kind: 'co2', name: 'Big CO2', capacityL: 5, capacityG: 9000, emptyG: null })).toMatchObject({
      capacityL: null,
      capacityG: 9000,
    });
    expect(types.update(mine.id, { emptyG: 4000 })).toMatchObject({ name: 'My 12 L', capacityL: 12, emptyG: 4000 });
    expect(
      types
        .list()
        .slice(0, 3)
        .map((x) => x.name),
    ).toEqual(['Big CO2', 'My 12 L', KEG_TYPES[0]!.name]);
    expect(() => types.update('kegland-19', { emptyG: 1 })).toThrow(/comes with BrewHooker/);
    expect(() => types.delete('nope')).toThrow(/Unknown/);
    types.delete(mine.id);
    expect(new KegTypeService(t.store).list().map((x) => x.name)).not.toContain('My 12 L');
    expect(typeCapacityG(KEG_TYPES[0]!, 1.01)).toBe(19_190);
  });

  it('keep what a newer version saved with them, and leave out what this one cannot read', () => {
    const t = setup();
    const saved = {
      version: 2,
      types: [
        { id: 'a', ...input, colour: 'red' },
        { id: 'b', kind: 'cask', name: 'Firkin' },
      ],
    };
    t.store.setMeta(KEG_TYPES_KEY, JSON.stringify(saved));
    const types = new KegTypeService(t.store);
    expect(
      types
        .list()
        .filter((x) => !x.builtIn)
        .map((x) => x.id),
    ).toEqual(['a']);
    types.update('a', { name: 'Renamed' });
    const after = JSON.parse(t.store.getMeta(KEG_TYPES_KEY)!) as typeof saved;
    expect(after).toMatchObject({ version: 2, types: [{ id: 'a', name: 'Renamed', colour: 'red' }, saved.types[1]!] });
  });
});

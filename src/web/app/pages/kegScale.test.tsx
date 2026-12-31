// @vitest-environment happy-dom
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_PLATFORM, KEG_TYPES, type History, type Keg, type KegType, type ScaleEvent } from '@rapthooker/shared';
import { makePill, makeReading, makeScale, renderWithHub, toastTexts, type PillOverrides } from '../test/render';
import { KegStrip } from './devices/keg';
import { HistoryPanel } from './pill/HistoryPanel';
import { KegPanel } from './pill/KegPanel';
import { ScalePlatformPanel } from './pill/ScalePanel';
import { KegTypesSection } from './settings/KegTypesSection';

/** The lines the chart was last asked for, and how much was left at each point. */
const drawn = vi.hoisted(() => ({ series: [] as string[], volume: [] as (number | null)[] | undefined }));
vi.mock('../components/Chart', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  Chart: ({ series, history }: { series: string[]; history: History | null }) => {
    Object.assign(drawn, { series, volume: history?.volume });
    return null;
  },
}));

const DAY = 86_400_000;
const noGravity = { gravity: null, pillGravity: null, velocity: null, pillVelocity: null, tilt: null, x: null, y: null, z: null };

const scale = (over: PillOverrides = {}) =>
  makePill({
    id: 'scale-3c84279a1b2c-0',
    kind: 'scale',
    name: 'Keezer left',
    address: 'SCALE:3C84279A1B2C:0',
    raptId: 'SCALE:3C84279A1B2C:0',
    scale: { ...DEFAULT_PLATFORM, board: '3c84279a1b2c', index: 0, container: 'keg', emptyG: 4200, capacityG: 19_190, calibrated: true },
    servingUnit: null,
    keg: null,
    cylinder: null,
    live: { latest: makeReading({ ...noGravity, temperature: null, battery: null, weight: 9000, contents: 4800 }) },
    ...over,
  });
const co2Scale = (over: PillOverrides = {}) =>
  scale({
    scale: { ...DEFAULT_PLATFORM, board: '3c84279a1b2c', index: 0, container: 'co2', emptyG: 7000, capacityG: 6000, calibrated: true },
    live: { latest: makeReading({ ...noGravity, temperature: null, battery: null, weight: 10_000, contents: 3000 }) },
    ...over,
  });

const kegged = (over: Partial<Keg> = {}): Keg => ({
  id: 'keg-1',
  pillId: 'scale-3c84279a1b2c-0',
  name: 'Mass Lager',
  style: '',
  abv: null,
  brewId: null,
  keggedAt: Date.now() - 2 * DAY,
  endedAt: null,
  createdAt: 0,
  startVolume: 18,
  startContents: 18_180,
  container: { kind: 'keg', name: 'KegLand 19 L', emptyG: 4200, capacityG: 19_190, density: 1.01 },
  ...over,
});

const mine: KegType = { id: 'mini', kind: 'keg', name: 'Mini', capacityL: 9.5, capacityG: null, emptyG: 3210, builtIn: false };

/** Routes for a dialog, with what the scale says is on it. */
const routes = (on: { gross?: number | null; stable?: boolean; calibrated?: boolean } | null, more: Record<string, unknown> = {}) => ({
  'GET /api/kegs': [],
  'GET /api/brews': [],
  'GET /api/keg-types': [mine, ...KEG_TYPES],
  'GET /api/pills/*/scale/status': on ? { platform: { i: 0, stable: true, calibrated: true, ...on } } : new Response('{}', { status: 502 }),
  'POST /api/kegs': kegged(),
  ...more,
});

async function open(pill: ReturnType<typeof scale>, r: ReturnType<typeof routes>, button = 'Keg up') {
  const view = await renderWithHub(<KegPanel pill={pill} />, { pills: [pill], routes: r });
  fireEvent.click(screen.getByRole('button', { name: button }));
  const dialog = within(await screen.findByRole('dialog', { name: button }));
  return { view, dialog, live: () => dialog.getByRole('group', { name: 'On the scale now' }).textContent };
}

describe('A keg on a scale', () => {
  it("says it's lifted off, not that there are no readings, and calls beers kegs when there's a cylinder on", async () => {
    const live = {
      at: Date.now(),
      ok: true,
      stable: true,
      removed: true,
      fault: false,
      low: false,
      empty: false,
      leak: false,
      lossRate: null,
      grossG: 0,
      day: null,
    };
    const off = scale({ keg: kegged(), scaleLive: live, live: { latest: makeReading({ ...noGravity, weight: 0, contents: null }) } });
    const view = await renderWithHub(<KegStrip keg={off.keg!} pill={off} />, { pills: [off] });
    expect(document.body.textContent).toContain('Lifted off');
    expect(document.body.textContent).not.toContain('Waiting for readings');
    view.unmount();

    await renderWithHub(<KegPanel pill={co2Scale()} />, {
      pills: [co2Scale()],
      routes: routes(null, { 'GET /api/kegs': [kegged({ endedAt: Date.now() - DAY })] }),
    });
    expect(await screen.findByRole('list', { name: 'Earlier kegs' })).toBeTruthy();
  });
});

describe("What's left in a keg by its pours", () => {
  const start = Date.now() - 2 * DAY;
  const keg = kegged({ keggedAt: start, leftVolume: 13.9, leftContents: 14_039 });
  const reading = { ...noGravity, temperature: null, battery: null, weight: 18_600, contents: 14_039, volume: 13.9, fill: 73.2 };
  const byPours = (more: object = {}) =>
    scale({ keg, live: { latest: makeReading({ ...reading, weighed: 14_400, weighedVolume: 14.26, ...more }) } });

  it('says so, with what the scale reads, and still knows when the keg is lifted off', async () => {
    const pill = byPours();
    const view = await renderWithHub(<KegPanel pill={pill} />, { pills: [pill], routes: routes(null) });
    expect(screen.getByText('Left').parentElement!.textContent).toBe('Left13.9 L');
    expect(screen.getByText('Poured').parentElement!.textContent).toBe('Poured4.1 L');
    expect(screen.getByText('What’s left is worked out from the pours. The scale itself reads 14.3 L.')).toBeTruthy();
    view.unmount();

    const off = byPours({ weight: 0, weighed: null, weighedVolume: null });
    off.scaleLive = { removed: true } as typeof off.scaleLive;
    const again = await renderWithHub(<KegPanel pill={off} />, { pills: [off], routes: routes(null) });
    expect(screen.getByText('What’s left is worked out from the pours.')).toBeTruthy();
    again.unmount();
    await renderWithHub(<KegStrip keg={off.keg!} pill={off} />, { pills: [off] });
    expect(document.body.textContent).toContain('13.9 L left');
  });

  it("has the weight's line on its chart to switch on, and puts the chart right with each pour", async () => {
    const pill = byPours();
    const ts = [start + 1000, Date.now() - 60_000];
    const nulls = ts.map(() => null);
    let left = [18, 18];
    const view = await renderWithHub(<HistoryPanel pill={pill} />, {
      pills: [pill],
      routes: routes(null, {
        'GET /api/pills/*/history': () => ({
          ...{ pillId: pill.id, from: start, to: Date.now(), bucketMs: 0, ts },
          ...{ gravity: nulls, temperature: nulls, velocity: nulls, battery: nulls, rssi: nulls, tilt: nulls, implausible: nulls },
          ...{
            weight: [22_380, 22_400],
            volume: left,
            contents: left.map((l) => l * 1010),
            weighed: [18_180, 18_200],
            weighedVolume: [18, 18],
          },
        }),
      }),
    });
    await waitFor(() => expect(drawn.volume).toEqual([18, 18]));
    expect(drawn.series).toEqual(['volume']);
    fireEvent.click(screen.getByRole('button', { name: 'By weight' }));
    expect(drawn.series).toEqual(['volume', 'weighed']);

    // One the hub only hears of now was poured before the last reading.
    left = [18, 17.5];
    const event: ScaleEvent = { id: 1, pillId: pill.id, at: ts[1]! - 1000, kind: 'pour', data: { g: 505 } };
    await view.push({ type: 'scale-event', event });
    await waitFor(() => expect(drawn.volume).toEqual([18, 17.5]));
    // Something the scale only logs.
    left = [18, 17.3];
    await view.push({ type: 'history', pillId: pill.id });
    await waitFor(() => expect(drawn.volume).toEqual([18, 17.3]));
    view.unmount();

    // Not beside a keg that goes by its weight, though it was switched on.
    const plain = scale({ keg: kegged() });
    await renderWithHub(<HistoryPanel pill={plain} />, { pills: [plain], routes: routes(null) });
    expect(screen.queryByRole('button', { name: 'By weight' })).toBeNull();
    expect(drawn.series).toEqual(['volume']);
  });
});

describe('Kegging up on a scale', () => {
  it('shows live what the scale reads with the keg picked, and kegs up in it', async () => {
    const { view, dialog, live } = await open(scale(), routes({ gross: 23_000 }));
    // As it's set up: 23.0 − 4.2 = 18.8 kg.
    await waitFor(() => expect(live()).toContain('18.6 L98% full'));
    const pick = dialog.getByLabelText('Keg type') as HTMLSelectElement;
    expect(pick.selectedOptions[0]!.textContent).toBe('As it’s set up now · 19 L, 4.2 kg empty');
    await waitFor(() => expect(pick.querySelectorAll('optgroup')).toHaveLength(2));
    expect([...pick.querySelectorAll('optgroup')].map((g) => g.label)).toEqual(['Yours', 'Common ones, approximate']);
    // Kegs only: a cylinder isn't offered for a beer.
    expect(pick.textContent).not.toContain('CO2');

    fireEvent.change(pick, { target: { value: 'type:kegland-19' } });
    expect((dialog.getByLabelText('Empty, it weighs (kg)') as HTMLInputElement).value).toBe('4.8');
    expect(live()).toContain('18.0 L95% full');
    expect(live()).toContain('Steady');
    expect(live()).toContain('23.00 kg on the scale − 4.80 kg empty = 18.20 kg of beer. At 1.01 kg a litre, that’s 18.0 L.');

    fireEvent.change(dialog.getByLabelText('Name'), { target: { value: 'Mass Lager' } });
    fireEvent.submit(dialog.getByLabelText('Name').closest('form')!);
    await waitFor(() => expect(view.calls('POST /api/kegs')).toHaveLength(1));
    expect(view.calls('POST /api/kegs')[0]!.body).toEqual({
      pillId: 'scale-3c84279a1b2c-0',
      name: 'Mass Lager',
      style: '',
      abv: null,
      brewId: null,
      container: { kind: 'keg', name: 'KegLand 19 L', emptyG: 4800, capacityG: 19_190 },
    });
    await waitFor(() => expect(toastTexts()).toContain('Mass Lager kegged up: Cheers! 🍻'));
  });

  it.each([
    [30_000, "That's more than the keg holds. Is it the right type?"],
    [4000, "That's lighter than the empty keg. Is it the right type?"],
    [120, "There's nothing on the scale."],
  ])('warns when %i g makes no sense, without stopping it', async (gross, warning) => {
    const { dialog } = await open(scale({ keg: null }), routes({ gross }));
    expect(await dialog.findByText(warning)).toBeTruthy();
    expect((dialog.getByRole('button', { name: 'Keg up' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("needs an empty weight for a keg nobody knows it of, and says so when it isn't settled or calibrated", async () => {
    const { view, dialog, live } = await open(scale(), routes({ gross: 12_000, stable: false, calibrated: false }));
    await waitFor(() => expect(live()).toContain('Settling…'));
    expect(live()).toContain("The scale isn't calibrated yet");
    await waitFor(() => expect(dialog.getByLabelText('Keg type').textContent).toContain('KegLand 9.5 L'));
    fireEvent.change(dialog.getByLabelText('Keg type'), { target: { value: 'type:kegland-9-5' } });
    expect((dialog.getByLabelText('Empty, it weighs (kg)') as HTMLInputElement).value).toBe('');
    expect(live()).toContain('Say what it weighs empty');
    fireEvent.submit(dialog.getByLabelText('Name').closest('form')!);
    expect(view.calls('POST /api/kegs')).toHaveLength(0);
    fireEvent.change(dialog.getByLabelText('Empty, it weighs (kg)'), { target: { value: '3,1' } });
    fireEvent.submit(dialog.getByLabelText('Name').closest('form')!);
    await waitFor(() => expect(view.calls('POST /api/kegs')).toHaveLength(1));
    expect(view.calls('POST /api/kegs')[0]!.body).toMatchObject({ container: { emptyG: 3100, capacityG: 9595 } });
  });

  it('goes by how the platform is set up now, though that changed while the dialog was open', async () => {
    const pill = scale();
    const { view, dialog } = await open(pill, routes({ gross: 23_000 }));
    const empty = dialog.getByLabelText('Empty, it weighs (kg)') as HTMLInputElement;
    expect(empty.value).toBe('4.2');
    // Someone weighs it empty from another browser.
    const now = { ...pill, scale: { ...pill.scale!, emptyG: 4350 } };
    view.rerender(<KegPanel pill={now} />);
    expect(empty.value).toBe('4.35');
    fireEvent.submit(dialog.getByLabelText('Name').closest('form')!);
    await waitFor(() => expect(view.calls('POST /api/kegs')).toHaveLength(1));
    expect(view.calls('POST /api/kegs')[0]!.body).toMatchObject({ container: { emptyG: 4350 } });
  });

  it('asks what it weighs empty when the platform was never set up, and takes nothing on it for no keg', async () => {
    const pill = scale({ scale: { ...scale().scale!, emptyG: 0, capacityG: 0 } });
    const { view, dialog } = await open(pill, routes({ gross: -12 }));
    const pick = dialog.getByLabelText('Keg type') as HTMLSelectElement;
    expect(pick.selectedOptions[0]!.textContent).toBe('Pick a type');
    const empty = dialog.getByLabelText('Empty, it weighs (kg)') as HTMLInputElement;
    expect(empty.value).toBe('');
    // Reading just under zero, there's no empty keg to weigh.
    await waitFor(() => expect(dialog.getByText('Steady')).toBeTruthy());
    expect((dialog.getByRole('button', { name: 'It’s on there empty' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.submit(dialog.getByLabelText('Name').closest('form')!);
    expect(view.calls('POST /api/kegs')).toHaveLength(0);
    await waitFor(() => expect(pick.textContent).toContain('KegLand 19 L'));
    fireEvent.change(pick, { target: { value: 'type:kegland-19' } });
    fireEvent.submit(dialog.getByLabelText('Name').closest('form')!);
    await waitFor(() => expect(view.calls('POST /api/kegs')).toHaveLength(1));
    expect(view.calls('POST /api/kegs')[0]!.body).toMatchObject({ container: { emptyG: 4800, capacityG: 19_190 } });
  });

  it('adds a type there, with its empty weight taken from the scale', async () => {
    const added: KegType = { id: 'new-1', kind: 'keg', name: 'Shed keg', capacityL: 12, capacityG: null, emptyG: 3870, builtIn: false };
    const { view, dialog } = await open(scale(), routes({ gross: 3870 }, { 'POST /api/keg-types': added }));
    fireEvent.change(dialog.getByLabelText('Keg type'), { target: { value: 'new' } });
    const fromScale = dialog.getByRole('button', { name: 'It’s on there empty' }) as HTMLButtonElement;
    await waitFor(() => expect(fromScale.disabled).toBe(false));
    fireEvent.click(fromScale);
    fireEvent.change(dialog.getByLabelText('What to call it'), { target: { value: 'Shed keg' } });
    const save = dialog.getByRole('button', { name: 'Save type' }) as HTMLButtonElement;
    fireEvent.click(save);
    // It has to hold something.
    await waitFor(() => expect(save.disabled).toBe(false));
    expect(view.calls('POST /api/keg-types')).toHaveLength(0);
    fireEvent.change(dialog.getByLabelText(/^Holds \(litres\)/), { target: { value: '12' } });
    fireEvent.click(save);
    await waitFor(() => expect(view.calls('POST /api/keg-types')).toHaveLength(1));
    expect(view.calls('POST /api/keg-types')[0]!.body).toEqual({
      kind: 'keg',
      name: 'Shed keg',
      capacityL: 12,
      capacityG: null,
      emptyG: 3870,
    });
    await waitFor(() => expect((dialog.getByLabelText('Keg type') as HTMLSelectElement).value).toBe('type:new-1'));
    fireEvent.submit(dialog.getByLabelText('Name').closest('form')!);
    await waitFor(() => expect(view.calls('POST /api/kegs')).toHaveLength(1));
    // Saved once.
    expect(view.calls('POST /api/keg-types')).toHaveLength(1);
    expect(view.calls('POST /api/kegs')[0]!.body).toMatchObject({ container: { name: 'Shed keg', emptyG: 3870, capacityG: 12_120 } });
  });

  it("uses the last reading when the scale doesn't answer, and can still keg up in the same keg", async () => {
    const { view, dialog, live } = await open(scale(), routes(null));
    await waitFor(() => expect(live()).toContain("The scale isn't answering, so this is from"));
    expect(live()).toContain('4.8 L25% full');
    expect(live()).not.toContain('It has to be on');
    expect((dialog.getByRole('button', { name: 'It’s on there empty' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(dialog.getByLabelText('Empty, it weighs (kg)'), { target: { value: '4.8' } });
    expect(live()).toContain('It has to be on to change what’s on it.');
    fireEvent.submit(dialog.getByLabelText('Name').closest('form')!);
    await waitFor(() => expect(view.calls('POST /api/kegs')).toHaveLength(1));
  });
});

describe('A CO2 cylinder on a scale', () => {
  it('is put on with its own dialog, and shows how much of it has been used', async () => {
    const { view, dialog, live } = await open(co2Scale(), routes({ gross: 12_800 }), 'New cylinder');
    await waitFor(() => expect(live()).toContain('5.80 kg97% full'));
    expect(live()).toContain('12.80 kg on the scale − 7.00 kg empty = 5.80 kg of CO2');
    expect(dialog.queryByLabelText('Style')).toBeNull();
    expect(dialog.queryByLabelText('ABV (%)')).toBeNull();
    expect(view.calls('GET /api/brews')).toHaveLength(0);
    fireEvent.change(dialog.getByLabelText('Empty, it weighs (kg)'), { target: { value: '6.9' } });
    fireEvent.submit(dialog.getByLabelText('Name (optional)').closest('form')!);
    await waitFor(() => expect(view.calls('POST /api/kegs')).toHaveLength(1));
    expect(view.calls('POST /api/kegs')[0]!.body).toEqual({
      pillId: 'scale-3c84279a1b2c-0',
      name: '',
      container: { kind: 'co2', name: '', emptyG: 6900, capacityG: 6000 },
    });
    view.unmount();

    const on = kegged({
      name: '',
      startVolume: null,
      startContents: 5900,
      container: { kind: 'co2', name: 'CO2 6 kg', emptyG: 7000, capacityG: 6000, density: 1.01 },
    });
    await renderWithHub(<KegPanel pill={co2Scale({ cylinder: on })} />, {
      pills: [co2Scale({ cylinder: on })],
      routes: { 'GET /api/kegs': [on] },
    });
    expect(screen.getByRole('button', { name: 'CO2 6 kg' })).toBeTruthy();
    expect(screen.getByText('In use')).toBeTruthy();
    expect([...document.querySelectorAll('.stat')].map((s) => s.textContent)).toEqual([
      'Started with5.90 kg',
      'Left3.00 kg',
      'Used2.90 kg',
      expect.stringMatching(/^On for2/),
    ]);
  });
});

describe('An earlier keg', () => {
  it('can be put right without anything to do with the scale', async () => {
    const before = kegged({ id: 'keg-0', name: 'Stout', endedAt: Date.now() - DAY });
    const pill = scale();
    const view = await renderWithHub(<KegPanel pill={pill} />, {
      pills: [pill],
      routes: { ...routes({ gross: 1 }), 'GET /api/kegs': [before], 'PATCH /api/kegs/*': before },
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Stout' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Edit Stout' }));
    expect(dialog.queryByRole('group', { name: 'On the scale now' })).toBeNull();
    expect(view.calls('GET /api/pills/*/scale/status')).toHaveLength(0);
    const pick = dialog.getByLabelText('Keg type') as HTMLSelectElement;
    expect(pick.selectedOptions[0]!.textContent).toBe('As it was · KegLand 19 L · 4.2 kg empty');
    await waitFor(() => expect(pick.textContent).toContain('Mini'));
    fireEvent.change(pick, { target: { value: 'type:mini' } });
    fireEvent.submit(dialog.getByLabelText('Name').closest('form')!);
    await waitFor(() => expect(view.calls('PATCH /api/kegs/*')).toHaveLength(1));
    expect(view.calls('PATCH /api/kegs/*')[0]!.body).toMatchObject({
      name: 'Stout',
      container: { kind: 'keg', name: 'Mini', emptyG: 3210, capacityG: 9595 },
    });
  });
});

describe("Changing a scale's settings with a beer on tap", () => {
  it('puts them right for it, or ends it when it is a different keg', async () => {
    const pill = scale({ keg: kegged() });
    const view = await renderWithHub(<ScalePlatformPanel pill={pill} />, {
      pills: [pill],
      routes: { 'GET /api/pills/*/scale/events': [], 'PATCH /api/pills/*/scale': { ...pill.scale, emptyG: 3200 } },
    });
    const empty = screen.getByLabelText('Empty, it weighs (kg)');
    const save = () => fireEvent.submit(empty.closest('form')!);
    expect(screen.queryByLabelText(/It’s a different keg/)).toBeNull();
    // Only what says how much is in it asks.
    fireEvent.change(screen.getByLabelText('Running low under (%)'), { target: { value: '20' } });
    expect(screen.queryByLabelText(/It’s a different keg/)).toBeNull();
    fireEvent.change(empty, { target: { value: '3.2' } });
    expect((screen.getByLabelText(/It’s a different keg/) as HTMLInputElement).checked).toBe(false);
    save();
    await waitFor(() => expect(view.calls('PATCH /api/pills/*/scale')).toHaveLength(1));
    expect(view.calls('PATCH /api/pills/*/scale')[0]!.body).toEqual({ emptyG: 3200, lowPct: 20 });

    fireEvent.change(empty, { target: { value: '3.3' } });
    fireEvent.click(screen.getByLabelText(/It’s a different keg/));
    save();
    await waitFor(() => expect(view.calls('PATCH /api/pills/*/scale')).toHaveLength(2));
    expect(view.calls('PATCH /api/pills/*/scale')[1]!.body).toMatchObject({ emptyG: 3300, endKeg: true });

    // A cylinder in its place: there's nothing to ask.
    fireEvent.change(screen.getByLabelText('Container'), { target: { value: 'co2' } });
    expect(screen.getByText('Saving this ends Mass Lager: it’s kept with the earlier ones.')).toBeTruthy();
    save();
    await waitFor(() => expect(view.calls('PATCH /api/pills/*/scale')).toHaveLength(3));
    expect(view.calls('PATCH /api/pills/*/scale')[2]!.body).toMatchObject({ container: 'co2', endKeg: true });
  });
});

describe("What's on a scale", () => {
  it("keeps what's been typed when something else about it changes", async () => {
    const pill = co2Scale();
    const view = await renderWithHub(<ScalePlatformPanel pill={pill} />, {
      pills: [pill],
      routes: { 'GET /api/pills/*/scale/events': [], 'PATCH /api/pills/*/scale': pill.scale! },
    });
    const box = (label: string) => screen.getByLabelText(label) as HTMLInputElement;
    fireEvent.change(box('Container'), { target: { value: 'keg' } });
    fireEvent.change(box('It holds (kg)'), { target: { value: '19.19' } });
    // Weighed empty, alongside.
    view.rerender(<ScalePlatformPanel pill={{ ...pill, scale: { ...pill.scale!, emptyG: 4310 } }} />);
    expect([box('Container').value, box('It holds (kg)').value, box('Empty, it weighs (kg)').value]).toEqual(['keg', '19.19', '4.31']);
    fireEvent.submit(box('Container').closest('form')!);
    await waitFor(() => expect(view.calls('PATCH /api/pills/*/scale')).toHaveLength(1));
    expect(view.calls('PATCH /api/pills/*/scale')[0]!.body).toEqual({ container: 'keg', capacityG: 19_190 });
    // Saved: they show what the scale has.
    await waitFor(() => expect(box('It holds (kg)').value).toBe('6'));
  });
});

describe("A scale's Bluetooth relay", () => {
  const costs = /short of memory and can’t check for updates .* The hub’s webhooks work as usual\./;
  it.each([
    ['rbscale-a', true],
    ['esp32s3-supermini', false],
  ])('says what it is for, and what it costs the board that is short of memory (%s)', async (model, short) => {
    const pill = scale();
    const board = makeScale({ model });
    const view = await renderWithHub(<ScalePlatformPanel pill={pill} />, {
      pills: [pill],
      scales: [board],
      routes: {
        'GET /api/pills/*/scale/events': [],
        'PATCH /api/scales/*': { ...board, relay: { ...board.relay!, enabled: true } },
      },
    });
    const relay = await screen.findByRole('switch', { name: 'Pass on what it hears over Bluetooth' });
    expect(relay.getAttribute('aria-checked')).toBe('false');
    expect(screen.getByText(/^Switch it on if a RAPT device or Tilt is out of the hub’s reach/)).toBeTruthy();
    expect(screen.queryByText(costs) !== null).toBe(short);
    fireEvent.click(relay);
    await waitFor(() => expect(view.calls('PATCH /api/scales/*')[0]!.body).toEqual({ relay: true }));
    await waitFor(() => expect(relay.getAttribute('aria-checked')).toBe('true'));
  });
});

describe('Pours from a keg on a scale', () => {
  const T = 1_797_000_000;
  let id = 0;
  const pour = (at: number, g: number, more: Record<string, unknown> = {}): ScaleEvent => ({
    id: ++id,
    pillId: 'scale-3c84279a1b2c-0',
    at: (T + at) * 1000,
    kind: 'pour',
    data: { g, ml: Math.round(g / 1.01), started: T + at, ...more },
  });
  const rows = () =>
    within(screen.getByRole('region', { name: 'What it noticed' }))
      .getAllByRole('listitem')
      .map((li) => li.querySelector('.grow')!.textContent);

  it('are listed a drink at a time, with each go and the purge, and as they were before the scale said', async () => {
    const pill = scale();
    const drink = { drink: T };
    // Newest first, as the hub has them.
    const events = [
      pour(700, 303, { drink: T + 700 }),
      pour(45, 131, drink),
      pour(30, 91, { ...drink, top_up: true }),
      pour(0, 288, { ...drink, purged_g: 51, purged_ml: 50 }),
      pour(-900, 91, { top_up: true }),
      pour(-930, 505),
    ];
    const view = await renderWithHub(<ScalePlatformPanel pill={pill} />, {
      pills: [pill],
      routes: { 'GET /api/pills/*/scale/events': events },
    });
    await waitFor(() =>
      expect(rows()).toEqual([
        'Poured 300 ml',
        'Poured 505 ml, after purging 50 ml3 goes: 285 ml, 90 ml, 130 ml',
        'Topped up 90 ml',
        'Poured 500 ml',
      ]),
    );
    // A top-up is only known to be one a minute later: it's added to its drink.
    await view.push({ type: 'scale-event', event: pour(730, 51, { drink: T + 700, top_up: true }) });
    await waitFor(() => expect(rows()[0]).toBe('Poured 350 ml2 goes: 300 ml, 50 ml'));
    expect(rows()).toHaveLength(4);
    // What it noticed while this browser was away is there once it's back.
    events.unshift(pour(2000, 505));
    await view.reconnect();
    await waitFor(() => expect(rows()[0]).toBe('Poured 500 ml'));
  });

  it('are counted by settings kept out of the way, in ml, that can be put back', async () => {
    const pill = scale({ scale: { ...scale().scale!, drinkMaxMl: 500, purgeMaxG: 202 } });
    const view = await renderWithHub(<ScalePlatformPanel pill={pill} />, {
      pills: [pill],
      routes: { 'GET /api/pills/*/scale/events': [], 'PATCH /api/pills/*/scale': pill.scale! },
    });
    const section = screen.getByText('How pours are counted').closest('details')!;
    expect(section.open).toBe(false);
    const box = (label: RegExp) => within(section).getByLabelText(label) as HTMLInputElement;
    const shown = () => [/^Same drink/, /^Biggest drink \(ml\)/, /^Small pour/, /^Ignore anything/].map((l) => box(l).value);
    expect(shown()).toEqual(['60', '500', '200', '40']);
    const save = () => fireEvent.submit(section.closest('form')!);
    fireEvent.change(box(/^Ignore anything/), { target: { value: '30' } });
    save();
    await waitFor(() => expect(view.calls('PATCH /api/pills/*/scale')).toHaveLength(1));
    // The scale keeps the small ones in grams: of the beer it says it is now, if that's changed too.
    expect(view.calls('PATCH /api/pills/*/scale')[0]!.body).toEqual({ pourMinG: 30.3 });
    const density = screen.getByLabelText('Beer density (g/ml)');
    fireEvent.change(density, { target: { value: '1.05' } });
    fireEvent.change(box(/^Ignore anything/), { target: { value: '30' } });
    save();
    await waitFor(() => expect(view.calls('PATCH /api/pills/*/scale')).toHaveLength(2));
    expect(view.calls('PATCH /api/pills/*/scale')[1]!.body).toEqual({ density: 1.05, pourMinG: 31.5 });
    fireEvent.change(density, { target: { value: '1.01' } });

    fireEvent.click(within(section).getByRole('button', { name: 'Back to the usual ones' }));
    expect(shown()).toEqual(['60', '600', '100', '40']);
    save();
    await waitFor(() => expect(view.calls('PATCH /api/pills/*/scale')).toHaveLength(3));
    expect(view.calls('PATCH /api/pills/*/scale')[2]!.body).toEqual({ drinkMaxMl: 600, purgeMaxG: 100 });
  });

  it('have no biggest drink to set on older firmware, and nothing to set for a cylinder', async () => {
    const pill = scale();
    const view = await renderWithHub(<ScalePlatformPanel pill={pill} />, {
      pills: [pill],
      routes: { 'GET /api/pills/*/scale/events': [] },
    });
    expect(screen.queryByLabelText(/Biggest drink/)).toBeNull();
    expect(screen.getByLabelText(/^Purge up to/)).toBeTruthy();
    view.unmount();
    const co2 = co2Scale();
    await renderWithHub(<ScalePlatformPanel pill={co2} />, { pills: [co2], routes: { 'GET /api/pills/*/scale/events': [] } });
    expect(screen.queryByText('How pours are counted')).toBeNull();
  });
});

describe('Kegs and cylinders in Settings', () => {
  it('only show once there is a scale, and are added, changed and deleted', async () => {
    const none = await renderWithHub(<KegTypesSection />, { pills: [makePill()], routes: { 'GET /api/keg-types': [] } });
    expect(screen.queryByText('Kegs and cylinders')).toBeNull();
    none.unmount();

    const view = await renderWithHub(<KegTypesSection />, {
      pills: [scale()],
      afterLoad: true,
      routes: {
        'GET /api/keg-types': [mine, ...KEG_TYPES],
        'POST /api/keg-types': mine,
        'PATCH /api/keg-types/*': mine,
        'DELETE /api/keg-types/*': new Response(null, { status: 204 }),
      },
    });
    const list = within(await screen.findByRole('list', { name: 'Yours' }));
    expect(list.getByText('Keg · 9.5 L, 3.21 kg empty')).toBeTruthy();
    // The ones that come with it aren't the owner's to change.
    expect(screen.queryByRole('button', { name: 'Edit KegLand 19 L' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Edit Mini' }));
    let dialog = within(await screen.findByRole('dialog', { name: 'Edit Mini' }));
    fireEvent.change(dialog.getByLabelText('Empty, it weighs (kg)'), { target: { value: '' } });
    fireEvent.submit(dialog.getByLabelText('Name').closest('form')!);
    await waitFor(() => expect(view.calls('PATCH /api/keg-types/*')).toHaveLength(1));
    expect(view.calls('PATCH /api/keg-types/*')[0]!.body).toEqual({ name: 'Mini', capacityL: 9.5, capacityG: null, emptyG: null });

    fireEvent.click(screen.getByRole('button', { name: 'Add one' }));
    dialog = within(await screen.findByRole('dialog', { name: 'Add a keg or cylinder' }));
    fireEvent.click(dialog.getByRole('button', { name: 'CO2 cylinder' }));
    fireEvent.change(dialog.getByLabelText('Name'), { target: { value: 'Big one' } });
    fireEvent.change(dialog.getByLabelText('It holds (kg)'), { target: { value: '9' } });
    fireEvent.submit(dialog.getByLabelText('Name').closest('form')!);
    await waitFor(() => expect(view.calls('POST /api/keg-types')).toHaveLength(1));
    expect(view.calls('POST /api/keg-types')[0]!.body).toEqual({
      kind: 'co2',
      name: 'Big one',
      capacityL: null,
      capacityG: 9000,
      emptyG: null,
    });

    fireEvent.click(screen.getByRole('button', { name: 'Delete Mini' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(view.calls('DELETE /api/keg-types/*')).toHaveLength(1));
  });
});

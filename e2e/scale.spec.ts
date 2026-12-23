import type { FoundScale, Keg, Pill, ScaleBoard } from '@rapthooker/shared';
import { expect, test } from './helpers';

/** The pretend scale already on the network (two platforms: a CO2 cylinder and a keg), from the hub's mock mode. */
const SCALE = '024248000004';
const CO2 = `scale-${SCALE}-0`;
const KEG = `scale-${SCALE}-1`;

// Removes the scale again at the end, so the specs after this one see the hub as they would without it.
test('a RogueBrew Scale on the network is added from its tab, set up, zeroed, updated and removed', async ({ page, request }) => {
  test.setTimeout(90_000);
  try {
    await page.goto('/#/');
    await page.getByRole('button', { name: 'Add device' }).first().click();
    const dialog = page.getByRole('dialog', { name: 'Add a device' });
    await dialog.getByRole('tab', { name: /RogueBrew Scale/ }).click();
    const network = dialog.getByRole('region', { name: 'On your network' });
    const found = network.locator('.hotspot').filter({ hasText: `rb-scale-${SCALE.slice(-6)}` });
    await expect(found).toBeVisible({ timeout: 30_000 });
    await found.getByRole('button', { name: 'Add' }).click();
    await expect(dialog.getByRole('heading', { name: /is added/ })).toBeVisible({ timeout: 30_000 });
    await dialog.getByRole('link', { name: 'Set up what it weighs' }).click();

    // Its first platform, a CO2 cylinder.
    await expect(page).toHaveURL(new RegExp(`#/pill/${CO2}$`));
    await expect(page.getByRole('heading', { level: 1, name: 'CO2' })).toBeVisible();
    await expect(page.locator('.hero').getByText('Left')).toBeVisible();
    await expect(page.locator('.hero .gravity-value')).toContainText('kg');

    // What's on it: saved on the scale, and the hub's copy follows.
    const panel = page.locator('.scale-panel');
    const holds = panel.getByLabel('It holds (kg)');
    await expect(holds).toHaveValue('6.35');
    await expect(panel.getByLabel('Container')).toHaveValue('co2');
    await holds.fill('6.5');
    await panel.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText('Saved on the scale')).toBeVisible();
    await expect
      .poll(async () => ((await (await request.get('/api/pills')).json()) as Pill[]).find((p) => p.id === CO2)?.scale?.capacityG)
      .toBe(6500);

    // Zeroing it: the scale does it, and says how it went.
    await panel.getByRole('button', { name: 'Start', exact: true }).click();
    await expect(panel.getByText('On it now')).toBeVisible();
    await panel.getByRole('button', { name: 'Zero', exact: true }).click();
    await expect(panel.locator('.notice.success')).toBeVisible();
    await expect(panel.getByRole('heading', { name: 'What it noticed' })).toBeVisible();

    // It updates itself: it says what newer firmware it found, and installs it when asked.
    const board = page.getByRole('region', { name: 'The scale' });
    await expect(board.getByRole('button', { name: 'Check for updates' })).toBeVisible();
    await board.getByRole('button', { name: 'Update to 1.1.0' }).click();
    await expect(page.getByText('Updated to 1.1.0')).toBeVisible({ timeout: 30_000 });
    await expect(board.getByRole('button', { name: /^Update to/ })).toHaveCount(0);

    // Pounds, in this browser (in the ⋮ menu up to 1360 px wide).
    if (page.viewportSize()!.width <= 1360) await page.getByRole('button', { name: 'Display options' }).click();
    await page.getByRole('group', { name: 'Weight unit' }).filter({ visible: true }).getByRole('button', { name: 'lb, pounds' }).click();
    await expect(page.locator('.hero .gravity-value')).toContainText('lb');

    // On the dashboard, both platforms have a card.
    await page.goto('/#/');
    const card = page.locator('article.pill-card').filter({ has: page.getByRole('link', { name: 'CO2', exact: true }) });
    await expect(card.getByText('CO2 cylinder')).toBeVisible();
    await expect(page.locator('article.pill-card').filter({ has: page.getByRole('link', { name: 'Keg', exact: true }) })).toBeVisible();

    // Removing the scale removes both.
    await card.getByRole('link', { name: 'CO2', exact: true }).click();
    await page.getByRole('button', { name: 'Remove scale' }).click();
    await page
      .getByRole('dialog', { name: /^Remove / })
      .getByRole('button', { name: 'Remove scale' })
      .click();
    await expect(page).toHaveURL(/#\/$/);
    await expect(page.locator('article.pill-card').filter({ has: page.getByRole('link', { name: 'CO2', exact: true }) })).toHaveCount(0);
  } finally {
    const scales = (await (await request.get('/api/scales')).json()) as { boards: ScaleBoard[] };
    if (scales.boards.some((b) => b.id === SCALE)) await request.delete(`/api/scales/${SCALE}`);
  }
});

test('a beer is kegged up on a scale with a live reading, then in another keg, and a new cylinder put on', async ({ page, request }) => {
  test.setTimeout(90_000);
  try {
    await expect
      .poll(async () => ((await (await request.post('/api/scales/discover')).json()) as { found: FoundScale[] }).found.map((f) => f.id), {
        timeout: 30_000,
      })
      .toContain(SCALE);
    const { found } = (await (await request.get('/api/scales')).json()) as { found: FoundScale[] };
    const { ip } = found.find((f) => f.id === SCALE)!;
    const setup = await request.post('/api/scales/setup', { data: { via: 'lan', address: ip, name: 'Keezer' } });
    expect(setup.ok()).toBe(true);
    const pills = async () => (await (await request.get('/api/pills')).json()) as Pill[];
    await expect.poll(async () => (await pills()).some((p) => p.id === KEG && p.live.latest !== null), { timeout: 30_000 }).toBe(true);

    // Seen how it ended, so the Add device dialog doesn't show it to the specs after this one.
    await request.delete(`/api/scales/setup/${((await setup.json()) as { id: string }).id}`);

    await page.goto(`/#/pill/${KEG}`);
    await page.getByRole('button', { name: 'Keg up', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Keg up' });
    const live = dialog.getByRole('group', { name: 'On the scale now' });
    await expect(live.locator('.gravity-value')).toContainText('% full');
    await expect(live.getByText(/on the scale − .* empty = .* of beer/)).toBeVisible();
    // Another type of keg makes something else of the same weight: this one can't be right.
    await dialog.getByLabel('Keg type').selectOption('type:torpedo-1-5gal');
    await expect(live.getByText('Is it the right type?', { exact: false })).toBeVisible();
    // A new one, with its empty weight typed in.
    await dialog.getByLabel('Keg type').selectOption('new');
    await dialog.getByLabel('What to call it').fill('E2E keg');
    await dialog.getByLabel('Holds (litres)').fill('20');
    await dialog.getByLabel('Empty, it weighs (kg)').fill('4.2');
    await expect(live.locator('.gravity-value')).toContainText('% full');
    await dialog.getByLabel('Name', { exact: true }).fill('Mass Lager');
    await dialog.getByLabel('ABV (%)').fill('4.8');
    await dialog.getByRole('button', { name: 'Keg up' }).click();

    // Its chart starts from then, and the platform is set up for that keg.
    await expect(page.getByRole('button', { name: 'Mass Lager', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Since it was kegged' })).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(async () => (await pills()).find((p) => p.id === KEG)?.scale?.emptyG).toBe(4200);

    // How its pours are counted is the scale's to keep, out of the way.
    await page.getByText('How pours are counted').click();
    await page.getByLabel('Biggest drink (ml)').fill('500');
    await page.locator('.scale-panel').getByRole('button', { name: 'Save', exact: true }).first().click();
    await expect.poll(async () => (await pills()).find((p) => p.id === KEG)?.scale?.drinkMaxMl).toBe(500);

    // The next one is in another keg: the first keeps its own. (Not in the same second: a scale won't have two.)
    await page.waitForTimeout(1000);
    await page.getByRole('button', { name: 'Keg up', exact: true }).click();
    await expect(dialog.getByText('Mass Lager is still on tap', { exact: false })).toBeVisible();
    await dialog.getByLabel('Keg type').selectOption('type:kegland-19');
    await dialog.getByLabel('Name', { exact: true }).fill('Stout');
    await dialog.getByRole('button', { name: 'Keg up' }).click();
    await expect(page.getByRole('list', { name: 'Earlier kegs' }).getByText('Mass Lager')).toBeVisible();
    const kegs = (await (await request.get(`/api/kegs?pill=${KEG}`)).json()) as Keg[];
    expect(kegs.map((k) => [k.name, k.container?.name, k.container?.emptyG])).toEqual([
      ['Stout', 'KegLand 19 L', 4800],
      ['Mass Lager', 'E2E keg', 4200],
    ]);

    await page.goto(`/#/pill/${CO2}`);
    await page.getByRole('button', { name: 'New cylinder' }).click();
    const cylinder = page.getByRole('dialog', { name: 'New cylinder' });
    await expect(cylinder.getByRole('group', { name: 'On the scale now' }).getByText(/of CO2$/)).toBeVisible();
    await cylinder.getByRole('button', { name: 'Put it on' }).click();
    await expect(page.getByRole('button', { name: 'Since it was put on' })).toHaveAttribute('aria-pressed', 'true');

    // The type is kept in Settings, where it can go again.
    await page.goto('/#/settings');
    await page.getByRole('button', { name: 'Delete E2E keg' }).click();
    await page
      .getByRole('dialog', { name: /E2E keg/ })
      .getByRole('button', { name: 'Delete' })
      .click();
    await expect(page.getByRole('button', { name: 'Delete E2E keg' })).toHaveCount(0);
  } finally {
    const scales = (await (await request.get('/api/scales')).json()) as { boards: ScaleBoard[] };
    if (scales.boards.some((b) => b.id === SCALE)) await request.delete(`/api/scales/${SCALE}`);
  }
});

/** The pretend scale another hub ("Shed") has, from the hub's mock mode: its setup code is BREWDAY234. */
const SHED = '024248000005';

test("another hub's RogueBrew Scale is taken over with its setup code", async ({ page, request }) => {
  test.setTimeout(60_000);
  try {
    await page.goto('/#/');
    await page.getByRole('button', { name: 'Add device' }).first().click();
    const dialog = page.getByRole('dialog', { name: 'Add a device' });
    await dialog.getByRole('tab', { name: /RogueBrew Scale/ }).click();
    const found = dialog
      .getByRole('region', { name: 'On your network' })
      .getByRole('listitem')
      .filter({ hasText: `rb-scale-${SHED.slice(-6)}` });
    await expect(found).toBeVisible({ timeout: 30_000 });
    await expect(found.getByText('has a hub: Shed')).toBeVisible();
    await found.getByRole('button', { name: 'Take it over' }).click();
    const form = found.locator('form');
    // A wrong one is caught before it's sent; the right one as typed, in any case.
    await form.getByLabel('Setup code (optional)').fill('brew-day-23');
    await expect(form.getByRole('button', { name: 'Take it over' })).toBeDisabled();
    await form.getByLabel('Setup code (optional)').fill('brew-day-234');
    await form.getByRole('button', { name: 'Take it over' }).click();
    await expect(dialog.getByRole('heading', { name: /is added/ })).toBeVisible({ timeout: 30_000 });
  } finally {
    const scales = (await (await request.get('/api/scales')).json()) as { boards: ScaleBoard[] };
    if (scales.boards.some((b) => b.id === SHED)) await request.delete(`/api/scales/${SHED}`);
  }
});

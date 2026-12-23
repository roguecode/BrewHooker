import { encodeRaptB1, type Keg } from '@rapthooker/shared';
import { expect, test } from './helpers';

// Each hub runs with pretend Wi-Fi (screens.wifi: mock) and a pretend iSpindel in setup mode: its open "iSpindel"
// hotspot shows up in the hub's scans, and once set up it posts readings to the hub like a real one.
test('the Add device dialog has a tab per kind, listing what is heard nearby', async ({ page }) => {
  await page.goto('/#/');
  await page.getByRole('button', { name: 'Add device' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Add a device' });
  // Other tests may have added the simulated devices already: then the tab is listening for more.
  await dialog.getByRole('tab', { name: /RAPT Thermometer/ }).click();
  await expect(
    dialog
      .getByRole('heading', { name: 'Found a RAPT Thermometer nearby' })
      .or(dialog.getByText('Listening for RAPT Thermometers…'))
      .first(),
  ).toBeVisible();
  await dialog.getByRole('tab', { name: /RAPT Pill/ }).click();
  await expect(dialog.getByText('Telemetry via Bluetooth', { exact: false })).toBeVisible();
  await expect(
    dialog.getByRole('heading', { name: 'Found a RAPT Pill nearby' }).or(dialog.getByText('Listening for RAPT Pills…')).first(),
  ).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
});

test('an iSpindel in setup mode is found, set up by the hub and added with its first reading', async ({ page }) => {
  test.setTimeout(90_000);
  await page.goto('/#/');
  await page.getByRole('button', { name: 'Add device' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Add a device' });
  await dialog.getByRole('tab', { name: /iSpindel/ }).click();

  // It says what it will do before doing it.
  await expect(dialog.getByText('What the hub does')).toBeVisible();
  await expect(dialog.getByRole('radio', { name: /iSpindel · chip 52480A/ })).toBeVisible({ timeout: 30_000 });
  await expect(dialog.getByRole('combobox', { name: 'Wi-Fi for the iSpindel' })).toHaveValue('Brewery');
  await dialog.getByRole('textbox', { name: 'Name (optional)' }).fill('Spindel e2e');
  await dialog.getByRole('button', { name: 'Set up iSpindel' }).click();

  await expect(dialog.getByText('Spindel e2e is added')).toBeVisible({ timeout: 30_000 });
  await dialog.getByRole('link', { name: 'Open Spindel e2e' }).click();
  await expect(page).toHaveURL(/#\/pill\/ispindel-52480a$/);
  await expect(page.getByRole('heading', { name: 'Spindel e2e', level: 1 })).toBeVisible();
  await expect(page.getByText('ISPINDEL:52480A')).toBeVisible();

  // Opened again, the tab is ready to set up another rather than showing this one again.
  await page.goto('/#/');
  await page.getByRole('button', { name: 'Add device' }).first().click();
  await dialog.getByRole('tab', { name: /iSpindel/ }).click();
  await expect(dialog.getByText('What the hub does')).toBeVisible();
  await expect(dialog.getByText('Spindel e2e is added')).toBeHidden();
});

// The hubs' pretend Bluetooth has a red Tilt (F0:0D:5E:ED:00:20) and a Laser Level (F0:0D:5E:ED:00:30) too.
test('a RAPT Laser Level and a Tilt heard nearby are added from their tabs, marked experimental', async ({ page, request }) => {
  test.setTimeout(60_000);
  await page.goto('/#/');
  await page.getByRole('button', { name: 'Add device' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Add a device' });
  await dialog.getByRole('tab', { name: /RAPT Laser Level/ }).click();
  await expect(dialog.locator('.chip', { hasText: 'Experimental' })).toBeVisible();
  await expect(dialog.getByRole('heading', { name: 'Found a RAPT Laser Level nearby' })).toBeVisible({ timeout: 30_000 });
  await dialog.getByRole('button', { name: 'Add Laser Level' }).click();
  await expect(page).toHaveURL(/#\/pill\/f00d5eed0030$/);
  await expect(page.locator('.hero').getByText('In the keg')).toBeVisible();
  await expect(page.locator('.hero').getByText('of 19 L')).toBeVisible();

  // Kegging a beer up: the chart starts from it, and the volume can be shown in pints.
  await page.getByRole('button', { name: 'Keg up' }).click();
  const kegUp = page.getByRole('dialog', { name: 'Keg up' });
  await kegUp.getByLabel('Name').fill('E2E pale');
  await kegUp.getByLabel('ABV (%)').fill('4.8');
  await kegUp.getByRole('button', { name: 'Keg up' }).click();
  await expect(page.getByRole('button', { name: 'E2E pale', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Since it was kegged' })).toHaveAttribute('aria-pressed', 'true');
  // Up to 1360 px wide (a phone, or the desktop project's 1280) the units are in the display menu rather than the top bar.
  if (page.viewportSize()!.width <= 1360) await page.getByRole('button', { name: 'Display options' }).click();
  await page.getByRole('combobox', { name: 'Volume unit' }).filter({ visible: true }).selectOption('pint-uk');
  await expect(page.locator('.hero').getByText('of 33 pints')).toBeVisible();
  await page.goto('/#/');
  const card = page.locator('article.pill-card').filter({ hasText: 'E2E pale' });
  await expect(card.getByText('On tap')).toBeVisible();
  await expect(card.getByText('4.8% ABV')).toBeVisible();

  // Set up for a different keg: the beer that was on is empty, and keeps the keg it was in.
  await card.getByRole('link', { name: 'RAPT Laser Level', exact: false }).first().click();
  await page.getByRole('button', { name: 'Laser Level settings' }).click();
  const vessel = page.locator('form').filter({ has: page.getByRole('heading', { name: 'The keg' }) });
  await vessel.getByLabel('Holds (litres)').fill('9.5');
  await vessel.getByRole('checkbox', { name: /different keg/ }).check();
  await vessel.getByRole('button', { name: 'Save keg' }).click();
  await expect(page.getByRole('list', { name: 'Earlier kegs' }).getByText('E2E pale')).toBeVisible();
  const [keg] = (await (await request.get('/api/kegs?pill=f00d5eed0030')).json()) as Keg[];
  expect(keg).toMatchObject({ name: 'E2E pale', vessel: { capacity: 19 } });

  await page.goto('/#/');
  await page.getByRole('button', { name: 'Add device' }).first().click();
  await dialog.getByRole('tab', { name: /Tilt/ }).click();
  await expect(dialog.getByRole('heading', { name: 'Found Tilt Red nearby' })).toBeVisible({ timeout: 30_000 });
  await dialog.getByRole('button', { name: 'Add Tilt' }).click();
  await expect(page).toHaveURL(/#\/pill\/f00d5eed0020$/);
  await expect(page.getByRole('heading', { name: 'Tilt Red', level: 1 })).toBeVisible();
});

test('a RAPT Fermentation Chamber heard over Bluetooth is unlocked from its brew.rapt.io page source and added', async ({
  page,
  request,
}) => {
  const tokRes = await request.post('/api/tokens', { data: { name: 'Chamber e2e relay', scope: 'relay' } });
  expect(tokRes.ok()).toBe(true);
  const { id: tokenId, token } = (await tokRes.json()) as { id: string; token: string };

  const thing = 'FermentationChamber-11111111-2222-4333-8444-555555555555';
  const b1Hex = encodeRaptB1('e0e2e696b610', 'ef1f5c43', '0c8000', thing);
  const relayRes = await request.post('/api/relay', {
    headers: { Authorization: `Bearer ${token}` },
    data: {
      relay: 'e2e-shed',
      adverts: [{ address: 'E0:E2:E6:96:B6:12', rssi: -68, manufacturerData: { '16722': b1Hex } }],
    },
  });
  expect(relayRes.ok()).toBe(true);

  try {
    await page.goto('/#/');
    await page.getByRole('button', { name: 'Add device' }).first().click();
    const dialog = page.getByRole('dialog', { name: 'Add a device' });
    await dialog.getByRole('tab', { name: /RAPT Fermentation Chamber/ }).click();

    const pageSource =
      '<script>self.__next_f.push([1,"{\\"detail\\":{\\"macAddress\\":\\"e0-e2-e6-96-b6-10_HASH02FC89B2\\",\\"name\\":\\"Cellar Chamber\\",\\"thingName\\":\\"' +
      thing +
      '\\",\\"deviceType\\":\\"FermentationChamber\\"}}"])</script>';
    await dialog.getByLabel('Page source (or thingName) from brew.rapt.io').fill(pageSource);
    await expect(dialog.getByText(/Matches E0:E2:E6:96:B6:10/)).toBeVisible();
    await dialog.getByRole('button', { name: 'Add Fermentation Chamber' }).click();

    await expect(page).toHaveURL(/#\/pill\/e0e2e696b612$/);
    await expect(page.getByRole('heading', { name: 'Cellar Chamber', level: 1 })).toBeVisible();
    await expect(page.locator('.hero').getByText('20.0')).toBeVisible();
  } finally {
    await request.delete('/api/pills/e0e2e696b612');
    await request.delete(`/api/tokens/${tokenId}`);
  }
});

test('a RAPT Pressure Controller is unlocked from its thingName, and shows its pressure in the unit picked', async ({ page, request }) => {
  const tokRes = await request.post('/api/tokens', { data: { name: 'Pressure e2e relay', scope: 'relay' } });
  expect(tokRes.ok()).toBe(true);
  const { id: tokenId, token } = (await tokRes.json()) as { id: string; token: string };

  // 28.1 °C and 32.3 psi, as in the recording in issue #61 (with a made-up thingName).
  const thing = 'SpundingValve-11111111-2222-4333-8444-555555555555';
  const relayRes = await request.post('/api/relay', {
    headers: { Authorization: `Bearer ${token}` },
    data: {
      relay: 'e2e-shed',
      adverts: [
        {
          address: '68:EE:8F:12:34:86',
          rssi: -76,
          manufacturerData: { '16722': encodeRaptB1('68ee8f123484', 'f3d5ffca', '119143', thing) },
        },
      ],
    },
  });
  expect(relayRes.ok()).toBe(true);

  try {
    await page.goto('/#/');
    await page.getByRole('button', { name: 'Add device' }).first().click();
    const dialog = page.getByRole('dialog', { name: 'Add a device' });
    await dialog.getByRole('tab', { name: /RAPT Pressure Controller/ }).click();
    await dialog.getByLabel('Page source (or thingName) from brew.rapt.io').fill(thing);
    await expect(dialog.getByText('Matches 68:EE:8F:12:34:84 (32.3 psi)')).toBeVisible();
    await dialog.getByRole('textbox', { name: 'Name', exact: true }).fill('Keg regulator');
    await dialog.getByRole('button', { name: 'Add Pressure Controller' }).click();

    await expect(page).toHaveURL(/#\/pill\/68ee8f123486$/);
    await expect(page.getByRole('heading', { name: 'Keg regulator', level: 1 })).toBeVisible();
    const hero = page.locator('.hero');
    await expect(hero.getByText('32.3')).toBeVisible();
    // Its temperature is its own, not the beer's: only in its Data, as the controller's.
    await expect(hero.getByText('28.1 °C')).toHaveCount(0);
    await page.getByRole('button', { name: 'Data', exact: true }).click();
    await expect(page.locator('.tile', { hasText: 'Controller temperature' }).getByText('28.1 °C')).toBeVisible();

    if (page.viewportSize()!.width <= 1360) await page.getByRole('button', { name: 'Display options' }).click();
    await page.getByRole('combobox', { name: 'Pressure unit' }).filter({ visible: true }).selectOption('kPa');
    await expect(hero.getByText('223')).toBeVisible();
    await expect(hero.getByText('kPa')).toBeVisible();
  } finally {
    await request.delete('/api/pills/68ee8f123486');
    await request.delete(`/api/tokens/${tokenId}`);
  }
});

import type { Locator, Page } from '@playwright/test';
import type { Pill } from '@rapthooker/shared';
import { ensurePill, expect, RAPT_ID, SIMULATED, test } from './helpers';

test('a simulated pill turns up nearby, gets added and shows its readings', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Your devices' })).toBeVisible();
  await expect(page.getByText('Simulated pills')).toBeVisible();

  const found = page.getByRole('region', { name: 'Devices nearby' }).locator('.nearby').filter({ hasText: RAPT_ID.ale });
  await expect(found).toBeVisible({ timeout: 30_000 });
  await found.getByRole('textbox').fill('Hazy IPA');
  await found.getByRole('button', { name: 'Add pill' }).click();

  // Adding a pill opens its page.
  await expect(page).toHaveURL(/#\/pill\//);
  await expect(page.getByRole('heading', { level: 1, name: 'Hazy IPA' })).toBeVisible();

  await page.getByRole('link', { name: 'All devices' }).click();
  const card = page.getByRole('article').filter({ has: page.getByRole('link', { name: 'Hazy IPA', exact: true }) });
  await expect(card).toBeVisible();
  await expect(card.locator('.gravity-value')).toHaveText(/^1\.0\d{3}SG$/);
  await expect(card.locator('.temp-value')).toHaveText(/^\d+\.\d °C$/);
  await expect(page.getByRole('region', { name: 'Devices nearby' }).locator('.nearby').filter({ hasText: RAPT_ID.ale })).toHaveCount(0);
});

/** A point near the top of a card, on its title rather than a button. */
async function grip(card: Locator) {
  const box = (await card.boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + 30 };
}

/** Drags one card onto another: with the mouse, or on a phone by resting a finger on it first. */
async function dragCard(page: Page, from: Locator, to: Locator, touch: boolean) {
  const start = await grip(from);
  const end = await grip(to);
  const steps = 12;
  const at = (i: number) => ({ x: start.x + ((end.x - start.x) * i) / steps, y: start.y + ((end.y - start.y) * i) / steps });
  if (!touch) {
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    for (let i = 1; i <= steps; i++) await page.mouse.move(at(i).x, at(i).y);
    await page.mouse.up();
    return;
  }
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [start] });
  await page.waitForTimeout(600);
  for (let i = 1; i <= steps; i++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [at(i)] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
}

test('the owner drags a card into a new place, and the order is saved', async ({ page, request, isMobile }) => {
  await ensurePill(request, SIMULATED.lager, 'Czech Pils');
  await ensurePill(request, SIMULATED.water, 'Water test');
  const pills = (await (await request.get('/api/pills')).json()) as Pill[];
  const original = [...pills].sort((a, b) => a.order - b.order).map((p) => p.id);

  try {
    await page.goto('/#/');
    const cards = page.locator('.grid.cards > article');
    const names = () => cards.locator('.card-link').allTextContents();
    await expect(cards.nth(2)).toBeVisible();
    const [first = '', second = ''] = await names();
    await cards.first().evaluate((el) => el.scrollIntoView({ block: 'start' }));

    const saved = page.waitForResponse((res) => res.url().endsWith('/api/pills/order') && res.request().method() === 'POST');
    await dragCard(page, cards.nth(1), cards.nth(0), isMobile);
    expect((await saved).ok()).toBe(true);
    expect((await names()).slice(0, 2)).toEqual([second, first]);
    await expect(page).toHaveURL(/#\/$/);

    await page.reload();
    await expect.poll(async () => (await names()).slice(0, 2)).toEqual([second, first]);
    // A click still opens the card.
    await cards.first().locator('.card-link').click();
    await expect(page.getByRole('heading', { level: 1, name: second })).toBeVisible();
  } finally {
    await request.post('/api/pills/order', { data: { ids: original } });
  }
});

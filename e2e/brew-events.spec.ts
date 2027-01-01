import type { AlertEvent, Brew } from '@rapthooker/shared';
import { ensurePill, expect, SIMULATED, test } from './helpers';

const HOUR = 3_600_000;

/** A time as an <input type="datetime-local"> takes it (the browser runs in this computer's time zone). */
const local = (ts: number) => new Date(ts - new Date(ts).getTimezoneOffset() * 60_000).toISOString().slice(0, 16);

test("a brew's event lasts a while, and is taken off the chart and put back", async ({ page, request }) => {
  // Not the ale: the dashboard's test finds it nearby and adds it.
  const pill = await ensurePill(request, SIMULATED.lager, 'Czech Pils');
  // A retry starts with no brew running on the pill.
  const running = ((await (await request.get(`/api/brews?pill=${pill.id}`)).json()) as Brew[]).filter((b) => b.endedAt === null);
  for (const b of running) await request.post(`/api/brews/${b.id}/end`, { data: {} });
  const now = Date.now();
  const started = await request.post('/api/brews', { data: { pillId: pill.id, name: 'Event test', startedAt: now - 48 * HOUR } });
  expect(started.ok()).toBe(true);
  const brew = (await started.json()) as Brew;

  try {
    await page.goto(`/#/brew/${brew.id}`);
    await page.getByRole('button', { name: 'Add event' }).click();
    const dialog = page.getByRole('dialog', { name: 'Add an event' });
    await dialog.getByLabel('When').fill(local(now - 36 * HOUR));
    await dialog.getByRole('textbox', { name: 'Details (optional)' }).fill('100 g Citra');
    await dialog.getByRole('button', { name: 'Add an end time' }).click();
    await dialog.getByLabel('Until').fill(local(now - 12 * HOUR));
    await dialog.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(dialog).toHaveCount(0);

    const timeline = page.locator('.brew-timeline li').filter({ hasText: '100 g Citra' });
    await expect(timeline).toContainText('Day 1');
    await expect(timeline).toContainText('→');
    await expect(timeline).toContainText('(1.0 days)');
    const saved = async () => ((await (await request.get(`/api/brews/${brew.id}`)).json()) as Brew).events[0]!;
    const event = await saved();
    expect(event.endAt! - event.at).toBe(24 * HOUR);
    expect(event.hidden).toBe(false);

    // A bar above the chart names it, and pointing there shows the name in full. In the middle of the brew's 48 hours.
    const plot = page.locator('.chart-wrap .u-over').first();
    const name = page.locator('.chart-tip-event');
    const pointAtBar = async () => {
      await page.mouse.move(0, 0);
      await plot.evaluate((el) => el.scrollIntoView({ block: 'center' }));
      const box = (await plot.boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y - 8);
    };
    await expect(async () => {
      await pointAtBar();
      await expect(name).toHaveText('Dry hop: 100 g Citra', { timeout: 1000 });
    }).toPass();
    const titleBars = page.getByRole('button', { name: 'Title bars' });
    await titleBars.click();
    await expect(titleBars).toHaveAttribute('aria-pressed', 'false');
    await pointAtBar();
    await expect(name).toHaveCount(0);
    await titleBars.click();

    await timeline.getByRole('button', { name: 'Edit dry hop' }).click();
    const edit = page.getByRole('dialog', { name: 'Edit event' });
    await edit.getByRole('radio', { name: '#fb7185' }).click();
    await edit.getByRole('button', { name: 'Save' }).click();
    await expect(edit).toHaveCount(0);
    expect(await saved()).toMatchObject({ endAt: event.endAt, color: '#fb7185' });

    await timeline.getByRole('button', { name: 'Hide dry hop from the chart' }).click();
    await expect(timeline).toContainText('Not on the chart');
    expect(await saved()).toMatchObject({ endAt: event.endAt, hidden: true, color: '#fb7185' });

    await timeline.getByRole('button', { name: 'Show dry hop on the chart' }).click();
    await expect(timeline).not.toContainText('Not on the chart');
    expect(await saved()).toMatchObject({ endAt: event.endAt, hidden: false });
  } finally {
    // The pill page's test starts a brew on this pill.
    await request.post(`/api/brews/${brew.id}/end`, { data: {} });
  }
});

test("an alert's note takes the alert off the chart and puts it back, and deleting the note takes it off", async ({ page, request }) => {
  const pill = await ensurePill(request, SIMULATED.lager, 'Czech Pils');
  const running = ((await (await request.get(`/api/brews?pill=${pill.id}`)).json()) as Brew[]).filter((b) => b.endedAt === null);
  for (const b of running) await request.post(`/api/brews/${b.id}/end`, { data: {} });
  const started = await request.post('/api/brews', { data: { pillId: pill.id, name: 'Alert note test', startedAt: Date.now() - HOUR } });
  expect(started.ok()).toBe(true);
  const brew = (await started.json()) as Brew;

  try {
    // The beer is warmer than this, so it goes off (with the next reading at the latest) and notes itself on the timeline.
    const data = { name: 'Warm enough', kind: 'temp_above', threshold: -20, channelIds: [], addToTimeline: true };
    expect((await request.post(`/api/brews/${brew.id}/alerts`, { data })).ok()).toBe(true);
    const alert = async () =>
      ((await (await request.get(`/api/alerts/events?pillId=${pill.id}`)).json()) as AlertEvent[]).find(
        (e) => e.ruleName === 'Warm enough',
      );

    await page.goto(`/#/brew/${brew.id}`);
    const note = page.locator('.brew-timeline li').filter({ hasText: 'Warm enough' });
    await expect(note).toContainText('From an alert');
    // The alert is on the chart, so its note says so.
    await expect(note).not.toContainText('Not on the chart');
    expect(await alert()).toMatchObject({ kind: 'fired', hidden: false });

    await note.getByRole('button', { name: 'Hide note from the chart' }).click();
    await expect(note).toContainText('Not on the chart');
    await expect.poll(async () => (await alert())?.hidden).toBe(true);

    await note.getByRole('button', { name: 'Show note on the chart' }).click();
    await expect(note).not.toContainText('Not on the chart');
    await expect.poll(async () => (await alert())?.hidden).toBe(false);

    await note.getByRole('button', { name: 'Edit note' }).click();
    const dialog = page.getByRole('dialog', { name: 'Edit event' });
    await dialog.getByRole('button', { name: 'Delete' }).click();
    await dialog.getByRole('button', { name: 'Really delete' }).click();
    await expect(note).toHaveCount(0);
    await expect.poll(async () => (await alert())?.hidden).toBe(true);
  } finally {
    // Ending it acknowledges the alert, and the pill page's test starts a brew on this pill.
    await request.post(`/api/brews/${brew.id}/end`, { data: {} });
  }
});

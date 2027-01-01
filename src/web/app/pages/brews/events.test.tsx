// @vitest-environment happy-dom
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { AlertEvent, BrewEvent } from '@rapthooker/shared';
import { fromLocalInput, toLocalInput } from '../../format';
import { makeBrew, renderWithHub, settle, toastTexts, type FakeRequest } from '../../test/render';
import { EventModal, EventsSection } from './events';

// Times with seconds, which the boxes don't show.
const hop: BrewEvent = {
  id: 'ev-1',
  brewId: 'brew-1',
  at: new Date('2026-01-03T09:15:20').getTime(),
  endAt: new Date('2026-01-05T18:40:10').getTime(),
  kind: 'dry_hop',
  text: '100 g Citra',
  hidden: false,
  remind: false,
};
const brew = makeBrew({
  startedAt: new Date('2026-01-02T10:30:45').getTime(),
  endedAt: new Date('2026-01-16T08:15:30').getTime(),
  events: [hop],
});
const PUT = 'PUT /api/brews/*/events/*';
const POST = 'POST /api/brews/*/events';
const echo = (req: FakeRequest) => ({ ...hop, ...(req.body as Partial<BrewEvent>) });

const field = (label: string) => screen.getByLabelText(label) as HTMLInputElement;
const type = (label: string, value: string) => fireEvent.change(field(label), { target: { value } });
const submit = (name: string) => fireEvent.submit(screen.getByRole('button', { name }).closest('form')!);

async function openModal(event: BrewEvent | null) {
  const onSaved = vi.fn();
  const view = await renderWithHub(<EventModal brew={brew} event={event} onClose={() => undefined} onSaved={onSaved} />, {
    routes: { [PUT]: echo, [POST]: echo },
    afterLoad: true,
  });
  return { view, onSaved };
}

describe('EventsSection', () => {
  it('says how long an event lasted, and hides it from the chart without touching its times', async () => {
    const onChanged = vi.fn();
    const view = await renderWithHub(<EventsSection brew={brew} onChanged={onChanged} />, { routes: { [PUT]: echo } });
    await settle();
    expect(screen.getByText(/ → .* \(2\.4 days\)$/)).toBeTruthy();
    expect(screen.queryByText(/Not on the chart/)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Hide dry hop from the chart' }));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(view.calls(PUT)[0]!.body).toEqual({ at: hop.at, kind: 'dry_hop', text: '100 g Citra', hidden: true });
  });

  it('marks an event hidden from the chart, and only the owner can show it again', async () => {
    const hidden = makeBrew({ ...brew, events: [{ ...hop, endAt: null, hidden: true }] });
    const view = await renderWithHub(<EventsSection brew={hidden} />, { routes: { [PUT]: echo } });
    await settle();
    expect(screen.getByText(/ · Not on the chart$/)).toBeTruthy();
    expect(screen.queryByText(/→/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show dry hop on the chart' }));
    await waitFor(() => expect(view.calls(PUT)).toHaveLength(1));
    expect(view.calls(PUT)[0]!.body).toMatchObject({ hidden: false });
    view.unmount();

    await renderWithHub(<EventsSection brew={hidden} />, { session: { role: 'viewer' } });
    await settle();
    expect(screen.getByText(/ · Not on the chart$/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /on the chart/ })).toBeNull();
  });

  it("shows and hides an alert's note as its alert, which stands for it on the chart", async () => {
    const ALERT = 'PUT /api/alerts/events/*';
    const note: BrewEvent = {
      id: 'ev-2',
      brewId: 'brew-1',
      at: hop.at + 2,
      endAt: null,
      kind: 'note',
      text: 'Dry hop: add the hops',
      hidden: true,
      remind: false,
      alertId: 'r1',
    };
    const alert: AlertEvent = {
      id: 7,
      ruleId: 'r1',
      ruleName: 'Dry hop',
      pillId: 'pill-1',
      at: hop.at,
      kind: 'fired',
      message: 'add the hops',
      value: null,
      ackedAt: null,
      brewId: 'brew-1',
      hidden: false,
    };
    const routes = { [ALERT]: (req: FakeRequest) => ({ ...alert, ...(req.body as object) }), [PUT]: echo };
    const view = await renderWithHub(<EventsSection brew={makeBrew({ ...brew, events: [note] })} alerts={[alert]} />, { routes });
    await settle();
    // The note is left off the chart, but its alert is on it.
    expect(screen.queryByText(/Not on the chart/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Hide note from the chart' }));
    await waitFor(() => expect(view.calls(ALERT)).toHaveLength(1));
    expect(view.calls(ALERT)[0]!.path).toBe('/api/alerts/events/7');
    expect(view.calls(ALERT)[0]!.body).toEqual({ hidden: true });
    expect(view.calls(PUT)).toEqual([]);
    view.unmount();

    // One put on the chart by itself before goes with its alert, so there's only ever the alert's mark.
    const shown = makeBrew({ ...brew, events: [{ ...note, hidden: false }] });
    const again = await renderWithHub(<EventsSection brew={shown} alerts={[{ ...alert, hidden: true }]} />, { routes });
    await settle();
    expect(screen.getByText(/ · Not on the chart$/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Show note on the chart' }));
    await waitFor(() => expect(again.calls(PUT)).toHaveLength(1));
    expect(again.calls(ALERT)[0]!.body).toEqual({ hidden: false });
    expect(again.calls(PUT)[0]!.body).toMatchObject({ hidden: true });
  });
});

describe('EventModal', () => {
  it("keeps an event's own times unless they change", async () => {
    const { view, onSaved } = await openModal(hop);
    expect(field('When').value).toBe('2026-01-03T09:15');
    expect(field('Until').value).toBe('2026-01-05T18:40');
    submit('Save');
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(view.calls(PUT)[0]!.body).toEqual({ at: hop.at, endAt: hop.endAt, kind: 'dry_hop', text: '100 g Citra' });
  });

  it('saves a colour picked for an event, and goes back to the usual one', async () => {
    const first = await openModal(hop);
    expect(screen.getByRole('radio', { name: 'Usual colour' }).getAttribute('aria-checked')).toBe('true');
    fireEvent.click(screen.getByRole('radio', { name: '#fb7185' }));
    submit('Save');
    await waitFor(() => expect(first.onSaved).toHaveBeenCalled());
    expect(first.view.calls(PUT)[0]!.body).toMatchObject({ color: '#fb7185' });
    first.view.unmount();

    // One that isn't among those offered (set through the API) is shown, and can be taken off.
    const { view, onSaved } = await openModal({ ...hop, color: '#123456' });
    expect(screen.getByRole('radio', { name: '#123456' }).getAttribute('aria-checked')).toBe('true');
    fireEvent.click(screen.getByRole('radio', { name: 'Usual colour' }));
    submit('Save');
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(view.calls(PUT)[0]!.body).toMatchObject({ color: null });
  });

  it('adds an end, and takes it away', async () => {
    const { view, onSaved } = await openModal(null);
    expect(screen.queryByLabelText('Until')).toBeNull();
    type('When', '2026-01-04T08:00');
    fireEvent.click(screen.getByRole('button', { name: 'Add an end time' }));
    type('Until', '2026-01-07T20:30');
    submit('Add');
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(view.calls(POST)[0]!.body).toEqual({
      at: new Date('2026-01-04T08:00').getTime(),
      endAt: new Date('2026-01-07T20:30').getTime(),
      kind: 'dry_hop',
      text: '',
    });
    view.unmount();

    const again = await openModal(hop);
    fireEvent.click(screen.getByRole('button', { name: 'Remove the end' }));
    expect(screen.queryByLabelText('Until')).toBeNull();
    submit('Save');
    await waitFor(() => expect(again.onSaved).toHaveBeenCalled());
    expect(again.view.calls(PUT)[0]!.body).toMatchObject({ at: hop.at, endAt: null });
  });

  it('plans an end a day on for an event that has just begun, and ends one logged later now', async () => {
    await renderWithHub(<EventModal brew={makeBrew()} event={null} onClose={() => undefined} />, { afterLoad: true });
    const when = field('When').value;
    fireEvent.click(screen.getByRole('button', { name: 'Add an end time' }));
    expect(field('Until').value).toBe(toLocalInput(fromLocalInput(when) + 24 * 3_600_000));

    type('When', toLocalInput(Date.now() - 48 * 3_600_000));
    fireEvent.click(screen.getByRole('button', { name: 'Remove the end' }));
    const before = Date.now();
    fireEvent.click(screen.getByRole('button', { name: 'Add an end time' }));
    expect([toLocalInput(before), toLocalInput(Date.now())]).toContain(field('Until').value);
  });

  it("won't save an end before the start", async () => {
    const { view, onSaved } = await openModal(hop);
    type('Until', '2026-01-03T09:15');
    submit('Save');
    await settle();
    expect(toastTexts()).toContain("Couldn't save: The end has to be after the start.");
    expect(screen.getByText('The end has to be after the start')).toBeTruthy();
    expect(view.calls(PUT)).toHaveLength(0);
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("plans an event in a running brew and reminds of it; a finished brew's have no reminder", async () => {
    const running = makeBrew({ startedAt: Date.now() - 48 * 3_600_000, endedAt: null, events: [] });
    const onSaved = vi.fn();
    const view = await renderWithHub(<EventModal brew={running} event={null} onClose={() => undefined} onSaved={onSaved} />, {
      routes: { [POST]: echo },
      afterLoad: true,
    });
    expect(field('When').max).toBe('');
    const at = toLocalInput(Date.now() + 26 * 3_600_000);
    type('When', at);
    expect(screen.getByText('Planned: it goes on the chart when its time comes.')).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox', { name: /Remind me at its start and end/ }));
    submit('Add');
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(view.calls(POST)[0]!.body).toMatchObject({ at: fromLocalInput(at), kind: 'dry_hop', remind: true });
    view.unmount();

    await openModal(hop);
    expect(screen.queryByRole('checkbox', { name: /Remind me/ })).toBeNull();
  });
});

describe('a planned event on the timeline', () => {
  it('is marked as planned, with its reminder', async () => {
    const at = Date.now() + 26 * 3_600_000;
    const planned = makeBrew({
      startedAt: Date.now() - 48 * 3_600_000,
      endedAt: null,
      events: [{ ...hop, at, endAt: null, remind: true }],
    });
    await renderWithHub(<EventsSection brew={planned} />);
    await settle();
    // The bell sits between "·" and "Reminder".
    expect(document.querySelector('.brew-timeline li.planned .ev-when')?.textContent).toMatch(/^Day 4 · .* · Planned · +Reminder$/);
  });
});

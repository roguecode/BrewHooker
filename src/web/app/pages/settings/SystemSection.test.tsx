// @vitest-environment happy-dom
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderWithHub, toastTexts, type Routes } from '../../test/render';
import { SystemSection } from './SystemSection';

const down = () => {
  throw new TypeError('Failed to fetch');
};

/** The section on a hub whose /api/status answers with `status()`. */
async function open(status: () => unknown, routes: Routes = {}) {
  return renderWithHub(<SystemSection />, {
    routes: {
      'GET /api/system/addresses': [],
      'GET /api/system/logs': [],
      'GET /api/system/hardware': { platform: 'raspberry-pi', canPowerOff: true },
      'GET /api/status': () => status(),
      'POST /api/system/power-off': { poweringOff: true },
      'POST /api/system/reboot': { rebooting: true },
      ...routes,
    },
  });
}

async function press(button: string, title: string, confirm: string) {
  fireEvent.click(await screen.findByRole('button', { name: button }));
  const dialog = screen.getByRole('dialog', { name: title });
  // From here the page waits for the hub, on the clock.
  vi.useFakeTimers({ shouldAdvanceTime: true });
  fireEvent.click(within(dialog).getByRole('button', { name: confirm }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
}
const powerOff = () => press('Power off', 'Power off the hub?', 'Power off');
const reboot = () => press('Restart the Pi', 'Restart the Pi?', 'Restart');

const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

describe('Settings: power off and restart the Pi', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("isn't offered where the hub can't do it", async () => {
    const view = await open(() => ({ startedAt: 1 }), { 'GET /api/system/hardware': { platform: 'docker', canPowerOff: false } });
    await waitFor(() => expect(view.calls('GET /api/system/hardware')).toHaveLength(1));
    expect(screen.getByRole('button', { name: 'Restart' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Power off' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Restart the/ })).toBeNull();
  });

  it("says when it's safe to unplug, and notices when the hub is back, however long that takes", async () => {
    let status: () => unknown = () => ({ startedAt: 1 });
    const view = await open(() => status());
    await powerOff();
    expect(view.calls('POST /api/system/power-off')).toHaveLength(1);
    expect(screen.getByText(/Wait half a minute before you unplug it/)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Restart' }) as HTMLButtonElement).disabled).toBe(true);

    status = down;
    await pass(30 * 60_000);
    expect(screen.getByText(/Wait half a minute/)).toBeTruthy();
    status = () => ({ startedAt: 2 });
    await pass(4000);
    expect(toastTexts()).toContain('BrewHooker is back');
    expect(screen.queryByText(/Wait half a minute/)).toBeNull();
  });

  it("says so when it's still running a minute later", async () => {
    await open(() => ({ startedAt: 1 }));
    await powerOff();
    await pass(65_000);
    expect(toastTexts()).toContain("Couldn't power off: The hub is still running.");
    expect((screen.getByRole('button', { name: 'Power off' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('restarts the Pi, and notices when it is back', async () => {
    let status: () => unknown = () => ({ startedAt: 1 });
    const view = await open(() => status());
    await reboot();
    expect(view.calls('POST /api/system/reboot')).toHaveLength(1);
    expect(view.calls('POST /api/system/restart')).toHaveLength(0);
    expect(screen.getByText(/This takes a minute or two/)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Power off' }) as HTMLButtonElement).disabled).toBe(true);

    status = down;
    await pass(3 * 60_000);
    expect(screen.getByText(/This takes a minute or two/)).toBeTruthy();
    status = () => ({ startedAt: 2 });
    await pass(4000);
    expect(toastTexts()).toContain('BrewHooker is back');
    expect(screen.queryByText(/This takes a minute or two/)).toBeNull();
  });

  it("says so when the Pi didn't restart, or hasn't come back after five minutes", async () => {
    let status: () => unknown = () => ({ startedAt: 1 });
    await open(() => status());
    await reboot();
    await pass(65_000);
    expect(toastTexts()).toContain("Couldn't restart: The hub is still running.");

    await reboot();
    status = down;
    await pass(5 * 60_000 + 5000);
    expect(toastTexts()).toContain("The hub hasn't come back yet: Give it a minute, then reload the page.");
    expect((screen.getByRole('button', { name: 'Restart the Pi' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("calls it a computer when it isn't a Pi", async () => {
    await open(() => ({ startedAt: 1 }), { 'GET /api/system/hardware': { platform: 'linux', canPowerOff: true } });
    expect(await screen.findByRole('button', { name: 'Restart the computer' })).toBeTruthy();
  });

  it("says why the hub wouldn't", async () => {
    await open(() => ({ startedAt: 1 }), {
      'POST /api/system/power-off': () => new Response('{"error":"An update is being installed"}', { status: 409 }),
    });
    await powerOff();
    expect(toastTexts()).toContain("Couldn't power off: An update is being installed");
    expect(screen.queryByText(/Wait half a minute/)).toBeNull();
  });
});

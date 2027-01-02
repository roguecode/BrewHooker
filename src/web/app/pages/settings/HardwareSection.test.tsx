// @vitest-environment happy-dom
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { HARDWARE_FEATURES, type HardwareInfo } from '@rapthooker/shared';
import { renderWithHub, toastTexts } from '../../test/render';
import { HardwareSection } from './HardwareSection';
import { DangerZoneSection } from './DangerZoneSection';

const info = (patch: Partial<HardwareInfo> = {}): HardwareInfo => ({
  platform: 'raspberry-pi',
  model: 'Raspberry Pi 4 Model B Rev 1.4',
  os: 'Debian GNU/Linux 12 (bookworm)',
  cpu: '4 × Cortex-A72',
  memoryBytes: 4 * 1024 ** 3,
  networkName: 'rapthooker',
  networkNameEditable: false,
  networkNamePending: null,
  timeZone: 'Europe/Berlin',
  timeZoneEditable: false,
  factoryResettable: false,
  canPowerOff: false,
  hotspot: null,
  features: HARDWARE_FEATURES.map((id) => ({ id, available: id !== 'ownScreen', note: id === 'ownScreen' ? 'hardware' : null })),
  ...patch,
});

describe('Settings: Hardware', () => {
  it("shows what the hub runs on and what it can't do there", async () => {
    await renderWithHub(<HardwareSection />, { routes: { 'GET /api/system/hardware': info() } });
    expect(await screen.findByText('Raspberry Pi: Raspberry Pi 4 Model B Rev 1.4')).toBeTruthy();
    expect(screen.getByText('rapthooker.local')).toBeTruthy();
    expect(screen.getByText('Europe/Berlin')).toBeTruthy();
    expect(screen.getByText('Not on this hardware')).toBeTruthy();
    // A computer's name and time zone are its own: there's nothing to edit.
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
  });

  it('lets the owner rename an ESP32 hub for its next start', async () => {
    const esp = info({ platform: 'esp32', model: 'Guition JC4880P443C', networkName: 'rapthooker', networkNameEditable: true });
    const view = await renderWithHub(<HardwareSection />, {
      routes: {
        'GET /api/system/hardware': esp,
        'PUT /api/system/hardware/name': { ...esp, networkNamePending: 'cellar' },
      },
    });
    const input = (await screen.findByRole('textbox')) as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'Cellar' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(toastTexts().some((t) => t.startsWith('Name saved'))).toBe(true));
    expect(view.calls('PUT /api/system/hardware/name')[0]!.body).toEqual({ name: 'cellar' });
    expect(screen.getByText('cellar.local from the next restart (now rapthooker.local).')).toBeTruthy();
  });

  it("lets the owner set an ESP32 hub's time zone", async () => {
    const esp = info({ platform: 'esp32', model: 'Guition JC4880P443C', timeZone: 'UTC', timeZoneEditable: true });
    const view = await renderWithHub(<HardwareSection />, {
      routes: {
        'GET /api/system/hardware': esp,
        'PUT /api/system/hardware/time-zone': { ...esp, timeZone: 'Pacific/Auckland' },
      },
    });
    const select = (await screen.findByRole('combobox')) as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'Pacific/Auckland' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(toastTexts().some((t) => t.startsWith('Time zone saved'))).toBe(true));
    expect(view.calls('PUT /api/system/hardware/time-zone')[0]!.body).toEqual({ timeZone: 'Pacific/Auckland' });
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("warns while an ESP32 board's hotspot has the password anyone can look up, and changes it", async () => {
    const esp = info({ platform: 'esp32', model: 'Waveshare ESP32-P4-NANO', hotspot: { ssid: 'BrewHooker-1A2B', defaultPassword: true } });
    const view = await renderWithHub(<HardwareSection />, {
      routes: {
        'GET /api/system/hardware': esp,
        'PUT /api/system/hardware/hotspot-password': { ...esp, hotspot: { ssid: 'BrewHooker-1A2B', defaultPassword: false } },
      },
    });
    expect(await screen.findByText(/still has the password anyone can look up \(brewhooker\)/)).toBeTruthy();
    const save = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement;
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'cellar' } });
    expect(save.disabled).toBe(true);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'cellar-door' } });
    fireEvent.click(save);
    await waitFor(() => expect(toastTexts().some((t) => t.startsWith('Password saved'))).toBe(true));
    expect(view.calls('PUT /api/system/hardware/hotspot-password')[0]!.body).toEqual({ password: 'cellar-door' });
    expect(screen.queryByText(/anyone can look up/)).toBeNull();
  });
});

describe('Settings: Danger zone', () => {
  it("isn't there on a computer", async () => {
    const view = await renderWithHub(<DangerZoneSection />, { routes: { 'GET /api/system/hardware': info() } });
    await waitFor(() => expect(view.calls('GET /api/system/hardware')).toHaveLength(1));
    expect(view.container.querySelector('.danger-zone')).toBeNull();
  });

  it('resets an ESP32 hub only once the owner types the word', async () => {
    const esp = info({ platform: 'esp32', factoryResettable: true });
    const view = await renderWithHub(<DangerZoneSection />, {
      routes: { 'GET /api/system/hardware': esp, 'POST /api/system/factory-reset': { resetting: true } },
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Reset…' }));
    const go = screen.getByRole('button', { name: 'Delete everything and reset' }) as HTMLButtonElement;
    expect(go.disabled).toBe(true);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Wipe' } });
    expect(go.disabled).toBe(false);
    fireEvent.click(go);
    expect(await screen.findByText(/emptying its microSD card/)).toBeTruthy();
    expect(view.calls('POST /api/system/factory-reset')[0]!.body).toEqual({ confirm: 'wipe' });
  });
});

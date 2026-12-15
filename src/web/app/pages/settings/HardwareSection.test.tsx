// @vitest-environment happy-dom
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { HARDWARE_FEATURES, type HardwareInfo } from '@rapthooker/shared';
import { renderWithHub, toastTexts } from '../../test/render';
import { HardwareSection } from './HardwareSection';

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
});

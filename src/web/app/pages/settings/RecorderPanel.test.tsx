// @vitest-environment happy-dom
import { createElement } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  encodeRaptB1,
  RAPT_THING_BOOKMARKLET,
  RAPT_THING_CONSOLE_SNIPPET,
  type BluetoothRecording,
  type RecordedDevice,
} from '@rapthooker/shared';

const live = vi.hoisted(() => ({ isOwner: true, toast: vi.fn() }));
vi.mock('../../live', () => ({ useLive: () => live }));

import { RecorderPanel } from './RecorderPanel';

const START = Date.now() - 60_000;
const json = (data: unknown) => new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } });
const device = (patch: Partial<RecordedDevice> & { address: string }): RecordedDevice => ({
  addressType: null,
  name: null,
  known: null,
  deviceType: null,
  firmware: null,
  manufacturer: {},
  serviceData: {},
  uuids: [],
  rssi: -60,
  bestRssi: -60,
  heard: 3,
  changes: 2,
  firstAt: START,
  lastAt: START + 10_000,
  sources: ['hci0'],
  ...patch,
});
const IDLE: BluetoothRecording = {
  state: 'idle',
  startedAt: null,
  endsAt: null,
  stoppedAt: null,
  radioError: null,
  full: false,
  notes: [],
  devices: [],
  deviceCount: 0,
};
const DEVICES = [
  device({ address: 'F0:0D:5E:ED:00:40', name: 'Brew Gadget', manufacturer: { '0xffff': '0107d001' }, rssi: -45, bestRssi: -45 }),
  device({ address: 'F0:0D:5E:ED:00:50', manufacturer: { '0x4152': '5054b2010203' }, rssi: -50, bestRssi: -50 }),
  device({ address: 'F0:0D:5E:ED:00:07', manufacturer: { '0x4152': '5054b7010203' }, rssi: -65, bestRssi: -65 }),
  device({ address: 'F0:0D:5E:ED:00:03', known: 'pill', manufacturer: { '0x4152': '505402' }, rssi: -70, bestRssi: -70 }),
];

describe('RecorderPanel', () => {
  let rec: BluetoothRecording;
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    if (url === '/api/bluetooth/recording' && method === 'GET') return json(rec);
    if (url === '/api/bluetooth/recording' && method === 'POST') {
      rec = { ...IDLE, state: 'recording', startedAt: START, endsAt: START + 3_600_000, devices: DEVICES, deviceCount: 4 };
      return json(rec);
    }
    if (url === '/api/bluetooth/recording/notes' && method === 'POST') {
      const { text } = JSON.parse(String(init?.body)) as { text: string };
      rec = { ...rec, notes: [...rec.notes, { at: START + 65_000, text }] };
      return json(rec);
    }
    if (url === '/api/bluetooth/recording/stop' && method === 'POST') {
      rec = { ...rec, state: 'stopped', stoppedAt: START + 90_000 };
      return json(rec);
    }
    if (url === '/api/bluetooth/recording' && method === 'DELETE') {
      rec = IDLE;
      return json(rec);
    }
    return new Response('{"error":"nope"}', { status: 404 });
  });

  beforeEach(() => {
    rec = IDLE;
    fetchMock.mockClear();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('records, takes notes, and downloads only the devices ticked', async () => {
    render(createElement(RecorderPanel));
    fireEvent.click(await screen.findByRole('button', { name: /Start recording/ }));

    const gadget = await screen.findByRole('checkbox', { name: /Brew Gadget/ });
    const unknownRapt = screen.getByRole('checkbox', { name: /F0:0D:5E:ED:00:50/ });
    const b7Summary = screen.getByRole('checkbox', { name: /F0:0D:5E:ED:00:07/ });
    const pill = screen.getByRole('checkbox', { name: /F0:0D:5E:ED:00:03/ });
    // RAPT devices the hub can't read yet are ticked; one it reads already isn't.
    expect([gadget, unknownRapt, b7Summary, pill].map((c) => (c as HTMLInputElement).checked)).toEqual([false, true, true, false]);
    expect(screen.getByText('Already supported: RAPT Pill')).toBeTruthy();
    // "PT" then 0xB2: encrypted, so it needs its thingName; 0xB7 is plaintext.
    expect(screen.getAllByText('Encrypted')).toHaveLength(1);
    expect(within(unknownRapt.closest('label')!).getByText('Encrypted')).toBeTruthy();
    expect(within(b7Summary.closest('label')!).queryByText('Encrypted')).toBeNull();
    expect(screen.getByText('0xffff: 0107d001')).toBeTruthy();
    expect(screen.getByText('RAPT 0x4152: 5054b2010203')).toBeTruthy();
    expect(screen.getByText(/4 devices heard/)).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Note'), { target: { value: ' Set to 18 °C ' } });
    fireEvent.click(screen.getByRole('button', { name: /Add note/ }));
    await screen.findByText('Set to 18 °C');
    expect(screen.getByText('1:05')).toBeTruthy();
    expect(JSON.parse(String(fetchMock.mock.calls.find(([url]) => url.endsWith('/notes'))![1]!.body))).toEqual({ text: 'Set to 18 °C' });
    expect((screen.getByLabelText('Note') as HTMLInputElement).value).toBe('');

    fireEvent.click(screen.getByRole('button', { name: /Stop/ }));
    await screen.findByText('Recorded 1:30');
    expect(screen.queryByLabelText('Note')).toBeNull();
    fireEvent.click(screen.getByRole('checkbox', { name: /F0:0D:5E:ED:00:07/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Brew Gadget/ }));
    const download = () => screen.getByRole('link', { name: /Download/ });
    expect(download().textContent).toContain('Download 2 devices');
    expect(download().getAttribute('href')).toBe(
      `/api/bluetooth/recording/file?devices=${encodeURIComponent('F0:0D:5E:ED:00:40,F0:0D:5E:ED:00:50')}`,
    );
    fireEvent.click(screen.getByRole('checkbox', { name: /F0:0D:5E:ED:00:50/ }));
    expect(download().textContent).toContain('Download 1 device');
    expect(download().getAttribute('href')).toBe(`/api/bluetooth/recording/file?devices=${encodeURIComponent('F0:0D:5E:ED:00:40')}`);
    expect(screen.getByRole('link', { name: /Open a GitHub issue/ }).getAttribute('href')).toBe(
      'https://github.com/roguecode/BrewHooker/issues/new?template=new-device.yml',
    );

    fireEvent.click(screen.getByRole('button', { name: /Discard/ }));
    await screen.findByRole('button', { name: /Start recording/ });
  });

  it("says when only relays are recorded, and won't download until a device is ticked", async () => {
    rec = {
      ...IDLE,
      state: 'stopped',
      startedAt: START,
      endsAt: START + 3_600_000,
      stoppedAt: START + 30_000,
      radioError: "The hub's Bluetooth is switched off in Settings",
      full: true,
      devices: [DEVICES[3]!],
      deviceCount: 1,
    };
    render(createElement(RecorderPanel));
    await screen.findByText("Only what relays pass on is being recorded: The hub's Bluetooth is switched off in Settings");
    expect(screen.getByText(/The recording is full/)).toBeTruthy();
    const head = screen.getByText('Recorded 0:30').parentElement!;
    expect(within(head).getByRole('button', { name: /Record again/ })).toBeTruthy();
    await waitFor(() =>
      expect((screen.getByRole('button', { name: /Tick a device to download/ }) as HTMLButtonElement).disabled).toBe(true),
    );
  });

  it('extracts thingName from pasted page source, verifies it against B1 adverts, and offers bookmarklet & console', async () => {
    const thing = 'TempController-11111111-2222-4333-8444-555555555555';
    const b1Hex = encodeRaptB1('e0e2e696b610', 'ef1f5c43', '0c8000', thing);

    rec = {
      ...IDLE,
      state: 'stopped',
      startedAt: START,
      endsAt: START + 3_600_000,
      stoppedAt: START + 30_000,
      devices: [device({ address: 'E0:E2:E6:96:B6:12', manufacturer: { '0x4152': b1Hex } })],
      deviceCount: 1,
    };

    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    render(createElement(RecorderPanel));

    const help = (await screen.findByText('A RAPT device? Find its thingName')).closest('details') as HTMLDetailsElement;
    // Hearing an encrypted RAPT device opens the helper automatically.
    await waitFor(() => expect(help.open).toBe(true));
    expect(within(help).getByRole('link', { name: 'brew.rapt.io' }).getAttribute('href')).toBe('https://brew.rapt.io');
    expect(within(help).getByRole('link', { name: 'Discord' }).getAttribute('href')).toBe('https://discord.gg/qyaY6QXjdh');

    const pasteBox = within(help).getByLabelText('Page source');
    fireEvent.change(pasteBox, { target: { value: '<html>nothing here</html>' } });
    expect(within(help).getByText(/No thingName found in that text/)).toBeTruthy();

    const pageSource =
      '<script>self.__next_f.push([1,"{\\"detail\\":{\\"macAddress\\":\\"e0-e2-e6-96-b6-10_HASH02FC89B2\\",\\"name\\":\\"AW-TempController\\",\\"thingName\\":\\"' +
      thing +
      '\\"}}"])</script>';
    fireEvent.change(pasteBox, { target: { value: pageSource } });
    expect(within(help).getByText('AW-TempController · E0:E2:E6:96:B6:10')).toBeTruthy();
    expect(within(help).getByText('Matches E0:E2:E6:96:B6:12 (20.0 °C)')).toBeTruthy();
    expect(within(help).getByText(thing)).toBeTruthy();

    const resultCard = within(help).getByText(thing).closest('.bt-thing-match') as HTMLElement;
    fireEvent.click(within(resultCard).getByRole('button', { name: /Copy/ }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(thing));
    expect(live.toast).toHaveBeenCalledWith({ tone: 'success', title: 'Copied' });

    fireEvent.click(within(help).getByRole('button', { name: 'Clear' }));
    expect(within(help).queryByText(thing)).toBeNull();

    const bookmarklet = within(help).getByText('Get RAPT thingName').closest('a')!;
    expect(bookmarklet.getAttribute('href')).toBe(RAPT_THING_BOOKMARKLET);
    fireEvent.click(bookmarklet);
    expect(live.toast).toHaveBeenCalledWith({
      tone: 'info',
      title: 'Drag this button to your bookmarks bar, then click it on brew.rapt.io',
    });

    const more = within(help).getByText('Other ways: bookmarklet or browser console').closest('details')!;
    expect(within(more).getByText(RAPT_THING_CONSOLE_SNIPPET)).toBeTruthy();
    fireEvent.click(within(more).getByRole('button', { name: /Copy/ }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(RAPT_THING_CONSOLE_SNIPPET));
  });
});

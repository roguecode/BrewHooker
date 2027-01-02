import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import { DEFAULT_HOTSPOT_PASSWORD, type BleStatus, type HardwareInfo } from '@rapthooker/shared';
import { detectPlatform, type Platform } from '../system/platform.js';
import type * as platformModule from '../system/platform.js';
import { hardwareInfo, hotspotWarning, type HardwareState } from '../system/hardware.js';
import { systemRoutes } from '../routes/system.js';
import type { RouteContext } from '../routes/context.js';

// A computer's platform, with an ESP32 board's hotspot when a test gives it one.
const esp = vi.hoisted(() => ({ hotspot: null as Platform['hotspot'] }));
vi.mock('../system/platform.js', async (importOriginal) => {
  const real = await importOriginal<typeof platformModule>();
  return {
    ...real,
    detectPlatform: (...args: Parameters<typeof real.detectPlatform>) => ({ ...real.detectPlatform(...args), hotspot: esp.hotspot }),
  };
});

const ble = (state: BleStatus['state']): BleStatus => ({
  state,
  adapter: null,
  adapters: [],
  mode: null,
  error: null,
  lastAdvertAt: null,
  since: 0,
  relays: [],
});

const state = (patch: Partial<HardwareState> = {}): HardwareState => ({
  ble: ble('scanning'),
  wifi: { canSetUp: true, reason: null },
  usb: true,
  selfUpdate: true,
  powerOff: true,
  ...patch,
});

const probe = (files: Record<string, string>, platform: NodeJS.Platform = 'linux') => ({
  exists: (path: string) => path in files,
  read: (path: string) => files[path] ?? '',
  platform,
});

const note = (info: HardwareInfo, id: string) => info.features.find((f) => f.id === id)?.note;

describe('hardware', () => {
  it('tells a Raspberry Pi from Docker and other machines', () => {
    const pi = detectPlatform(probe({ '/proc/device-tree/model': 'Raspberry Pi 4 Model B Rev 1.4\0' }));
    expect(pi).toMatchObject({ platform: 'raspberry-pi', model: 'Raspberry Pi 4 Model B Rev 1.4', setNetworkName: null });
    expect(detectPlatform(probe({ '/.dockerenv': '' })).platform).toBe('docker');
    expect(detectPlatform(probe({})).platform).toBe('linux');
    expect(detectPlatform(probe({}, 'win32')).platform).toBe('windows');
  });

  it('says what a machine lacks before what its services say', () => {
    const docker = detectPlatform(probe({ '/.dockerenv': '' }));
    const info = hardwareInfo(docker, state());
    expect(note(info, 'usbBackups')).toBe('hardware');
    expect(note(info, 'selfUpdate')).toBe('hardware');
    expect(note(info, 'ownScreen')).toBe('hardware');
    expect(info.features.find((f) => f.id === 'webhooks')).toEqual({ id: 'webhooks', available: true, note: null });
  });

  it("follows the services: Bluetooth switched off, no way to join screens' hotspots", () => {
    const pi = detectPlatform(probe({ '/proc/device-tree/model': 'Raspberry Pi 5 Model B Rev 1.0' }));
    const info = hardwareInfo(
      pi,
      state({ ble: ble('off'), wifi: { canSetUp: false, reason: 'no-networkmanager' }, usb: false, selfUpdate: false }),
    );
    expect(note(info, 'bluetooth')).toBe('off');
    expect(note(info, 'screenSetup')).toBe('setup');
    expect(note(info, 'ispindelSetup')).toBe('setup');
    expect(note(info, 'selfUpdate')).toBe('setup');
    // USB alone is enough to set screens up.
    expect(note(hardwareInfo(pi, state({ wifi: { canSetUp: false, reason: 'off' } })), 'screenSetup')).toBeNull();
  });

  it("warns while an ESP32 board's hotspot has the password anyone can look up", () => {
    const pi = detectPlatform(probe({}));
    expect(hotspotWarning(pi)).toBeNull();
    const hotspot = { ssid: 'BrewHooker-1A2B', defaultPassword: true, setPassword: () => undefined };
    expect(hotspotWarning({ ...pi, hotspot })).toMatchObject({ id: 'hotspot-password', level: 'warn' });
    expect(hotspotWarning({ ...pi, hotspot })!.message).toContain('BrewHooker-1A2B');
    expect(hotspotWarning({ ...pi, hotspot: { ...hotspot, defaultPassword: false } })).toBeNull();
  });

  describe('routes', () => {
    let app: ReturnType<typeof Fastify> | null = null;
    afterEach(async () => {
      await app?.close();
      app = null;
      esp.hotspot = null;
    });

    async function routes() {
      app = Fastify();
      const isOwner = (req: FastifyRequest) => req.headers['x-owner'] === '1';
      systemRoutes({
        app,
        isOwner,
        owner: {
          preHandler: async (req: FastifyRequest, reply: FastifyReply) => {
            if (!isOwner(req)) return reply.code(403).send({ error: 'owner only' });
          },
        },
        s: {
          scanner: { status: ble('scanning') },
          screens: { wifiStatus: async () => ({ canSetUp: false, reason: 'unsupported-os' }), usbAvailable: async () => false },
          updates: { info: () => ({ canSelfUpdate: false }) },
          system: { canPowerOff: false },
        },
      } as unknown as RouteContext);
      await app.ready();
      return app;
    }

    it("shows everyone the hardware, and won't rename a computer or change its time zone", async () => {
      const a = await routes();
      const info = (await a.inject({ url: '/api/system/hardware' })).json() as HardwareInfo;
      expect(info.features).toHaveLength(14);
      expect(info.networkNameEditable).toBe(false);
      expect(info.timeZone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
      expect(info.timeZoneEditable).toBe(false);
      const put = { method: 'PUT' as const, url: '/api/system/hardware/name', payload: { name: 'cellar' } };
      expect((await a.inject(put)).statusCode).toBe(403);
      expect((await a.inject({ ...put, headers: { 'x-owner': '1' } })).statusCode).toBe(409);
      const zone = { method: 'PUT' as const, url: '/api/system/hardware/time-zone', payload: { timeZone: 'Europe/Berlin' } };
      expect((await a.inject(zone)).statusCode).toBe(403);
      expect((await a.inject({ ...zone, headers: { 'x-owner': '1' } })).statusCode).toBe(409);
      // No hotspot of its own.
      expect(((await a.inject({ url: '/api/system/hardware', headers: { 'x-owner': '1' } })).json() as HardwareInfo).hotspot).toBeNull();
      const pass = { method: 'PUT' as const, url: '/api/system/hardware/hotspot-password', payload: { password: 'cellar-door' } };
      expect((await a.inject(pass)).statusCode).toBe(403);
      expect((await a.inject({ ...pass, headers: { 'x-owner': '1' } })).statusCode).toBe(409);
    });

    it("shows only the owner an ESP32 board's hotspot, and sets its password", async () => {
      const setPassword = vi.fn((p: string) => {
        esp.hotspot!.defaultPassword = p === DEFAULT_HOTSPOT_PASSWORD;
      });
      esp.hotspot = { ssid: 'BrewHooker-1A2B', defaultPassword: true, setPassword };
      const a = await routes();
      const owner = { 'x-owner': '1' };
      expect(((await a.inject({ url: '/api/system/hardware' })).json() as HardwareInfo).hotspot).toBeNull();
      expect(((await a.inject({ url: '/api/system/hardware', headers: owner })).json() as HardwareInfo).hotspot).toEqual({
        ssid: 'BrewHooker-1A2B',
        defaultPassword: true,
      });
      const put = (password: string, headers: Record<string, string> = owner) =>
        a.inject({ method: 'PUT', url: '/api/system/hardware/hotspot-password', payload: { password }, headers });
      expect((await put('cellar-door', {})).statusCode).toBe(403);
      // What WPA2 won't take, or a phone couldn't type.
      for (const bad of ['seven77', ' cellar-door', 'cellar-door ', 'x'.repeat(64), 'cellar\ndoor', 'café-door'])
        expect((await put(bad)).statusCode).toBeGreaterThanOrEqual(400);
      expect(setPassword).not.toHaveBeenCalled();
      const res = await put('cellar door 42');
      expect(res.statusCode).toBe(200);
      expect(setPassword).toHaveBeenCalledWith('cellar door 42');
      expect((res.json() as HardwareInfo).hotspot).toEqual({ ssid: 'BrewHooker-1A2B', defaultPassword: false });
    });

    it('never empties a hub on a computer, even when the owner asks', async () => {
      const a = await routes();
      expect(((await a.inject({ url: '/api/system/hardware' })).json() as HardwareInfo).factoryResettable).toBe(false);
      const reset = { method: 'POST' as const, url: '/api/system/factory-reset', payload: { confirm: 'wipe' } };
      expect((await a.inject(reset)).statusCode).toBe(403);
      expect((await a.inject({ ...reset, headers: { 'x-owner': '1' } })).statusCode).toBe(409);
    });
  });
});

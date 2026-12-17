import { afterEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import type { BleStatus, HardwareInfo } from '@rapthooker/shared';
import { detectPlatform } from '../system/platform.js';
import { hardwareInfo, type HardwareState } from '../system/hardware.js';
import { systemRoutes } from '../routes/system.js';
import type { RouteContext } from '../routes/context.js';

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

  describe('routes', () => {
    let app: ReturnType<typeof Fastify> | null = null;
    afterEach(async () => {
      await app?.close();
      app = null;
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

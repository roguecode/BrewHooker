import QRCode from 'qrcode';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { screenTimeZone, type HardwareInfo, type HubAddress, type LogEntry } from '@rapthooker/shared';
import { buildDiagnostics } from '../system/diagnostics.js';
import { hardwareInfo } from '../system/hardware.js';
import { detectPlatform, type Platform } from '../system/platform.js';
import type { PowerAction } from '../system/powerswitch.js';
import type { RouteContext } from './context.js';

/** A hub address with a QR code (SVG markup) to scan with a phone. */
export type HubAddressWithQr = HubAddress & { qrSvg: string };

const logsQuerySchema = z.object({
  level: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});

const localDate = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** A name for the network: lower-case letters, digits and hyphens (name.local). */
const networkNameSchema = z.object({
  name: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/, 'Use lower-case letters, digits and hyphens (up to 40)'),
});

const timeZoneSchema = z.object({ timeZone: z.string().max(64) });

const factoryResetSchema = z.object({ confirm: z.literal('wipe') });

/** A password WPA2 takes, typed on a phone: 8 to 63 printable characters, no space at either end. */
const hotspotPasswordSchema = z.object({
  password: z.string().regex(/^[!-~][ -~]{6,61}[!-~]$/, 'Use 8 to 63 letters, digits or symbols (no space at either end)'),
});

/** Hub addresses with QR codes, the hardware, the log viewer, restarting, powering off and the diagnostics bundle. */
export function systemRoutes({ app, s, owner, isOwner }: RouteContext): void {
  let platform: Platform | null = null;
  const machine = () => (platform ??= detectPlatform());
  const hardware = async (req: FastifyRequest): Promise<HardwareInfo> => {
    const [wifi, usb] = await Promise.all([
      s.screens.wifiStatus().catch(() => ({ canSetUp: false, reason: null })),
      s.screens.usbAvailable().catch(() => false),
    ]);
    const info = hardwareInfo(machine(), {
      ble: s.scanner.status,
      wifi,
      usb,
      selfUpdate: s.updates.info().canSelfUpdate,
      powerOff: s.system.canPowerOff,
    });
    // Whether its hotspot still has the password anyone can look up is the owner's business.
    return isOwner(req) ? info : { ...info, hotspot: null };
  };

  app.get('/api/system/hardware', async (req): Promise<HardwareInfo> => hardware(req));

  app.put('/api/system/hardware/name', owner, async (req, reply) => {
    const set = machine().setNetworkName;
    if (!set) return reply.code(409).send({ error: "This hub's name is its computer's name: change it there." });
    set(networkNameSchema.parse(req.body).name);
    platform = null;
    return hardware(req);
  });

  app.put('/api/system/hardware/time-zone', owner, async (req, reply) => {
    const set = machine().setTimeZone;
    if (!set) return reply.code(409).send({ error: "This hub's time zone is its computer's: change it there." });
    const zone = screenTimeZone(timeZoneSchema.parse(req.body).timeZone);
    if (!zone) return reply.code(400).send({ error: "That isn't a time zone" });
    set(zone);
    platform = null;
    return hardware(req);
  });

  app.put('/api/system/hardware/hotspot-password', owner, async (req, reply) => {
    const hotspot = machine().hotspot;
    if (!hotspot) return reply.code(409).send({ error: 'This hub has no hotspot whose password is set here.' });
    const { password } = hotspotPasswordSchema.parse(req.body);
    try {
      hotspot.setPassword(password);
    } catch (err) {
      return reply.code(500).send({ error: (err as Error).message });
    }
    return hardware(req);
  });

  // Everything goes: the body has to say so.
  app.post('/api/system/factory-reset', owner, async (req, reply) => {
    const reset = machine().factoryReset;
    if (!reset) return reply.code(409).send({ error: "This hub runs on a computer: its data is in the hub's data folder there." });
    if (!factoryResetSchema.safeParse(req.body).success) return reply.code(400).send({ error: 'Send { "confirm": "wipe" }' });
    req.log.warn('factory reset asked for: the hub empties itself and restarts as new');
    reset();
    return reply.code(202).send({ resetting: true });
  });

  const qrCache = new Map<string, string>();
  const qr = async (url: string): Promise<string> => {
    let svg = qrCache.get(url);
    if (!svg) {
      svg = await QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
      if (qrCache.size > 50) qrCache.clear();
      qrCache.set(url, svg);
    }
    return svg;
  };

  // Viewers have reached the hub already, so its LAN addresses are no secret; the Tailscale name is for the owner only.
  app.get('/api/system/addresses', async (req): Promise<HubAddressWithQr[]> => {
    const addresses = await s.system.addresses({ tailscale: isOwner(req) });
    return Promise.all(addresses.map(async (a) => ({ ...a, qrSvg: await qr(a.url) })));
  });

  app.get('/api/system/logs', owner, async (req, reply): Promise<LogEntry[]> => {
    const q = logsQuerySchema.parse(req.query);
    reply.header('Cache-Control', 'no-store');
    return s.logs.list(q.level, q.limit);
  });

  app.post('/api/system/restart', owner, async (_req, reply) => {
    if (!s.system.restart()) return reply.code(503).send({ error: "This hub can't restart itself: stop and start it by hand." });
    return reply.code(202).send({ restarting: true, supervised: s.system.supervised });
  });

  const power = (action: PowerAction) => async (_req: FastifyRequest, reply: FastifyReply) => {
    const what = action === 'reboot' ? 'restart its computer' : 'power its computer off';
    if (!s.system.canPowerOff) return reply.code(409).send({ error: `This hub can't ${what}: do it there.` });
    // Cut short, an update could leave the hub half installed.
    if (s.updates.info().state === 'updating')
      return reply.code(409).send({ error: "An update is being installed: wait until it's done." });
    if (!(await s.system.switchPower(action))) {
      const command = action === 'reboot' ? 'sudo reboot' : 'sudo poweroff';
      return reply.code(503).send({ error: `The hub couldn't ${what}. Do it there instead: ${command}` });
    }
    return reply.code(202).send(action === 'reboot' ? { rebooting: true } : { poweringOff: true });
  };
  app.post('/api/system/power-off', owner, power('power-off'));
  app.post('/api/system/reboot', owner, power('reboot'));

  app.get('/api/system/diagnostics', owner, async (_req, reply) => {
    const now = new Date();
    const body = JSON.stringify(buildDiagnostics(s, now.getTime()), null, 2);
    return reply
      .header('Content-Type', 'application/json; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="rapthooker-diagnostics-${localDate(now)}.json"`)
      .header('Cache-Control', 'no-store')
      .send(body);
  });
}

import {
  SCALE_REPORT_PATH,
  scaleBoardPatchSchema,
  scaleOpSchema,
  scalePlatformPatchSchema,
  scaleSetupSchema,
  scaleUsbCommandSchema,
} from '@rapthooker/shared';
import { z } from 'zod';
import { bearer } from '../tokens.js';
import type { RouteContext } from './context.js';

/** A scale reports once a minute, and whenever something happens: far fewer than this. */
const REPORTS_PER_MINUTE = 120;

const eventsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(50),
  before: z.coerce.number().int().positive().optional(),
});

/**
 * RogueBrew Scales: what they report (with the key the hub gave each), setting them up from Add device, looking after
 * them, and what's on their platforms (by device id).
 */
export function scaleRoutes({ app, s, isOwner, owner, broadcast }: RouteContext): void {
  const scales = s.scales!;
  const usage = new Map<string, { since: number; reports: number }>();

  app.post(SCALE_REPORT_PATH, { bodyLimit: 32 * 1024 }, async (req, reply) => {
    const ip = req.ip.replace(/^::ffff:/, '');
    const now = Date.now();
    let use = usage.get(ip);
    if (!use || now - use.since > 60_000) {
      use = { since: now, reports: 0 };
      usage.set(ip, use);
    }
    if (++use.reports > REPORTS_PER_MINUTE) return reply.code(429).send({ error: 'Too many reports' });
    for (const [k, u] of usage) if (now - u.since > 120_000) usage.delete(k);
    const result = scales.report(req.body, bearer(req.headers.authorization), ip);
    return reply.code(result.status).send(result.body);
  });

  app.get('/api/scales', async (req) => scales.info(isOwner(req)));

  /** Look for scales in setup mode now, and keep looking every few seconds while the dialog is open. */
  app.post('/api/scales/scan', owner, async () => {
    scales.watch();
    await scales.scan(true);
    return { hotspots: scales.hotspots(), scannedAt: Date.now() };
  });

  app.post('/api/scales/discover', owner, async () => ({ found: await scales.discover() }));

  app.get('/api/scales/usb', owner, async () => scales.usbStatus());

  app.get('/api/scales/setup', owner, async () => scales.setupProgress());

  app.post('/api/scales/setup', owner, async (req) => scales.startSetup(scaleSetupSchema.parse(req.body)));

  // A scale on the hub's USB: open its setup hotspot, or a factory reset (firmware API level 3 on).
  app.post('/api/scales/usb/command', owner, async (req) => scales.usbCommand(scaleUsbCommandSchema.parse(req.body)));

  app.delete('/api/scales/setup/:id', owner, async (req, reply) => {
    scales.forget((req.params as { id: string }).id);
    return reply.code(204).send();
  });

  const one = (req: { params: unknown }) => (req.params as { id: string }).id;

  app.get('/api/scales/:id', async (req, reply) => scales.get(one(req)) ?? reply.code(404).send({ error: 'Unknown scale' }));

  app.patch('/api/scales/:id', owner, async (req) => scales.patchBoard(one(req), scaleBoardPatchSchema.parse(req.body)));

  app.delete('/api/scales/:id', owner, async (req, reply) => {
    await scales.remove(one(req));
    return reply.code(204).send();
  });

  for (const what of ['identify', 'reboot'] as const) {
    app.post(`/api/scales/:id/${what}`, owner, async (req) => {
      await scales.action(one(req), what);
      return { ok: true };
    });
  }

  app.get('/api/scales/:id/log', owner, async (req, reply) =>
    reply.header('Content-Type', 'text/plain; charset=utf-8').send(await scales.log(one(req))),
  );

  // The scale updates itself from its firmware's releases: the hub has it look, or install what it found.
  app.post('/api/scales/:id/check', owner, async (req) => scales.checkFirmware(one(req)));

  app.post('/api/scales/:id/update', owner, async (req) => scales.updateFirmware(one(req)));

  // What's on a platform, by its device's id.
  app.patch('/api/pills/:id/scale', owner, async (req) => {
    const { endKeg, ...patch } = scalePlatformPatchSchema.parse(req.body);
    const change = () => scales.patchPlatform(one(req), patch);
    return endKeg ? s.kegs!.swap(one(req), change) : change();
  });

  app.post('/api/pills/:id/scale/op', owner, async (req) => {
    const { endKeg, ...op } = scaleOpSchema.parse(req.body);
    const run = () => scales.op(one(req), op);
    await (endKeg && (op.op === 'empty' || op.op === 'full') ? s.kegs!.swap(one(req), run) : run());
    return { ok: true };
  });

  app.get('/api/pills/:id/scale/status', owner, async (req) => scales.opStatus(one(req)));

  app.get('/api/pills/:id/scale/events', async (req) => {
    const q = eventsQuerySchema.parse(req.query);
    return scales.events(one(req), q.limit, q.before);
  });

  scales.on('scale', (scale) => broadcast({ type: 'scale', scale }));
  scales.on('removed', (scaleId: string) => broadcast({ type: 'scale-removed', scaleId }));
  // Only the owner sees how a set-up is going (it names the Wi-Fi network), as with screens.
  scales.on('setup', (setup) => broadcast({ type: 'scale-setup', setup }, null));
  scales.on('found', (found, hotspots, scannedAt: number | null) => broadcast({ type: 'scales-found', found, hotspots, scannedAt }));
  scales.on('event', (event) => broadcast({ type: 'scale-event', event }));
  scales.on('history', (pillId: string) => broadcast({ type: 'history', pillId }));
}

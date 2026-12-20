import { z } from 'zod';
import { RECORDING_MAX_MS, recordingText } from '../ble/recording.js';
import type { RouteContext } from './context.js';

const startSchema = z.object({
  minutes: z
    .number()
    .int()
    .min(1)
    .max(RECORDING_MAX_MS / 60_000)
    .optional(),
});
const noteSchema = z.object({ text: z.string().trim().min(1).max(200) });
const fileQuerySchema = z.object({ devices: z.string().max(20_000).default('') });
const ADDRESS = /^[0-9A-F]{2}(?::[0-9A-F]{2}){5}$/i;

const stamp = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}-` +
  `${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`;

/** Bluetooth recordings of everything nearby, for adding a device the hub doesn't know yet (owner only). */
export function bluetoothRoutes({ app, s, owner }: RouteContext): void {
  const recorder = s.recorder!;

  app.get('/api/bluetooth/recording', owner, async (_req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return recorder.status();
  });

  app.post('/api/bluetooth/recording', owner, async (req) => recorder.start(startSchema.parse(req.body ?? {}).minutes));

  app.post('/api/bluetooth/recording/stop', owner, async () => recorder.stop());

  app.post('/api/bluetooth/recording/notes', owner, async (req) => recorder.note(noteSchema.parse(req.body).text));

  app.delete('/api/bluetooth/recording', owner, async () => recorder.discard());

  // Only the devices asked for (comma-separated addresses), so the file says nothing about anyone else's.
  app.get('/api/bluetooth/recording/file', owner, async (req, reply) => {
    const { devices } = fileQuerySchema.parse(req.query);
    const addresses = devices
      .split(',')
      .map((a) => a.trim())
      .filter((a) => ADDRESS.test(a));
    const body = recordingText(recorder.file(addresses));
    return reply
      .header('Content-Type', 'application/json; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="rapthooker-bluetooth-${stamp(new Date())}.json"`)
      .header('Cache-Control', 'no-store')
      .send(body);
  });
}

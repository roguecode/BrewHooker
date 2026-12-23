import { kegEndSchema, kegPatchSchema, kegStartSchema, kegTypeInputSchema, kegTypePatchSchema } from '@rapthooker/shared';
import { z } from 'zod';
import { KegError } from '../kegs.js';
import { KegTypeService } from '../kegTypes.js';
import type { RouteContext } from './context.js';

/**
 * Beers kegged up under RAPT Laser Levels and on scales, and cylinders put on scales. Anyone can see them; the owner kegs
 * up, changes and empties them.
 */
export function kegRoutes({ app, s, owner, broadcast }: RouteContext): void {
  const kegs = s.kegs!;
  const { pills } = s;

  app.get('/api/kegs', async (req) => {
    const { pill } = z.object({ pill: z.string().min(1).max(64).optional() }).parse(req.query);
    return kegs.list(pill);
  });

  app.get('/api/kegs/:id', async (req) => {
    const keg = kegs.get((req.params as { id: string }).id);
    if (!keg) throw new KegError('Unknown keg', 404);
    return keg;
  });

  app.post('/api/kegs', owner, async (req) => {
    const { pillId, ...input } = kegStartSchema.parse(req.body);
    return kegs.kegUp(pillId, input);
  });

  app.patch('/api/kegs/:id', owner, async (req) => kegs.change((req.params as { id: string }).id, kegPatchSchema.parse(req.body)));

  app.post('/api/kegs/:id/end', owner, async (req) => kegs.end((req.params as { id: string }).id, kegEndSchema.parse(req.body ?? {}).at));

  app.delete('/api/kegs/:id', owner, async (req, reply) => {
    kegs.delete((req.params as { id: string }).id);
    return reply.code(204).send();
  });

  // Types of keg and cylinder to pick from: the common ones, and the owner's own.
  const types = new KegTypeService(s.store);

  app.get('/api/keg-types', async () => types.list());

  app.post('/api/keg-types', owner, async (req) => types.create(kegTypeInputSchema.parse(req.body)));

  app.patch('/api/keg-types/:id', owner, async (req) =>
    types.update((req.params as { id: string }).id, kegTypePatchSchema.parse(req.body)),
  );

  app.delete('/api/keg-types/:id', owner, async (req, reply) => {
    types.delete((req.params as { id: string }).id);
    return reply.code(204).send();
  });

  // The device's card shows its keg, so it's sent again too.
  const refresh = (pillId: string) => {
    const fresh = pills.get(pillId);
    if (fresh) broadcast({ type: 'pill', pill: fresh });
  };
  kegs.on('keg', (keg) => {
    broadcast({ type: 'keg', keg });
    refresh(keg.pillId);
  });
  kegs.on('removed', (keg) => {
    broadcast({ type: 'keg-removed', kegId: keg.id, pillId: keg.pillId });
    refresh(keg.pillId);
  });
}

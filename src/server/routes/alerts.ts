import {
  alertAckSchema,
  alertEventChangeSchema,
  alertEventsQuerySchema,
  alertInputSchema,
  BROWSER_PUSH,
  type AlertRuleInput,
} from '@rapthooker/shared';
import { AlertError } from '../alerts.js';
import type { RouteContext } from './context.js';

export function alertRoutes({ app, s, owner }: RouteContext): void {
  const { alerts, channels } = s;

  /** The rule as sent, without channels that don't exist (any more). */
  const parse = (body: unknown): AlertRuleInput => {
    const input = alertInputSchema.parse(body);
    if (input.channelIds === 'all') return input;
    return { ...input, channelIds: [...new Set(input.channelIds)].filter((id) => id === BROWSER_PUSH || channels.get(id) !== null) };
  };

  app.get('/api/alerts/rules', async () => alerts.list());

  app.post('/api/alerts/rules', owner, async (req) => alerts.create(parse(req.body)));

  app.put('/api/alerts/rules/:id', owner, async (req) => {
    const { id } = req.params as { id: string };
    return alerts.update(id, parse(req.body));
  });

  app.delete('/api/alerts/rules/:id', owner, async (req, reply) => {
    const { id } = req.params as { id: string };
    alerts.delete(id);
    return reply.code(204).send();
  });

  app.get('/api/alerts/events', async (req) => {
    const { limit, pillId, unacked } = alertEventsQuerySchema.parse(req.query);
    return alerts.events(limit, pillId, unacked);
  });

  // Acknowledging alerts that went off: { ids: [1, 2] } or { ids: 'all' }. Answers with the ids that weren't yet.
  app.post('/api/alerts/events/ack', owner, async (req) => {
    const { ids } = alertAckSchema.parse(req.body);
    return { acked: alerts.ack(ids) };
  });

  // Taking an alert off the charts, or putting it back: { hidden: true }.
  app.put('/api/alerts/events/:id', owner, async (req) => {
    const id = Number((req.params as { id: string }).id);
    if (!Number.isSafeInteger(id) || id <= 0) throw new AlertError('Unknown alert', 404);
    return alerts.setHidden(id, alertEventChangeSchema.parse(req.body).hidden);
  });
}

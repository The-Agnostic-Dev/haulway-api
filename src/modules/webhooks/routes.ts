import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireMerchant } from '../../http/actor.js';
import { data } from '../../http/reply.js';
import { pool } from '../../lib/db.js';
import { idParam, parse } from '../../lib/validate.js';
import {
  createEndpoint,
  deleteEndpoint,
  getEndpoint,
  listDeliveries,
  listEndpoints,
  redeliver,
  updateEndpoint,
  WEBHOOK_EVENTS,
  type DeliveryRow,
  type EndpointRow,
} from './service.js';

const events = z.array(z.union([z.literal('*'), z.enum(WEBHOOK_EVENTS)])).min(1);

const present = (e: EndpointRow) => ({
  id: e.id,
  url: e.url,
  events: e.events,
  is_active: e.is_active,
  failure_count: e.failure_count,
  disabled_at: e.disabled_at,
  created_at: e.created_at,
});

const presentDelivery = (d: DeliveryRow) => ({
  id: d.id,
  event_id: d.event_id,
  event_type: d.event_type,
  status: d.status,
  attempts: d.attempts,
  response_code: d.response_code,
  response_body: d.response_body,
  next_attempt_at: d.next_attempt_at,
  delivered_at: d.delivered_at,
  created_at: d.created_at,
  payload: d.payload,
});

const scope = { scope: 'webhooks:write' };

export async function webhookRoutes(app: FastifyInstance) {
  app.get('/v2/webhooks', async (req) =>
    data((await listEndpoints(pool, requireMerchant(req, scope).merchantId)).map(present)),
  );

  app.post('/v2/webhooks', async (req, reply) => {
    const actor = requireMerchant(req, scope);
    const raw = req.body as Record<string, unknown> | null;
    if (raw && typeof raw === 'object' && 'id' in raw) {
      const body = parse(
        z.object({
          id: z.string().min(1),
          events: events.optional(),
          is_active: z.boolean().optional(),
        }),
        raw,
      );
      return data(
        present(
          await updateEndpoint(pool, actor.merchantId, body.id, {
            events: body.events,
            is_active: body.is_active,
          }),
        ),
      );
    }
    const body = parse(
      z.object({ url: z.string().trim().max(500), events: events.default(['*']) }),
      req.body,
    );
    const endpoint = await createEndpoint(pool, actor.merchantId, body);
    return reply.status(201).send(data({ ...present(endpoint), secret: endpoint.secret }));
  });

  app.patch('/v2/webhooks/:id', async (req) => {
    const actor = requireMerchant(req, scope);
    const body = parse(
      z.object({ events: events.optional(), is_active: z.boolean().optional() }),
      req.body,
    );
    return data(
      present(await updateEndpoint(pool, actor.merchantId, parse(idParam, req.params).id, body)),
    );
  });

  app.delete('/v2/webhooks/:id', async (req, reply) => {
    const actor = requireMerchant(req, scope);
    await deleteEndpoint(pool, actor.merchantId, parse(idParam, req.params).id);
    return reply.status(204).send();
  });

  app.get('/v2/webhooks/:id/deliveries', async (req) => {
    const actor = requireMerchant(req, scope);
    const endpoint = await getEndpoint(pool, actor.merchantId, parse(idParam, req.params).id);
    return data((await listDeliveries(pool, endpoint.id)).map(presentDelivery));
  });

  app.post('/v2/webhooks/:id/deliveries/:deliveryId/redeliver', async (req) => {
    const actor = requireMerchant(req, scope);
    const params = parse(z.object({ id: z.string(), deliveryId: z.string() }), req.params);
    const endpoint = await getEndpoint(pool, actor.merchantId, params.id);
    return data(presentDelivery(await redeliver(pool, endpoint.id, params.deliveryId)));
  });
}

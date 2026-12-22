import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireStaff } from '../../http/actor.js';
import { data } from '../../http/reply.js';
import { CITY_SLUGS } from '../../lib/cities.js';
import { many, pool, tx } from '../../lib/db.js';
import { idParam, minorAmount, parse, trimmed } from '../../lib/validate.js';
import { audit } from '../audit/index.js';
import { cashByRider, outstanding, remit } from './service.js';

export async function codRoutes(app: FastifyInstance) {
  app.get('/v2/ops/cash', async (req) => {
    requireStaff(req);
    const { city } = parse(z.object({ city: z.enum(CITY_SLUGS) }), req.query);
    return data(await cashByRider(pool, city));
  });

  app.get('/v2/ops/riders/:id/cash', async (req) => {
    requireStaff(req);
    const { id } = parse(idParam, req.params);
    const [collections, remittances] = await Promise.all([
      outstanding(pool, id),
      many(
        pool,
        'SELECT * FROM cod_remittances WHERE rider_id = $1 ORDER BY created_at DESC LIMIT 20',
        [id],
      ),
    ]);
    return data({
      outstanding_minor: collections.reduce((sum, c) => sum + c.collected_minor, 0),
      collections: collections.map((c) => ({
        id: c.id,
        order_id: c.order_id,
        code: c.code,
        merchant_name: c.merchant_name,
        currency: c.currency,
        amount_minor: c.collected_minor,
        collected_at: c.collected_at,
      })),
      remittances,
    });
  });

  app.post('/v2/ops/riders/:id/remittances', async (req, reply) => {
    const actor = requireStaff(req, 'ops', 'finance');
    const { id } = parse(idParam, req.params);
    const body = parse(
      z.object({
        collection_ids: z.array(z.string()).min(1).max(200),
        received_minor: minorAmount,
        method: z.enum(['hub_cash', 'bank_transfer']),
        note: trimmed(300).nullable().optional(),
      }),
      req.body,
    );
    const result = await tx(async (db) => {
      const remittance = await remit(db, {
        riderId: id,
        collectionIds: body.collection_ids,
        receivedMinor: body.received_minor,
        method: body.method,
        receivedBy: actor.userId,
        note: body.note,
      });
      await audit(db, actor, {
        action: 'cash.remitted',
        entityType: 'rider',
        entityId: id,
        after: remittance,
      });
      return remittance;
    });
    return reply.status(201).send(data(result));
  });
}

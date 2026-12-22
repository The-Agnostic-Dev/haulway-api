import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireMerchant } from '../../http/actor.js';
import { data } from '../../http/reply.js';
import { pool } from '../../lib/db.js';
import { idParam, latitude, longitude, minorAmount, parse } from '../../lib/validate.js';
import { createQuote, estimatedMinutes, getQuote, type QuoteRow } from './service.js';

export const quoteFields = {
  store_id: z.string().optional(),
  service: z.enum(['standard', 'same_day', 'scheduled']).default('standard'),
  package_size: z.enum(['small', 'medium', 'large']).default('small'),
  cod_minor: minorAmount.default(0),
  promo_code: z.string().trim().max(20).optional(),
  scheduled_for: z.coerce.date().nullable().optional(),
};

const body = z.object({ ...quoteFields, dropoff: z.object({ lat: latitude, lng: longitude }) });

export const presentQuote = (q: QuoteRow) => ({
  id: q.id,
  store_id: q.store_id,
  service: q.service,
  package_size: q.package_size,
  distance_m: q.distance_m,
  estimated_minutes: estimatedMinutes(q.distance_m),
  currency: q.currency,
  lines: q.lines,
  subtotal_minor: q.subtotal_minor,
  surcharge_minor: q.surcharge_minor,
  discount_minor: q.discount_minor,
  total_minor: q.total_minor,
  promo_code: q.promo_code,
  expires_at: q.expires_at,
  used_at: q.used_at,
});

export async function quoteRoutes(app: FastifyInstance) {
  app.post('/v2/quotes', async (req, reply) => {
    const actor = requireMerchant(req, { scope: 'orders:write' });
    const input = parse(body, req.body);
    const quote = await createQuote(pool, {
      merchantId: actor.merchantId,
      storeId: input.store_id,
      dropoff: input.dropoff,
      service: input.service,
      size: input.package_size,
      codMinor: input.cod_minor,
      promoCode: input.promo_code || undefined,
      scheduledFor: input.scheduled_for,
    });
    return reply.status(201).send(data(presentQuote(quote)));
  });

  app.get('/v2/quotes/:id', async (req) => {
    const actor = requireMerchant(req, { scope: 'orders:read' });
    return data(
      presentQuote(await getQuote(pool, actor.merchantId, parse(idParam, req.params).id)),
    );
  });
}

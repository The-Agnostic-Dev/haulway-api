import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireMerchant, requireStaff } from '../../http/actor.js';
import { data } from '../../http/reply.js';
import { CITY_SLUGS } from '../../lib/cities.js';
import { pool } from '../../lib/db.js';
import { idParam, minorAmount, parse, trimmed } from '../../lib/validate.js';
import { audit } from '../audit/index.js';
import { getMerchant } from '../merchants/service.js';
import {
  createPromotion,
  discountFor,
  listPromotions,
  setPromotionActive,
  validatePromotion,
} from './service.js';

const createBody = z
  .object({
    code: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9-]{3,20}$/, 'Use 3 to 20 letters and numbers'),
    description: trimmed(200, 3),
    city: z.enum(CITY_SLUGS).nullable().default(null),
    percent_bps: z.number().int().min(0).max(10_000).default(0),
    amount_minor: minorAmount.default(0),
    max_discount_minor: minorAmount.nullable().default(null),
    min_total_minor: minorAmount.default(0),
    max_redemptions: z.number().int().min(1).nullable().default(null),
    per_merchant_limit: z.number().int().min(1).default(1),
    first_order_only: z.boolean().default(false),
    starts_at: z.coerce.date().default(() => new Date()),
    ends_at: z.coerce.date().nullable().default(null),
  })
  .refine((b) => b.percent_bps > 0 || b.amount_minor > 0, 'Give a percentage or an amount')
  .refine((b) => !b.ends_at || b.ends_at > b.starts_at, 'The end must be after the start');

export async function promotionRoutes(app: FastifyInstance) {
  app.post('/v2/promotions/check', async (req) => {
    const actor = requireMerchant(req);
    const body = parse(z.object({ code: trimmed(20), total_minor: minorAmount }), req.body);
    const merchant = await getMerchant(pool, actor.merchantId);
    const promo = await validatePromotion(pool, {
      code: body.code,
      merchantId: merchant.id,
      city: merchant.city,
      totalMinor: body.total_minor,
    });
    return data({
      code: promo.code,
      description: promo.description,
      discount_minor: discountFor(promo, body.total_minor),
    });
  });

  app.get('/v2/ops/promotions', async (req) => {
    requireStaff(req);
    return data(await listPromotions(pool));
  });

  app.post('/v2/ops/promotions', async (req, reply) => {
    const actor = requireStaff(req, 'ops', 'finance');
    const promo = await createPromotion(pool, parse(createBody, req.body));
    await audit(pool, actor, {
      action: 'promotion.created',
      entityType: 'promotion',
      entityId: promo.id,
      after: promo,
    });
    return reply.status(201).send(data(promo));
  });

  app.patch('/v2/ops/promotions/:id', async (req) => {
    const actor = requireStaff(req, 'ops', 'finance');
    const { id } = parse(idParam, req.params);
    const body = parse(z.object({ is_active: z.boolean() }), req.body);
    const promo = await setPromotionActive(pool, id, body.is_active);
    await audit(pool, actor, {
      action: body.is_active ? 'promotion.turned_on' : 'promotion.turned_off',
      entityType: 'promotion',
      entityId: id,
    });
    return data(promo);
  });
}

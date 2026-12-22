import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireStaff } from '../../http/actor.js';
import { data } from '../../http/reply.js';
import { CITY_SLUGS, cityOf } from '../../lib/cities.js';
import { many, one, pool, tx } from '../../lib/db.js';
import { newId } from '../../lib/ids.js';
import { idParam, minorAmount, parse, trimmed } from '../../lib/validate.js';
import { audit } from '../audit/index.js';
import {
  listRateCards,
  publishRateCard,
  setMerchantDiscount,
  setSurchargeActive,
} from './service.js';

const city = z.enum(CITY_SLUGS);

const rateCardBody = z.object({
  city,
  name: trimmed(80, 2),
  service: z.enum(['standard', 'same_day', 'scheduled']),
  base_minor: minorAmount,
  per_km_minor: minorAmount,
  included_km: z.number().min(0).max(20),
  minimum_minor: minorAmount,
  size_multipliers: z.object({
    small: z.number().min(0.5).max(5),
    medium: z.number().min(0.5).max(5),
    large: z.number().min(0.5).max(5),
  }),
  valid_from: z.coerce.date().optional(),
});

const surchargeBody = z.object({
  city,
  kind: z.enum(['peak', 'zone', 'night', 'weather', 'weekend']),
  label: trimmed(60, 2),
  amount_minor: minorAmount.default(0),
  percent_bps: z.number().int().min(0).max(10_000).default(0),
  rule: z
    .object({
      zones: z.array(z.string()).optional(),
      weekdays: z.array(z.number().int().min(0).max(6)).optional(),
      from: z.number().int().min(0).max(1439).optional(),
      to: z.number().int().min(0).max(1440).optional(),
    })
    .default({}),
});

export async function pricingRoutes(app: FastifyInstance) {
  app.get('/v2/ops/rate-cards', async (req) => {
    requireStaff(req);
    const query = parse(z.object({ city: city.optional() }), req.query);
    return data(await listRateCards(pool, query.city));
  });

  app.post('/v2/ops/rate-cards', async (req, reply) => {
    const actor = requireStaff(req, 'finance');
    const body = parse(rateCardBody, req.body);
    const card = await tx(async (db) => {
      const created = await publishRateCard(db, {
        ...body,
        currency: cityOf(body.city).currency,
        valid_from: body.valid_from ?? new Date(),
      });
      await audit(db, actor, {
        action: 'rate_card.published',
        entityType: 'rate_card',
        entityId: created.id,
        after: created,
      });
      return created;
    });
    return reply.status(201).send(data(card));
  });

  app.put('/v2/ops/merchants/:id/discount', async (req) => {
    const actor = requireStaff(req, 'finance');
    const { id } = parse(idParam, req.params);
    const body = parse(
      z.object({
        rate_card_id: z.string(),
        discount_bps: z.number().int().min(0).max(5_000),
        valid_until: z.coerce.date().nullable().default(null),
      }),
      req.body,
    );
    await tx(async (db) => {
      await setMerchantDiscount(db, {
        merchantId: id,
        rateCardId: body.rate_card_id,
        discountBps: body.discount_bps,
        validUntil: body.valid_until,
      });
      await audit(db, actor, {
        action: 'merchant.discount_changed',
        entityType: 'merchant',
        entityId: id,
        after: body,
      });
    });
    return data({ merchant_id: id, ...body });
  });

  app.get('/v2/ops/surcharges', async (req) => {
    requireStaff(req);
    const query = parse(z.object({ city: city.optional() }), req.query);
    return data(
      await many(
        pool,
        'SELECT * FROM surcharges WHERE ($1::text IS NULL OR city = $1) ORDER BY city, label',
        [query.city ?? null],
      ),
    );
  });

  app.post('/v2/ops/surcharges', async (req, reply) => {
    const actor = requireStaff(req, 'ops', 'finance');
    const body = parse(surchargeBody, req.body);
    const row = await one(
      pool,
      `INSERT INTO surcharges (id, city, kind, label, amount_minor, percent_bps, rule)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [
        newId('sur'),
        body.city,
        body.kind,
        body.label,
        body.amount_minor,
        body.percent_bps,
        JSON.stringify(body.rule),
      ],
    );
    await audit(pool, actor, {
      action: 'surcharge.created',
      entityType: 'surcharge',
      entityId: row.id,
      after: row,
    });
    return reply.status(201).send(data(row));
  });

  app.patch('/v2/ops/surcharges/:id', async (req) => {
    const actor = requireStaff(req, 'ops', 'finance');
    const { id } = parse(idParam, req.params);
    const body = parse(z.object({ is_active: z.boolean() }), req.body);
    const row = await setSurchargeActive(pool, id, body.is_active);
    await audit(pool, actor, {
      action: body.is_active ? 'surcharge.turned_on' : 'surcharge.turned_off',
      entityType: 'surcharge',
      entityId: id,
      after: { label: row.label },
    });
    return data(row);
  });
}

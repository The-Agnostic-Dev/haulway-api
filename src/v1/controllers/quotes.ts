import type { FastifyRequest } from 'fastify';
import { requireMerchant } from '../../http/actor.js';
import { pool } from '../../lib/db.js';
import { badRequest } from '../../lib/errors.js';
import { toMajorString } from '../../lib/money.js';
import { createQuote, estimatedMinutes } from '../../modules/quotes/service.js';
import { serviceFrom } from '../compat.js';
import { amount } from './orders.js';
import { ok } from '../respond.js';

export async function estimate(req: FastifyRequest) {
  const actor = requireMerchant(req, { scope: 'orders:write' });
  const body = (req.body ?? {}) as Record<string, any>;
  const dropoff = { lat: Number(body.latitude), lng: Number(body.longitude) };
  if (!Number.isFinite(dropoff.lat) || !Number.isFinite(dropoff.lng)) {
    throw badRequest('invalid_coordinates', 'latitude and longitude must be numbers');
  }
  const quote = await createQuote(pool, {
    merchantId: actor.merchantId,
    storeId: body.store_id,
    dropoff,
    service: serviceFrom(body.service),
    size: body.size ?? 'small',
    codMinor: amount(body.cash_on_delivery, 'cash_on_delivery'),
  });
  return ok({
    delivery_fee: toMajorString(quote.total_minor),
    currency: quote.currency,
    distance_km: (quote.distance_m / 1000).toFixed(1),
    estimated_minutes: estimatedMinutes(quote.distance_m),
  });
}

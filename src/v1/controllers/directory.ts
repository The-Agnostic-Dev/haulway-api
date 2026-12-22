import type { FastifyRequest } from 'fastify';
import { requireMerchant, requireStaff } from '../../http/actor.js';
import { badRequest, notFound } from '../../lib/errors.js';
import { Merchant } from '../models/merchant.js';
import { Order } from '../models/order.js';
import { Rider } from '../models/rider.js';
import { Store } from '../models/store.js';
import { listOf, ok, pageOf } from '../respond.js';

export async function stores(req: FastifyRequest) {
  const actor = requireMerchant(req);
  const found = await Store.where({ merchant_id: actor.merchantId }, { limit: 200 });
  return ok(found.filter((s) => !s.get('archived_at')).map((s) => s.toJSON()));
}

export async function merchants(req: FastifyRequest) {
  requireStaff(req);
  const { page, perPage, offset } = pageOf(req);
  const query = req.query as Record<string, string | undefined>;
  const conditions = { city: query.city, status: query.status };
  const [items, total] = await Promise.all([
    Merchant.where(conditions, { limit: perPage, offset, search: query.search }),
    Merchant.count(conditions, query.search),
  ]);
  return listOf(
    items.map((m) => m.toJSON()),
    total,
    page,
    perPage,
  );
}

export async function riders(req: FastifyRequest) {
  requireStaff(req);
  const { perPage, offset } = pageOf(req);
  const query = req.query as Record<string, string | undefined>;
  const online =
    query.online === undefined ? undefined : query.online === 'true' || query.online === '1';
  return ok((await Rider.list(query.city, online, perPage, offset)).map((r) => r.toJSON()));
}

export async function renameStore(req: FastifyRequest) {
  const actor = requireMerchant(req, { role: 'manager' });
  const store = await Store.find((req.params as { id: string }).id);
  if (!store || store.get('merchant_id') !== actor.merchantId) throw notFound('That store');
  const name = String((req.body as { name?: string })?.name ?? '').trim();
  if (!name) throw badRequest('missing_field', 'name is required');
  await store.set('name', name).save();
  return ok(store.toJSON(), 'Store updated');
}

/** Shown in the plugin's "Track parcel" box. */
export async function track(req: FastifyRequest) {
  const order = await Order.findByCode((req.params as { code: string }).code);
  if (!order) throw notFound('That delivery');
  const { tracking_number, status, delivered_at } = order.toJSON();
  return ok({ tracking_number, status, delivered_at, timeline: await order.timeline() });
}

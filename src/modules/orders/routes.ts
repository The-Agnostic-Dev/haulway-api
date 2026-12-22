import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  merchantFilter,
  refOf,
  requireActor,
  requireMerchant,
  requireStaff,
} from '../../http/actor.js';
import { data, paged } from '../../http/reply.js';
import { CITY_SLUGS } from '../../lib/cities.js';
import { pool } from '../../lib/db.js';
import { pageQuery } from '../../lib/pagination.js';
import {
  boolQuery,
  idParam,
  latitude,
  listQuery,
  longitude,
  dayString,
  minorAmount,
  parse,
  trimmed,
} from '../../lib/validate.js';
import { withIdempotency } from '../idempotency/index.js';
import { proofsFor } from '../proofs/service.js';
import { quoteFields } from '../quotes/routes.js';
import { riderCard } from '../riders/service.js';
import { cancelOrder } from './cancel.js';
import { createOrder } from './create.js';
import { presentEvent, presentListRow, presentOrder } from './presenter.js';
import { countByStatus, findOrder, listOrders, orderEvents } from './repository.js';
import { requestReturn, requestRider, reschedulePickup, updateOrder } from './service.js';
import { ORDER_STATUSES } from './types.js';

const createBody = z.object({
  ...quoteFields,
  quote_id: z.string().optional(),
  recipient: z.object({ name: trimmed(120, 2), phone: trimmed(24, 7) }),
  dropoff: z.object({
    address: trimmed(240, 5),
    lat: latitude,
    lng: longitude,
    note: trimmed(300).nullable().optional(),
  }),
  package_note: trimmed(300).nullable().optional(),
  declared_value_minor: minorAmount.default(0),
  payment_method: z.enum(['wallet', 'card', 'invoice']).optional(),
  merchant_reference: trimmed(80).nullable().optional(),
});

const patchBody = z.object({
  recipient_name: trimmed(120, 2).optional(),
  recipient_phone: trimmed(24, 7).optional(),
  dropoff_note: trimmed(300).nullable().optional(),
  package_note: trimmed(300).nullable().optional(),
  merchant_reference: trimmed(80).nullable().optional(),
});

const timeString = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const rescheduleBody = z.object({
  pickupSlot: z.object({ date: dayString, startTime: timeString, endTime: timeString }),
});

export const listParams = pageQuery.extend({
  q: z.string().trim().max(80).optional(),
  status: listQuery.pipe(z.array(z.enum(ORDER_STATUSES))).optional(),
  store_id: z.string().optional(),
  customer_id: z.string().optional(),
  rider_id: z.string().optional(),
  merchant_id: z.string().optional(),
  city: z.enum(CITY_SLUGS).optional(),
  service: z.enum(['standard', 'same_day', 'scheduled']).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  late: boolQuery.optional(),
});

export async function orderRoutes(app: FastifyInstance) {
  app.post('/v2/orders', async (req, reply) => {
    const actor = requireMerchant(req, { scope: 'orders:write' });
    const body = parse(createBody, req.body);
    return withIdempotency(req, reply, actor.merchantId, async () => {
      const { order, checkoutUrl } = await createOrder(
        {
          merchantId: actor.merchantId,
          quoteId: body.quote_id,
          storeId: body.store_id,
          recipientName: body.recipient.name,
          recipientPhone: body.recipient.phone,
          dropoffAddress: body.dropoff.address,
          dropoff: { lat: body.dropoff.lat, lng: body.dropoff.lng },
          dropoffNote: body.dropoff.note,
          packageSize: body.package_size,
          packageNote: body.package_note,
          service: body.service,
          codMinor: body.cod_minor,
          declaredValueMinor: body.declared_value_minor,
          paymentMethod: body.payment_method,
          promoCode: body.promo_code || undefined,
          scheduledFor: body.scheduled_for,
          merchantReference: body.merchant_reference,
        },
        refOf(actor),
        'userId' in actor ? actor.userId : null,
      );
      return {
        status: 201,
        body: data({
          ...presentOrder(order),
          delivery_code: order.delivery_code,
          checkout_url: checkoutUrl,
        }),
      };
    });
  });

  app.get('/v2/orders', async (req) => {
    const query = parse(listParams, req.query);
    const { store_id, customer_id, rider_id, merchant_id, ...rest } = query;
    const page = await listOrders(pool, {
      ...rest,
      merchantId: merchantFilter(req, merchant_id),
      storeId: store_id,
      customerId: customer_id,
      riderId: rider_id,
    });
    return paged(page, presentListRow);
  });

  app.get('/v2/orders/counts', async (req) => {
    const query = parse(listParams.omit({ limit: true, cursor: true, status: true }), req.query);
    const counts = await countByStatus(pool, {
      q: query.q,
      city: query.city,
      service: query.service,
      storeId: query.store_id,
      from: query.from,
      to: query.to,
      merchantId: merchantFilter(req, query.merchant_id),
    });
    return data(counts);
  });

  app.get('/v2/orders/:id', async (req) => {
    const actor = requireActor(req);
    const order = await findOrder(pool, parse(idParam, req.params).id, merchantFilter(req));
    const [events, proofs, rider] = await Promise.all([
      orderEvents(pool, order.id),
      proofsFor(pool, order.id),
      order.rider_id ? riderCard(pool, order.rider_id) : null,
    ]);
    return data({
      ...presentOrder(order),
      merchant_id: order.merchant_id,
      delivery_code:
        actor.kind === 'staff' || actor.kind === 'merchant_user' ? order.delivery_code : undefined,
      events: events.map(presentEvent),
      proofs,
      rider,
    });
  });

  app.patch('/v2/orders/:id', async (req) => {
    const actor = requireMerchant(req, { scope: 'orders:write' });
    const order = await updateOrder(
      parse(idParam, req.params).id,
      actor.merchantId,
      parse(patchBody, req.body),
      refOf(actor),
    );
    return data(presentOrder(order));
  });

  app.post('/v2/orders/:id/reschedule', async (req) => {
    const actor = requireMerchant(req, { scope: 'orders:write' });
    const body = parse(rescheduleBody, req.body);
    return data(
      await reschedulePickup(
        parse(idParam, req.params).id,
        actor.merchantId,
        body.pickupSlot,
        refOf(actor),
      ),
    );
  });

  app.post('/v2/orders/:id/cancel', async (req) => {
    const actor = requireActor(req);
    const merchantId = merchantFilter(req);
    if (actor.kind === 'staff') requireStaff(req, 'ops', 'support');
    if (actor.kind === 'api_key') requireMerchant(req, { scope: 'orders:write' });
    const body = parse(z.object({ reason: trimmed(300, 2) }), req.body);
    const { order, feeMinor } = await cancelOrder(parse(idParam, req.params).id, refOf(actor), {
      reason: body.reason,
      merchantId,
    });
    return data({ ...presentOrder(order), cancellation_fee_minor: feeMinor });
  });

  app.post('/v2/orders/:id/request-rider', async (req, reply) => {
    const merchantId = merchantFilter(req);
    const order = await requestRider(parse(idParam, req.params).id, merchantId);
    return reply.status(202).send(data(presentOrder(order)));
  });

  app.post('/v2/ops/orders/:id/return', async (req) => {
    const actor = requireStaff(req, 'ops', 'support');
    const body = parse(z.object({ reason: trimmed(300, 2) }), req.body);
    return data(
      presentOrder(await requestReturn(parse(idParam, req.params).id, refOf(actor), body.reason)),
    );
  });
}

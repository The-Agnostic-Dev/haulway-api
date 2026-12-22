import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { merchantFilter, requireMerchant } from '../../http/actor.js';
import { data, paged } from '../../http/reply.js';
import { pool } from '../../lib/db.js';
import { notFound, unauthorized } from '../../lib/errors.js';
import { pageQuery } from '../../lib/pagination.js';
import { idParam, minorAmount, parse } from '../../lib/validate.js';
import { provider } from '../../providers/index.js';
import { withIdempotency } from '../idempotency/index.js';
import {
  getPayment,
  listPayments,
  receiveProviderEvent,
  startTopUp,
  type PaymentRow,
} from './service.js';

export const presentPayment = (p: PaymentRow) => ({
  id: p.id,
  purpose: p.purpose,
  order_id: p.order_id,
  provider: p.provider,
  currency: p.currency,
  amount_minor: p.amount_minor,
  refunded_minor: p.refunded_minor,
  status: p.status,
  checkout_url: p.status === 'pending' ? p.checkout_url : null,
  failure_reason: p.failure_reason,
  paid_at: p.paid_at,
  created_at: p.created_at,
});

export async function paymentRoutes(app: FastifyInstance) {
  app.post('/v2/payments/top-up', async (req, reply) => {
    const actor = requireMerchant(req, { role: 'staff' });
    const { amount_minor } = parse(z.object({ amount_minor: minorAmount }), req.body);
    return withIdempotency(req, reply, `topup:${actor.merchantId}`, async () => ({
      status: 201,
      body: data(presentPayment(await startTopUp(actor.merchantId, amount_minor))),
    }));
  });

  app.get('/v2/payments', async (req) => {
    const query = parse(
      pageQuery.extend({
        status: z.enum(['pending', 'succeeded', 'failed', 'cancelled']).optional(),
      }),
      req.query,
    );
    return paged(
      await listPayments(pool, { ...query, merchantId: merchantFilter(req) }),
      presentPayment,
    );
  });

  app.get('/v2/payments/:id', async (req) => {
    const actor = requireMerchant(req);
    return data(
      presentPayment(await getPayment(pool, actor.merchantId, parse(idParam, req.params).id)),
    );
  });

  app.post('/webhooks/payments/:provider', async (req, reply) => {
    const { provider: name } = parse(z.object({ provider: z.string() }), req.params);
    if (name !== 'paylink' && name !== 'mobicash') throw notFound('That provider');
    const event = provider(name).readWebhook(req.rawBody ?? Buffer.alloc(0), req.headers);
    if (!event) throw unauthorized('The signature does not match');
    await receiveProviderEvent(name, event, req.body);
    return reply.status(200).send({ received: true });
  });
}

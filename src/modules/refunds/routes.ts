import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { merchantFilter, requireStaff } from '../../http/actor.js';
import { data, paged } from '../../http/reply.js';
import { pool } from '../../lib/db.js';
import { pageQuery } from '../../lib/pagination.js';
import { idParam, minorAmount, parse, trimmed } from '../../lib/validate.js';
import { audit } from '../audit/index.js';
import { findOrder } from '../orders/repository.js';
import {
  approveRefund,
  listRefunds,
  refundableMinor,
  rejectRefund,
  requestRefund,
  type RefundRow,
} from './service.js';

const present = (
  r: RefundRow & { code?: string; merchant_name?: string; requested_by_name?: string | null },
) => ({
  id: r.id,
  order_id: r.order_id,
  code: r.code,
  merchant: { id: r.merchant_id, name: r.merchant_name },
  currency: r.currency,
  amount_minor: r.amount_minor,
  destination: r.destination,
  reason: r.reason,
  status: r.status,
  requested_by: r.requested_by_name,
  approved_at: r.approved_at,
  completed_at: r.completed_at,
  created_at: r.created_at,
});

export async function refundRoutes(app: FastifyInstance) {
  app.get('/v2/refunds', async (req) => {
    const query = parse(
      pageQuery.extend({
        status: z
          .enum(['requested', 'approved', 'processing', 'completed', 'rejected', 'failed'])
          .optional(),
        merchant_id: z.string().optional(),
      }),
      req.query,
    );
    const { merchant_id, ...rest } = query;
    return paged(
      await listRefunds(pool, { ...rest, merchantId: merchantFilter(req, merchant_id) }),
      present,
    );
  });

  app.get('/v2/ops/orders/:id/refundable', async (req) => {
    requireStaff(req);
    const order = await findOrder(pool, parse(idParam, req.params).id);
    return data({ currency: order.currency, refundable_minor: await refundableMinor(pool, order) });
  });

  app.post('/v2/ops/refunds', async (req, reply) => {
    const actor = requireStaff(req, 'support', 'finance', 'ops');
    const body = parse(
      z.object({
        order_id: z.string(),
        amount_minor: minorAmount.min(1),
        destination: z.enum(['wallet', 'source']).default('wallet'),
        reason: trimmed(300, 3),
      }),
      req.body,
    );
    const refund = await requestRefund({
      orderId: body.order_id,
      amountMinor: body.amount_minor,
      destination: body.destination,
      reason: body.reason,
      requestedBy: actor.userId,
    });
    await audit(pool, actor, {
      action: 'refund.requested',
      entityType: 'order',
      entityId: body.order_id,
      after: { refund: refund.id, amount_minor: refund.amount_minor },
    });
    return reply.status(201).send(data(present(refund)));
  });

  app.post('/v2/ops/refunds/:id/approve', async (req) => {
    const actor = requireStaff(req, 'support', 'finance');
    const refund = await approveRefund(parse(idParam, req.params).id, actor);
    await audit(pool, actor, {
      action: 'refund.approved',
      entityType: 'order',
      entityId: refund.order_id ?? refund.id,
    });
    return data(present(refund));
  });

  app.post('/v2/ops/refunds/:id/reject', async (req) => {
    const actor = requireStaff(req, 'support', 'finance');
    const refund = await rejectRefund(parse(idParam, req.params).id, actor.userId);
    await audit(pool, actor, {
      action: 'refund.rejected',
      entityType: 'order',
      entityId: refund.order_id ?? refund.id,
    });
    return data(present(refund));
  });
}

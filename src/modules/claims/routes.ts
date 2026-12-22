import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { merchantFilter, requireMerchant, requireStaff } from '../../http/actor.js';
import { data, paged } from '../../http/reply.js';
import { pool } from '../../lib/db.js';
import { pageQuery } from '../../lib/pagination.js';
import { idParam, minorAmount, parse, trimmed } from '../../lib/validate.js';
import { audit } from '../audit/index.js';
import { decideClaim, listClaims, submitClaim, type ClaimRow } from './service.js';

const present = (
  c: ClaimRow & { code?: string; merchant_name?: string; declared_value_minor?: number },
) => ({
  id: c.id,
  order: { id: c.order_id, code: c.code },
  merchant: { id: c.merchant_id, name: c.merchant_name },
  kind: c.kind,
  description: c.description,
  currency: c.currency,
  claimed_minor: c.claimed_minor,
  approved_minor: c.approved_minor,
  declared_value_minor: c.declared_value_minor,
  status: c.status,
  decision_note: c.decision_note,
  decided_at: c.decided_at,
  created_at: c.created_at,
});

export async function claimRoutes(app: FastifyInstance) {
  app.get('/v2/claims', async (req) => {
    const query = parse(
      pageQuery.extend({
        status: z.enum(['submitted', 'approved', 'rejected', 'paid']).optional(),
      }),
      req.query,
    );
    return paged(await listClaims(pool, { ...query, merchantId: merchantFilter(req) }), present);
  });

  app.post('/v2/claims', async (req, reply) => {
    const actor = requireMerchant(req, { role: 'staff' });
    const body = parse(
      z.object({
        order_id: z.string(),
        kind: z.enum(['lost', 'damaged', 'missing_items']),
        description: trimmed(2_000, 10),
        claimed_minor: minorAmount.min(1),
      }),
      req.body,
    );
    const claim = await submitClaim({
      merchantId: actor.merchantId,
      orderId: body.order_id,
      kind: body.kind,
      description: body.description,
      claimedMinor: body.claimed_minor,
    });
    return reply.status(201).send(data(present(claim)));
  });

  app.post('/v2/ops/claims/:id/decide', async (req) => {
    const actor = requireStaff(req, 'support', 'finance');
    const { id } = parse(idParam, req.params);
    const body = parse(
      z.object({
        approve: z.boolean(),
        amount_minor: minorAmount.min(1).optional(),
        note: trimmed(500).nullable().optional(),
      }),
      req.body,
    );
    const claim = await decideClaim(id, {
      approve: body.approve,
      amountMinor: body.amount_minor,
      note: body.note,
      by: actor.userId,
    });
    await audit(pool, actor, {
      action: body.approve ? 'claim.approved' : 'claim.rejected',
      entityType: 'order',
      entityId: claim.order_id,
      after: { claim: id, amount_minor: claim.approved_minor },
    });
    return data(present(claim));
  });
}

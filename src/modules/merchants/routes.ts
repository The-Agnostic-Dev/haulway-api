import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireActor, requireMerchant, requireStaff } from '../../http/actor.js';
import { data, paged } from '../../http/reply.js';
import { CITY_SLUGS } from '../../lib/cities.js';
import { pool, tx } from '../../lib/db.js';
import { badRequest, forbidden } from '../../lib/errors.js';
import { pageQuery } from '../../lib/pagination.js';
import { normalisePhone } from '../../lib/phone.js';
import { idParam, minorAmount, parse, trimmed } from '../../lib/validate.js';
import { audit, auditTrail } from '../audit/index.js';
import { email } from '../auth/schema.js';
import {
  changeRole,
  inviteMember,
  listInvites,
  listMembers,
  removeMember,
  revokeInvite,
} from './members.js';
import {
  getMerchant,
  listMerchants,
  setBilling,
  setMerchantStatus,
  settingsOf,
  updateMerchant,
  type MerchantRow,
} from './service.js';

const role = z.enum(['owner', 'manager', 'staff']);

const patchBody = z.object({
  name: trimmed(120, 2).optional(),
  contact_email: email.optional(),
  contact_phone: trimmed(24, 7).optional(),
  vat_number: trimmed(30).nullable().optional(),
  locale: z.enum(['en', 'fr', 'sw']).optional(),
  settings: z
    .object({
      auto_dispatch: z.boolean(),
      low_balance_minor: minorAmount,
      return_policy: z.enum(['return', 'hold_at_hub']),
      sms_recipient: z.boolean(),
      default_package_size: z.enum(['small', 'medium', 'large']),
      payout_schedule: z.enum(['daily', 'weekly']),
    })
    .partial()
    .optional(),
});

const listParams = pageQuery.extend({
  q: z.string().trim().optional(),
  city: z.enum(CITY_SLUGS).optional(),
  status: z.enum(['pending', 'active', 'suspended']).optional(),
});

export const presentMerchant = (m: MerchantRow) => ({
  id: m.id,
  name: m.name,
  slug: m.slug,
  contact_email: m.contact_email,
  contact_phone: m.contact_phone,
  city: m.city,
  currency: m.currency,
  status: m.status,
  billing_mode: m.billing_mode,
  credit_limit_minor: m.credit_limit_minor,
  vat_number: m.vat_number,
  locale: m.locale,
  settings: settingsOf(m),
  approved_at: m.approved_at,
  created_at: m.created_at,
});

export async function merchantRoutes(app: FastifyInstance) {
  app.get('/v2/merchant', async (req) => {
    const actor = requireMerchant(req);
    return data(presentMerchant(await getMerchant(pool, actor.merchantId)));
  });

  app.patch('/v2/merchant', async (req) => {
    const actor = requireMerchant(req, { role: 'manager' });
    const body = parse(patchBody, req.body);
    const merchant = await tx(async (db) => {
      const before = await getMerchant(db, actor.merchantId);
      if (body.contact_phone) {
        const phone = normalisePhone(body.contact_phone, before.city);
        if (!phone) throw badRequest('invalid_phone', 'Enter a mobile number in your city');
        body.contact_phone = phone;
      }
      const after = await updateMerchant(db, actor.merchantId, body);
      await audit(db, actor, {
        action: 'merchant.updated',
        entityType: 'merchant',
        entityId: after.id,
        before: presentMerchant(before),
        after: presentMerchant(after),
        ip: req.ip,
      });
      return after;
    });
    return data(presentMerchant(merchant));
  });

  app.get('/v2/merchant/members', async (req) => {
    const actor = requireMerchant(req);
    const [members, invites] = await Promise.all([
      listMembers(pool, actor.merchantId),
      listInvites(pool, actor.merchantId),
    ]);
    return data({ members, invites });
  });

  app.post('/v2/merchant/invites', async (req, reply) => {
    const actor = requireMerchant(req, { role: 'owner' });
    if (actor.kind !== 'merchant_user') throw forbidden();
    const body = parse(z.object({ email, role }), req.body);
    const invite = await inviteMember({
      merchantId: actor.merchantId,
      email: body.email,
      role: body.role,
      invitedBy: actor.userId,
    });
    return reply.status(201).send(data(invite));
  });

  app.delete('/v2/merchant/invites/:id', async (req, reply) => {
    const actor = requireMerchant(req, { role: 'owner' });
    await revokeInvite(pool, actor.merchantId, parse(idParam, req.params).id);
    return reply.status(204).send();
  });

  app.patch('/v2/merchant/members/:id', async (req) => {
    const actor = requireMerchant(req, { role: 'owner' });
    const { id } = parse(idParam, req.params);
    const body = parse(z.object({ role }), req.body);
    await changeRole(actor.merchantId, id, body.role);
    return data({ user_id: id, role: body.role });
  });

  app.delete('/v2/merchant/members/:id', async (req, reply) => {
    const actor = requireMerchant(req, { role: 'owner' });
    await removeMember(actor.merchantId, parse(idParam, req.params).id);
    return reply.status(204).send();
  });

  app.get('/v2/ops/merchants', async (req) => {
    requireStaff(req);
    const page = await listMerchants(pool, parse(listParams, req.query));
    return paged(page, (m) => ({ ...presentMerchant(m), orders_30d: m.orders_30d }));
  });

  app.get('/v2/ops/merchants/:id', async (req) => {
    requireStaff(req);
    const { id } = parse(idParam, req.params);
    const [merchant, members, trail] = await Promise.all([
      getMerchant(pool, id),
      listMembers(pool, id),
      auditTrail(pool, 'merchant', id, 50),
    ]);
    return data({ ...presentMerchant(merchant), members, audit: trail });
  });

  app.post('/v2/ops/merchants/:id/status', async (req) => {
    const actor = requireStaff(req, 'ops');
    const { id } = parse(idParam, req.params);
    const body = parse(
      z.object({ status: z.enum(['active', 'suspended']), reason: trimmed(300).optional() }),
      req.body,
    );
    if (body.status === 'suspended' && !body.reason) {
      throw badRequest('reason_needed', 'Say why this merchant is being suspended');
    }
    const merchant = await tx(async (db) => {
      const before = await getMerchant(db, id);
      const after = await setMerchantStatus(db, id, body.status);
      await audit(db, requireActor(req), {
        action: `merchant.${body.status}`,
        entityType: 'merchant',
        entityId: id,
        before: { status: before.status },
        after: { status: after.status, reason: body.reason, by: actor.userId },
      });
      return after;
    });
    return data(presentMerchant(merchant));
  });

  app.put('/v2/ops/merchants/:id/billing', async (req) => {
    const actor = requireStaff(req, 'finance');
    const { id } = parse(idParam, req.params);
    const body = parse(
      z.object({ billing_mode: z.enum(['prepaid', 'invoice']), credit_limit_minor: minorAmount }),
      req.body,
    );
    const merchant = await tx(async (db) => {
      const before = await getMerchant(db, id);
      const after = await setBilling(db, id, body);
      await audit(db, actor, {
        action: 'merchant.billing_changed',
        entityType: 'merchant',
        entityId: id,
        before: {
          billing_mode: before.billing_mode,
          credit_limit_minor: before.credit_limit_minor,
        },
        after: body,
      });
      return after;
    });
    return data(presentMerchant(merchant));
  });
}

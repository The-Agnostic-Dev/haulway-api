import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireActor, requireMerchant, requireStaff } from '../../http/actor.js';
import { data } from '../../http/reply.js';
import { cityOf } from '../../lib/cities.js';
import { pool } from '../../lib/db.js';
import { forbidden } from '../../lib/errors.js';
import type { Currency } from '../../lib/money.js';
import { idParam, parse, trimmed } from '../../lib/validate.js';
import { audit } from '../audit/index.js';
import { getMerchant } from '../merchants/service.js';
import { getRider } from '../riders/service.js';
import { listBanks } from './banks.js';
import {
  addAccount,
  listAccounts,
  makePrimary,
  removeAccount,
  unverifiedAccounts,
  verifyAccount,
  type BankAccountRow,
} from './service.js';

const present = (a: BankAccountRow) => ({
  id: a.id,
  currency: a.currency,
  bank_code: a.bank_code,
  bank_name: a.bank_name,
  account_last4: a.account_number.slice(-4),
  account_name: a.account_name,
  verified: a.verified_at !== null,
  is_primary: a.is_primary,
});

/** Bank details of the signed in merchant (owners only) or rider. */
async function ownerOf(req: FastifyRequest, write = false) {
  const actor = requireActor(req);
  if (actor.kind === 'rider') {
    const rider = await getRider(pool, actor.riderId);
    return {
      type: 'rider' as const,
      id: rider.id,
      name: rider.full_name,
      currency: cityOf(rider.city).currency,
    };
  }
  if (actor.kind === 'merchant_user') {
    requireMerchant(req, { role: write ? 'owner' : 'manager' });
    const merchant = await getMerchant(pool, actor.merchantId);
    return {
      type: 'merchant' as const,
      id: merchant.id,
      name: merchant.name,
      currency: merchant.currency,
    };
  }
  throw forbidden();
}

export async function bankAccountRoutes(app: FastifyInstance) {
  app.get('/v2/banks', async (req) => {
    const { currency } = parse(z.object({ currency: z.enum(['NGN', 'GHS', 'KES']) }), req.query);
    return data(listBanks(currency as Currency));
  });

  app.get('/v2/bank-accounts', async (req) => {
    const owner = await ownerOf(req);
    return data((await listAccounts(pool, owner.type, owner.id)).map(present));
  });

  app.post('/v2/bank-accounts', async (req, reply) => {
    const owner = await ownerOf(req, true);
    const body = parse(
      z.object({
        bank_code: trimmed(12),
        account_number: trimmed(24, 6),
        account_name: trimmed(120, 2),
      }),
      req.body,
    );
    const account = await addAccount(owner, owner.currency, body);
    await audit(pool, req.actor!, {
      action: 'bank_account.added',
      entityType: owner.type,
      entityId: owner.id,
      after: present(account),
    });
    return reply.status(201).send(data(present(account)));
  });

  app.post('/v2/bank-accounts/:id/primary', async (req) => {
    const owner = await ownerOf(req, true);
    const account = await makePrimary(owner, parse(idParam, req.params).id);
    await audit(pool, req.actor!, {
      action: 'bank_account.made_primary',
      entityType: owner.type,
      entityId: owner.id,
      after: present(account),
    });
    return data(present(account));
  });

  app.delete('/v2/bank-accounts/:id', async (req, reply) => {
    await removeAccount(await ownerOf(req, true), parse(idParam, req.params).id);
    return reply.status(204).send();
  });

  app.get('/v2/ops/bank-accounts/unverified', async (req) => {
    requireStaff(req);
    return data(
      (await unverifiedAccounts(pool)).map((a) => ({
        ...present(a),
        owner: { type: a.owner_type, id: a.owner_id, name: a.owner_name },
      })),
    );
  });

  app.post('/v2/ops/bank-accounts/:id/verify', async (req) => {
    const actor = requireStaff(req, 'finance');
    const account = await verifyAccount(pool, parse(idParam, req.params).id);
    await audit(pool, actor, {
      action: 'bank_account.verified',
      entityType: account.owner_type,
      entityId: account.owner_id,
      after: present(account),
    });
    return data(present(account));
  });
}

import type { FastifyReply, FastifyRequest } from 'fastify';
import { requireMerchant } from '../../http/actor.js';
import { pool } from '../../lib/db.js';
import { badRequest } from '../../lib/errors.js';
import { fromMajor, toMajorString } from '../../lib/money.js';
import { startTopUp } from '../../modules/payments/service.js';
import { getMerchant } from '../../modules/merchants/service.js';
import { legacyBalance, syncLegacyWallet } from '../wallet-sync.js';
import { listOf, ok, pageOf } from '../respond.js';

export async function balance(req: FastifyRequest) {
  const actor = requireMerchant(req, { scope: 'wallet:read' });
  const merchant = await getMerchant(pool, actor.merchantId);
  let row = await legacyBalance(pool, merchant.id);
  if (!row) {
    await syncLegacyWallet(pool, merchant.id);
    row = await legacyBalance(pool, merchant.id);
  }
  return ok({ balance: row!.balance, currency: merchant.currency, updated_at: row!.updated_at });
}

const LABELS: Record<string, string> = {
  topup: 'credit',
  delivery_fee: 'debit',
  waiting_fee: 'debit',
};

export async function transactions(req: FastifyRequest) {
  const actor = requireMerchant(req, { scope: 'wallet:read' });
  const { page, perPage, offset } = pageOf(req);
  const from = `FROM ledger_entries e JOIN ledger_journals j ON j.id = e.journal_id JOIN wallets w ON w.id = e.wallet_id
                WHERE w.owner_type = 'merchant' AND w.owner_id = $1 AND w.kind = 'main'`;
  const [{ rows }, total] = await Promise.all([
    pool.query(
      `SELECT e.id, e.amount_minor, e.balance_after_minor, j.kind, j.description, e.created_at ${from}
        ORDER BY e.id DESC LIMIT $2 OFFSET $3`,
      [actor.merchantId, perPage, offset],
    ),
    pool.query(`SELECT count(*)::int AS count ${from}`, [actor.merchantId]),
  ]);
  return listOf(
    rows.map((row) => ({
      id: String(row.id),
      type: LABELS[row.kind] ?? (row.amount_minor < 0 ? 'debit' : 'credit'),
      amount: toMajorString(Math.abs(row.amount_minor)),
      balance: toMajorString(row.balance_after_minor),
      narration: row.description,
      date: row.created_at,
    })),
    total.rows[0].count,
    page,
    perPage,
  );
}

export async function fund(req: FastifyRequest, reply: FastifyReply) {
  const actor = requireMerchant(req, { role: 'staff' });
  let amountMinor: number;
  try {
    amountMinor = fromMajor((req.body as { amount?: string })?.amount ?? '');
  } catch {
    throw badRequest('invalid_amount', 'amount is not a valid amount');
  }
  const payment = await startTopUp(actor.merchantId, amountMinor);
  return reply.status(201).send(ok({ reference: payment.id, payment_url: payment.checkout_url }));
}

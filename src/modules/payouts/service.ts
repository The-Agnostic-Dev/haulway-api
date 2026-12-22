import { many, one, Where, type Db } from '../../lib/db.js';
import { notFound } from '../../lib/errors.js';
import type { Currency } from '../../lib/money.js';
import { cursorCondition, cursorOrder, decodeCursor, toPage } from '../../lib/pagination.js';

export type PayoutStatus =
  'pending' | 'processing' | 'sent' | 'paid' | 'failed' | 'reversed' | 'held';

export interface PayoutRow {
  id: string;
  payee_type: 'merchant' | 'rider';
  payee_id: string;
  currency: Currency;
  gross_minor: number;
  fee_minor: number;
  net_minor: number;
  status: PayoutStatus;
  provider: string | null;
  provider_ref: string | null;
  bank_name: string | null;
  account_last4: string | null;
  failure_reason: string | null;
  business_date: string;
  last_sequence: number;
  paid_at: Date | null;
  created_at: Date;
}

export const presentPayout = (p: PayoutRow & { payee_name?: string }) => ({
  id: p.id,
  payee: { type: p.payee_type, id: p.payee_id, name: p.payee_name },
  currency: p.currency,
  gross_minor: p.gross_minor,
  fee_minor: p.fee_minor,
  net_minor: p.net_minor,
  status: p.status,
  bank_name: p.bank_name,
  account_last4: p.account_last4,
  failure_reason: p.failure_reason,
  business_date: p.business_date,
  paid_at: p.paid_at,
  created_at: p.created_at,
});

export async function listPayouts(
  db: Db,
  query: {
    payeeType?: 'merchant' | 'rider';
    payeeId?: string;
    status?: string;
    currency?: string;
    limit: number;
    cursor?: string;
  },
) {
  const where = new Where()
    .addIf(query.payeeType, 'p.payee_type = ?', query.payeeType)
    .addIf(query.payeeId, 'p.payee_id = ?', query.payeeId)
    .addIf(query.status, 'p.status = ?', query.status)
    .addIf(query.currency, 'p.currency = ?', query.currency);
  const cursor = decodeCursor(query.cursor);
  if (cursor) where.add(cursorCondition('p'), cursor.at, cursor.id);
  const rows = await many<PayoutRow & { payee_name: string }>(
    db,
    `SELECT p.*, COALESCE(m.name, u.full_name) AS payee_name FROM payouts p
       LEFT JOIN merchants m ON p.payee_type = 'merchant' AND m.id = p.payee_id
       LEFT JOIN riders r ON p.payee_type = 'rider' AND r.id = p.payee_id LEFT JOIN users u ON u.id = r.user_id
       ${where.sql} ${cursorOrder('p')} LIMIT ${where.param(query.limit + 1)}`,
    where.params,
  );
  return toPage(rows, query.limit);
}

export async function getPayout(
  db: Db,
  id: string,
  owner?: { type: 'merchant' | 'rider'; id: string },
): Promise<PayoutRow> {
  const payout = await one<PayoutRow>(
    db,
    `SELECT * FROM payouts WHERE id = $1 AND ($2::text IS NULL OR (payee_type = $2 AND payee_id = $3))`,
    [id, owner?.type ?? null, owner?.id ?? null],
  );
  if (!payout) throw notFound('That payout');
  return payout;
}

export const payoutLines = (db: Db, payoutId: string) =>
  many(
    db,
    `SELECT l.id, l.kind, l.amount_minor, l.business_date, o.code, o.recipient_name, o.delivered_at
       FROM settlement_lines l LEFT JOIN orders o ON o.id = l.order_id
      WHERE l.payout_id = $1 ORDER BY l.business_date, l.id`,
    [payoutId],
  );

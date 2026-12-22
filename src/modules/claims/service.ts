import { many, one, tx, Where, type Db } from '../../lib/db.js';
import { badRequest, conflict, isUniqueViolation, notFound } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import type { Currency } from '../../lib/money.js';
import { cursorCondition, cursorOrder, decodeCursor, toPage } from '../../lib/pagination.js';
import { publish } from '../events/bus.js';
import { postJournal } from '../ledger/journal.js';
import { merchantMain, platform } from '../ledger/wallets.js';
import { lockOrder } from '../orders/repository.js';

export type ClaimKind = 'lost' | 'damaged' | 'missing_items';

export interface ClaimRow {
  id: string;
  order_id: string;
  merchant_id: string;
  kind: ClaimKind;
  description: string;
  currency: Currency;
  claimed_minor: number;
  approved_minor: number | null;
  status: 'submitted' | 'approved' | 'rejected' | 'paid';
  decided_by: string | null;
  decided_at: Date | null;
  decision_note: string | null;
  paid_at: Date | null;
  created_at: Date;
}

/** Without a declared value we cover this much. With one, up to the value, at most the ceiling. */
export const BASIC_COVER_MINOR: Record<Currency, number> = {
  NGN: 2_000_000,
  GHS: 25_000,
  KES: 350_000,
};
export const COVER_CEILING_MINOR: Record<Currency, number> = {
  NGN: 50_000_000,
  GHS: 600_000,
  KES: 8_500_000,
};
const CLAIM_WINDOW_DAYS = 14;

export function coverFor(order: { currency: Currency; declared_value_minor: number }): number {
  if (order.declared_value_minor <= 0) return BASIC_COVER_MINOR[order.currency];
  return Math.min(order.declared_value_minor, COVER_CEILING_MINOR[order.currency]);
}

export async function submitClaim(input: {
  merchantId: string;
  orderId: string;
  kind: ClaimKind;
  description: string;
  claimedMinor: number;
}): Promise<ClaimRow> {
  return tx(async (db) => {
    const order = await lockOrder(db, input.orderId);
    if (order.merchant_id !== input.merchantId) throw notFound('That delivery');
    if (!order.picked_up_at) throw conflict('never_picked_up', 'We never had this parcel');
    const since = order.delivered_at ?? order.returned_at ?? order.picked_up_at;
    if (Date.now() - since.getTime() > CLAIM_WINDOW_DAYS * 86_400_000) {
      throw conflict('claim_window_closed', 'Claims close 14 days after delivery');
    }
    if (input.kind === 'lost' && order.status === 'delivered') {
      throw conflict(
        'was_delivered',
        'This parcel was delivered. Contact support if that is wrong',
      );
    }
    const cover = coverFor(order);
    if (input.claimedMinor > cover) {
      throw badRequest('above_cover', 'This is more than the parcel is covered for', {
        cover_minor: cover,
      });
    }
    try {
      return (await one<ClaimRow>(
        db,
        `INSERT INTO claims (id, order_id, merchant_id, kind, description, currency, claimed_minor)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
        [
          newId('clm'),
          order.id,
          order.merchant_id,
          input.kind,
          input.description,
          order.currency,
          input.claimedMinor,
        ],
      ))!;
    } catch (error) {
      if (isUniqueViolation(error))
        throw conflict('claim_exists', 'You have already claimed for this');
      throw error;
    }
  });
}

/** Money goes to the wallet at once. The platform pays from its claims account. */
export async function decideClaim(
  id: string,
  input: { approve: boolean; amountMinor?: number; note?: string | null; by: string },
): Promise<ClaimRow> {
  return tx(async (db) => {
    const claim = await one<ClaimRow & { code: string }>(
      db,
      'SELECT c.*, o.code FROM claims c JOIN orders o ON o.id = c.order_id WHERE c.id = $1 FOR UPDATE OF c',
      [id],
    );
    if (!claim) throw notFound('That claim');
    if (claim.status !== 'submitted')
      throw conflict('already_decided', 'This claim was already decided');
    if (!input.approve && !input.note) throw badRequest('note_needed', 'Tell the merchant why');
    const amount = input.approve ? (input.amountMinor ?? claim.claimed_minor) : 0;
    if (amount > claim.claimed_minor) throw badRequest('too_much', 'This is more than was claimed');
    if (input.approve && amount > 0) {
      await postJournal(db, {
        kind: 'claim',
        reference: claim.id,
        description: `Claim for ${claim.code}`,
        orderId: claim.order_id,
        createdBy: input.by,
        movements: [
          { wallet: merchantMain(claim.merchant_id, claim.currency), amountMinor: amount },
          { wallet: platform('claims', claim.currency), amountMinor: -amount },
        ],
      });
    }
    const decided = (await one<ClaimRow>(
      db,
      `UPDATE claims SET status = $2, approved_minor = $3, decided_by = $4, decided_at = now(), decision_note = $5,
              paid_at = CASE WHEN $2 = 'paid' THEN now() END WHERE id = $1 RETURNING *`,
      [
        id,
        input.approve ? 'paid' : 'rejected',
        input.approve ? amount : null,
        input.by,
        input.note ?? null,
      ],
    ))!;
    await publish(db, 'claim.decided', {
      merchantId: claim.merchant_id,
      orderId: claim.order_id,
      data: {
        claim_id: id,
        code: claim.code,
        approved: input.approve,
        amount_minor: amount,
        currency: claim.currency,
        note: input.note ?? null,
      },
    });
    return decided;
  });
}

export async function listClaims(
  db: Db,
  query: { merchantId: string | null; status?: string; limit: number; cursor?: string },
) {
  const where = new Where()
    .addIf(query.merchantId, 'c.merchant_id = ?', query.merchantId)
    .addIf(query.status, 'c.status = ?', query.status);
  const cursor = decodeCursor(query.cursor);
  if (cursor) where.add(cursorCondition('c'), cursor.at, cursor.id);
  const rows = await many<
    ClaimRow & { code: string; merchant_name: string; declared_value_minor: number }
  >(
    db,
    `SELECT c.*, o.code, o.declared_value_minor, m.name AS merchant_name FROM claims c
       JOIN orders o ON o.id = c.order_id JOIN merchants m ON m.id = c.merchant_id
       ${where.sql} ${cursorOrder('c')} LIMIT ${where.param(query.limit + 1)}`,
    where.params,
  );
  return toPage(rows, query.limit);
}

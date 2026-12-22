import type pg from 'pg';
import { many, one, tx, Where, type Db } from '../../lib/db.js';
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { logger } from '../../lib/logger.js';
import type { Currency } from '../../lib/money.js';
import { cursorCondition, cursorOrder, decodeCursor, toPage } from '../../lib/pagination.js';
import { provider } from '../../providers/index.js';
import type { ProviderStatus } from '../../providers/types.js';
import { publish } from '../events/bus.js';
import { enqueue } from '../jobs/queue.js';
import { postJournal } from '../ledger/journal.js';
import { merchantMain, platform } from '../ledger/wallets.js';
import { splitVat } from '../orders/charges.js';
import { lockOrder } from '../orders/repository.js';
import type { OrderRow } from '../orders/types.js';
import type { PaymentRow } from '../payments/service.js';

export interface RefundRow {
  id: string;
  order_id: string | null;
  payment_id: string | null;
  merchant_id: string;
  currency: Currency;
  amount_minor: number;
  destination: 'wallet' | 'source';
  reason: string;
  status: 'requested' | 'approved' | 'processing' | 'completed' | 'rejected' | 'failed';
  requested_by: string | null;
  approved_by: string | null;
  approved_at: Date | null;
  completed_at: Date | null;
  created_at: Date;
}

/** Support can approve up to this alone. Larger refunds need finance. */
export const SUPPORT_LIMIT_MINOR: Record<Currency, number> = {
  NGN: 1_000_000,
  GHS: 12_000,
  KES: 170_000,
};

const OPEN = ['requested', 'approved', 'processing', 'completed'];

/** What a merchant paid for a delivery and has not been given back or promised yet. */
export async function refundableMinor(db: Db, order: OrderRow): Promise<number> {
  const paid = await one<{ total: number }>(
    db,
    `SELECT COALESCE(-sum(e.amount_minor), 0)::bigint AS total
       FROM ledger_entries e JOIN ledger_journals j ON j.id = e.journal_id JOIN wallets w ON w.id = e.wallet_id
      WHERE j.order_id = $1 AND j.kind IN ('delivery_fee', 'waiting_fee')
        AND w.owner_type = 'merchant' AND w.kind = 'main'`,
    [order.id],
  );
  const taken = await one<{ total: number }>(
    db,
    `SELECT COALESCE(sum(amount_minor), 0)::bigint AS total FROM refunds WHERE order_id = $1 AND status = ANY($2)`,
    [order.id, OPEN],
  );
  return Math.max(0, paid!.total - taken!.total);
}

export async function requestRefund(input: {
  orderId: string;
  amountMinor: number;
  destination: 'wallet' | 'source';
  reason: string;
  requestedBy: string;
}): Promise<RefundRow> {
  return tx(async (db) => {
    const order = await lockOrder(db, input.orderId);
    const refundable = await refundableMinor(db, order);
    if (input.amountMinor > refundable) {
      logger.warn(
        { orderId: order.id, amountMinor: input.amountMinor, refundable },
        'refund request exceeds the amount paid',
      );
      throw badRequest('too_much', 'This is more than was paid', { refundable_minor: refundable });
    }
    if (refundable === 0) throw conflict('nothing_to_refund', 'There is nothing left to refund');
    let paymentId: string | null = null;
    if (input.destination === 'source') {
      const payment = await one<{ id: string }>(
        db,
        `SELECT id FROM payments WHERE order_id = $1 AND status = 'succeeded'`,
        [order.id],
      );
      if (!payment) throw badRequest('not_paid_by_card', 'This delivery was paid from the wallet');
      paymentId = payment.id;
    }
    return (await one<RefundRow>(
      db,
      `INSERT INTO refunds (id, order_id, payment_id, merchant_id, currency, amount_minor, destination, reason, requested_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
      [
        newId('ref'),
        order.id,
        paymentId,
        order.merchant_id,
        order.currency,
        input.amountMinor,
        input.destination,
        input.reason,
        input.requestedBy,
      ],
    ))!;
  });
}

async function lockRefund(db: pg.PoolClient, id: string): Promise<RefundRow> {
  const refund = await one<RefundRow>(db, 'SELECT * FROM refunds WHERE id = $1 FOR UPDATE', [id]);
  if (!refund) throw notFound('That refund');
  return refund;
}

export async function approveRefund(
  id: string,
  approver: { userId: string; role: string },
): Promise<RefundRow> {
  return tx(async (db) => {
    const refund = await lockRefund(db, id);
    if (refund.status !== 'requested')
      throw conflict('already_decided', 'This refund was already decided');
    if (approver.role === 'support') {
      if (refund.amount_minor > SUPPORT_LIMIT_MINOR[refund.currency]) {
        throw forbidden('Finance has to approve a refund this large');
      }
      if (refund.requested_by === approver.userId) {
        throw forbidden('Someone else has to approve a refund you asked for');
      }
    }
    await db.query(
      `UPDATE refunds SET status = 'approved', approved_by = $2, approved_at = now() WHERE id = $1`,
      [id, approver.userId],
    );
    if (refund.destination === 'source') {
      await enqueue(db, 'refund.send', { refundId: id }, { dedupeKey: id });
      return { ...refund, status: 'approved', approved_by: approver.userId };
    }
    return completeRefund(db, refund);
  });
}

export async function rejectRefund(id: string, approverId: string): Promise<RefundRow> {
  return tx(async (db) => {
    const refund = await lockRefund(db, id);
    if (refund.status !== 'requested')
      throw conflict('already_decided', 'This refund was already decided');
    return (await one<RefundRow>(
      db,
      `UPDATE refunds SET status = 'rejected', approved_by = $2, approved_at = now() WHERE id = $1 RETURNING *`,
      [id, approverId],
    ))!;
  });
}

/** Gives the fee back. To the wallet it can be spent again; to the card it leaves Haulway. */
async function completeRefund(db: pg.PoolClient, refund: RefundRow): Promise<RefundRow> {
  const order = await lockOrder(db, refund.order_id!);
  const { netMinor, vatMinor } = splitVat(refund.amount_minor, order.city);
  await postJournal(db, {
    kind: refund.destination === 'wallet' ? 'delivery_fee_refund' : 'card_refund',
    reference: refund.id,
    description: `Refund for ${order.code}`,
    orderId: order.id,
    createdBy: refund.approved_by,
    movements: [
      {
        wallet:
          refund.destination === 'wallet'
            ? merchantMain(refund.merchant_id, refund.currency)
            : platform('provider', refund.currency),
        amountMinor: refund.amount_minor,
      },
      { wallet: platform('revenue', refund.currency), amountMinor: -netMinor },
      { wallet: platform('vat', refund.currency), amountMinor: -vatMinor },
    ],
  });
  if (refund.payment_id) {
    await db.query(
      'UPDATE payments SET refunded_minor = refunded_minor + $2, updated_at = now() WHERE id = $1',
      [refund.payment_id, refund.amount_minor],
    );
  }
  const done = await one<RefundRow>(
    db,
    `UPDATE refunds SET status = 'completed', completed_at = now() WHERE id = $1 RETURNING *`,
    [refund.id],
  );
  await publish(db, 'refund.completed', {
    merchantId: refund.merchant_id,
    orderId: order.id,
    data: {
      refund_id: refund.id,
      code: order.code,
      amount_minor: refund.amount_minor,
      currency: refund.currency,
      destination: refund.destination,
    },
  });
  return done!;
}

/** Job: sends a refund back to the card. The provider call is keyed by the refund id. */
export async function sendRefund(refundId: string) {
  const claimed = await tx(async (db) => {
    const refund = await lockRefund(db, refundId);
    if (!['approved', 'processing'].includes(refund.status)) return null;
    await db.query(`UPDATE refunds SET status = 'processing' WHERE id = $1`, [refundId]);
    const payment = await one<PaymentRow>(db, 'SELECT * FROM payments WHERE id = $1', [
      refund.payment_id,
    ]);
    return { refund, payment: payment! };
  });
  if (!claimed) return;
  const { refund, payment } = claimed;
  const result = await provider(payment.provider).refund({
    providerRef: payment.provider_ref!,
    refundRef: refund.id,
    amountMinor: refund.amount_minor,
    currency: refund.currency,
  });
  if (result.status !== 'pending') await applyRefundResult(refund.id, result.status);
}

export async function applyRefundResult(refundId: string, status: ProviderStatus) {
  await tx(async (db) => {
    const refund = await lockRefund(db, refundId);
    if (refund.status !== 'processing' || status === 'pending') return;
    if (status === 'succeeded') await completeRefund(db, refund);
    else await db.query(`UPDATE refunds SET status = 'failed' WHERE id = $1`, [refundId]);
  });
}

export async function listRefunds(
  db: Db,
  query: { merchantId: string | null; status?: string; limit: number; cursor?: string },
) {
  const where = new Where()
    .addIf(query.merchantId, 'f.merchant_id = ?', query.merchantId)
    .addIf(query.status, 'f.status = ?', query.status);
  const cursor = decodeCursor(query.cursor);
  if (cursor) where.add(cursorCondition('f'), cursor.at, cursor.id);
  const rows = await many<
    RefundRow & { code: string; merchant_name: string; requested_by_name: string | null }
  >(
    db,
    `SELECT f.*, o.code, m.name AS merchant_name, u.full_name AS requested_by_name
       FROM refunds f JOIN merchants m ON m.id = f.merchant_id LEFT JOIN orders o ON o.id = f.order_id
       LEFT JOIN users u ON u.id = f.requested_by
       ${where.sql} ${cursorOrder('f')} LIMIT ${where.param(query.limit + 1)}`,
    where.params,
  );
  return toPage(rows, query.limit);
}

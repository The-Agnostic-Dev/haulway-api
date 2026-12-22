import type pg from 'pg';
import { config } from '../../lib/config.js';
import { many, one, pool, tx, Where, type Db } from '../../lib/db.js';
import { badRequest, notFound } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { logger } from '../../lib/logger.js';
import type { Currency } from '../../lib/money.js';
import { cursorCondition, cursorOrder, decodeCursor, toPage } from '../../lib/pagination.js';
import { SYSTEM } from '../../http/actor.js';
import { provider, providerFor } from '../../providers/index.js';
import type { ChargeState, ProviderEvent } from '../../providers/types.js';
import { publish } from '../events/bus.js';
import { enqueue } from '../jobs/queue.js';
import { placeHold } from '../ledger/holds.js';
import { postJournal } from '../ledger/journal.js';
import { merchantMain, platform } from '../ledger/wallets.js';
import { getMerchant, settingsOf, type MerchantRow } from '../merchants/service.js';
import { confirmOrder } from '../orders/create.js';
import { lockOrder } from '../orders/repository.js';
import { applyRefundResult } from '../refunds/service.js';

export interface PaymentRow {
  id: string;
  merchant_id: string;
  purpose: 'order' | 'topup' | 'invoice';
  order_id: string | null;
  provider: string;
  provider_ref: string | null;
  currency: Currency;
  amount_minor: number;
  fee_minor: number;
  refunded_minor: number;
  status: 'pending' | 'succeeded' | 'failed' | 'cancelled';
  checkout_url: string | null;
  failure_reason: string | null;
  paid_at: Date | null;
  created_at: Date;
}

/** Smallest top-up per currency, below it the provider's fee eats too much. */
const MIN_TOPUP: Record<Currency, number> = { NGN: 100_000, GHS: 1_000, KES: 10_000 };

export async function startCheckout(
  db: Db,
  input: {
    merchant: MerchantRow;
    purpose: PaymentRow['purpose'];
    orderId?: string;
    amountMinor: number;
    currency: Currency;
    returnPath?: string;
    defer?: boolean;
  },
): Promise<PaymentRow> {
  const { merchant } = input;
  const gateway = providerFor(input.currency);
  const id = newId('pay');
  let providerRef = id;
  let checkoutUrl: string | null = null;
  if (!input.defer) {
    const checkout = await gateway.createCheckout({
      reference: id,
      amountMinor: input.amountMinor,
      currency: input.currency,
      email: merchant.contact_email,
      phone: merchant.contact_phone,
      description: input.purpose === 'topup' ? 'Haulway wallet top-up' : 'Haulway delivery',
      returnUrl: `${config.PUBLIC_WEB_URL}${input.returnPath ?? '/m/wallet'}?payment=${id}`,
    });
    providerRef = checkout.providerRef;
    checkoutUrl = checkout.checkoutUrl;
  }
  const payment = await one<PaymentRow>(
    db,
    `INSERT INTO payments (id, merchant_id, purpose, order_id, provider, provider_ref, currency, amount_minor, checkout_url)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
    [
      id,
      merchant.id,
      input.purpose,
      input.orderId ?? null,
      gateway.name,
      providerRef,
      input.currency,
      input.amountMinor,
      checkoutUrl,
    ],
  );
  // Webhooks get lost. Ask the provider ourselves if we have heard nothing.
  if (!input.defer) {
    await enqueue(
      db,
      'payment.poll',
      { paymentId: id },
      { dedupeKey: id, runAt: new Date(Date.now() + 5 * 60_000) },
    );
  }
  return payment!;
}

export async function startTopUp(merchantId: string, amountMinor: number): Promise<PaymentRow> {
  const merchant = await getMerchant(pool, merchantId);
  if (amountMinor < MIN_TOPUP[merchant.currency]) {
    throw badRequest('amount_too_small', 'This amount is below the smallest top-up', {
      minimum_minor: MIN_TOPUP[merchant.currency],
    });
  }
  return startCheckout(pool, {
    merchant,
    purpose: 'topup',
    amountMinor,
    currency: merchant.currency,
  });
}

/** Stores the event first: a provider that sends it again is answered 200 and nothing happens twice. */
export async function receiveProviderEvent(name: string, event: ProviderEvent, payload: unknown) {
  const inserted = await one<{ id: number }>(
    pool,
    `INSERT INTO provider_events (provider, event_id, kind, payload) VALUES ($1, $2, $3, $4)
     ON CONFLICT (provider, event_id) DO UPDATE SET received_at = now()
       WHERE provider_events.processed_at IS NULL RETURNING id`,
    [name, event.id, event.kind, JSON.stringify(payload)],
  );
  if (!inserted) return;
  try {
    if (event.kind === 'charge') await applyCharge(name, event.charge);
    else if (event.kind === 'refund') await applyRefundResult(event.refundRef, event.status);
    await pool.query(
      'UPDATE provider_events SET processed_at = now(), error = NULL WHERE id = $1',
      [inserted.id],
    );
  } catch (error) {
    await pool.query('UPDATE provider_events SET error = $2 WHERE id = $1', [
      inserted.id,
      (error as Error).message,
    ]);
    throw error;
  }
}

export async function applyCharge(
  providerName: string,
  charge: ChargeState,
): Promise<PaymentRow | null> {
  return tx(async (db) => {
    const payment = await one<PaymentRow>(
      db,
      'SELECT * FROM payments WHERE provider = $1 AND id = $2 FOR UPDATE',
      [providerName, charge.reference],
    );
    if (!payment) {
      logger.warn(
        { provider: providerName, reference: charge.reference },
        'charge for an unknown payment',
      );
      return null;
    }
    // Once paid it stays paid. A failed or cancelled one can still turn out to be paid.
    if (payment.status === 'succeeded' || charge.status === 'pending') return payment;
    if (charge.status === 'failed') {
      if (payment.status !== 'pending') return payment;
      return failPayment(db, payment, charge.failureReason ?? 'The payment did not go through');
    }
    if (charge.amountMinor !== payment.amount_minor || charge.currency !== payment.currency) {
      throw new Error(
        `Payment ${payment.id} expected ${payment.currency} ${payment.amount_minor}, got ${charge.currency} ${charge.amountMinor}`,
      );
    }
    return succeedPayment(db, payment, charge);
  });
}

async function succeedPayment(db: pg.PoolClient, payment: PaymentRow, charge: ChargeState) {
  const paid = (await one<PaymentRow>(
    db,
    `UPDATE payments SET status = 'succeeded', fee_minor = $2, paid_at = now(), failure_reason = NULL,
            updated_at = now() WHERE id = $1 RETURNING *`,
    [payment.id, charge.feeMinor],
  ))!;
  await postJournal(db, {
    kind: 'topup',
    reference: payment.id,
    description: payment.purpose === 'order' ? 'Card payment for a delivery' : 'Wallet top-up',
    orderId: payment.order_id,
    movements: [
      {
        wallet: merchantMain(payment.merchant_id, payment.currency),
        amountMinor: payment.amount_minor,
      },
      { wallet: platform('provider', payment.currency), amountMinor: -payment.amount_minor },
    ],
  });
  if (payment.purpose === 'order' && payment.order_id) {
    const order = await lockOrder(db, payment.order_id);
    // Cancelled while the customer was paying: the money stays in the wallet.
    if (order.status === 'pending_payment') {
      await placeHold(db, merchantMain(payment.merchant_id, payment.currency), {
        orderId: order.id,
        amountMinor: order.fee_minor,
      });
      const merchant = await getMerchant(db, payment.merchant_id);
      await confirmOrder(db, order, SYSTEM, settingsOf(merchant).auto_dispatch);
    }
  }
  await publish(db, 'payment.succeeded', {
    merchantId: payment.merchant_id,
    orderId: payment.order_id ?? undefined,
    data: {
      payment_id: payment.id,
      amount_minor: payment.amount_minor,
      currency: payment.currency,
      purpose: payment.purpose,
    },
  });
  return paid;
}

async function failPayment(db: pg.PoolClient, payment: PaymentRow, reason: string) {
  const failed = await one<PaymentRow>(
    db,
    `UPDATE payments SET status = 'failed', failure_reason = $2, updated_at = now() WHERE id = $1 RETURNING *`,
    [payment.id, reason],
  );
  await publish(db, 'payment.failed', {
    merchantId: payment.merchant_id,
    orderId: payment.order_id ?? undefined,
    data: { payment_id: payment.id, reason },
  });
  return failed!;
}

export async function cancelPendingPayment(db: Db, orderId: string) {
  await db.query(
    `UPDATE payments SET status = 'cancelled', updated_at = now() WHERE order_id = $1 AND status = 'pending'`,
    [orderId],
  );
}

/** Asks again after 5, 15, 45 minutes and so on, then gives up after a day. */
export async function pollPayment(paymentId: string, attempt = 1) {
  const payment = await one<PaymentRow>(pool, 'SELECT * FROM payments WHERE id = $1', [paymentId]);
  if (!payment || payment.status !== 'pending' || !payment.provider_ref) return;
  const charge = await provider(payment.provider).fetchCharge(payment.provider_ref);
  if (charge.status !== 'pending') {
    await applyCharge(payment.provider, charge);
    return;
  }
  const age = Date.now() - payment.created_at.getTime();
  if (age > 24 * 3_600_000) {
    await tx((db) => failPayment(db, payment, 'The payment was never finished'));
    return;
  }
  await enqueue(
    pool,
    'payment.poll',
    { paymentId, attempt: attempt + 1 },
    { runAt: new Date(Date.now() + 5 * 60_000 * 3 ** Math.min(attempt, 4)) },
  );
}

export async function getPayment(db: Db, merchantId: string, id: string): Promise<PaymentRow> {
  const payment = await one<PaymentRow>(
    db,
    'SELECT * FROM payments WHERE id = $1 AND merchant_id = $2',
    [id, merchantId],
  );
  if (!payment) throw notFound('That payment');
  return payment;
}

export async function listPayments(
  db: Db,
  query: { merchantId: string | null; status?: string; limit: number; cursor?: string },
) {
  const where = new Where()
    .addIf(query.merchantId, 'p.merchant_id = ?', query.merchantId)
    .addIf(query.status, 'p.status = ?', query.status);
  const cursor = decodeCursor(query.cursor);
  if (cursor) where.add(cursorCondition('p'), cursor.at, cursor.id);
  const rows = await many<PaymentRow>(
    db,
    `SELECT p.* FROM payments p ${where.sql} ${cursorOrder('p')} LIMIT ${where.param(query.limit + 1)}`,
    where.params,
  );
  return toPage(rows, query.limit);
}

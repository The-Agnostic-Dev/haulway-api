import type pg from 'pg';
import type { ActorRef } from '../../http/actor.js';
import { config } from '../../lib/config.js';
import { tx } from '../../lib/db.js';
import { conflict } from '../../lib/errors.js';
import { percentOf } from '../../lib/money.js';
import { minutesBetween } from '../../lib/time.js';
import { withdrawOffers } from '../dispatch/offers.js';
import { cancelJobs } from '../jobs/queue.js';
import { captureHold, releaseHold } from '../ledger/holds.js';
import { postJournal } from '../ledger/journal.js';
import { merchantMain, payable, platform } from '../ledger/wallets.js';
import { creditLimitMinor, getMerchant } from '../merchants/service.js';
import { cancelPendingPayment } from '../payments/service.js';
import { releaseRedemption } from '../promotions/service.js';
import { splitVat } from './charges.js';
import { transition } from './machine.js';
import { lockOrder } from './repository.js';
import type { OrderRow } from './types.js';

/** Half the fare goes to the rider and Haulway when a rider is already well on the way. */
const LATE_CANCEL_BPS = 5_000;

export function cancellationFee(order: OrderRow, actor: ActorRef, now = new Date()): number {
  if (actor.type === 'staff' || actor.type === 'system') return 0;
  if (!order.assigned_at || !['assigned', 'arrived_pickup'].includes(order.status)) return 0;
  if (minutesBetween(order.assigned_at, now) <= config.FREE_CANCEL_MINUTES) return 0;
  return percentOf(order.fee_minor, LATE_CANCEL_BPS);
}

export async function cancelOrder(
  id: string,
  actor: ActorRef,
  input: { reason: string; merchantId?: string | null },
): Promise<{ order: OrderRow; feeMinor: number }> {
  return tx(async (db) => {
    const order = await lockOrder(db, id);
    if (input.merchantId && order.merchant_id !== input.merchantId) {
      throw conflict('not_yours', 'This delivery belongs to another merchant');
    }
    return cancelLocked(db, order, actor, input.reason);
  });
}

export async function cancelLocked(
  db: pg.PoolClient,
  order: OrderRow,
  actor: ActorRef,
  reason: string,
): Promise<{ order: OrderRow; feeMinor: number }> {
  if (['picked_up', 'in_transit', 'arrived_dropoff', 'failed_attempt'].includes(order.status)) {
    throw conflict(
      'already_picked_up',
      'The rider has the parcel. Ask for it to be returned instead',
    );
  }
  const feeMinor = cancellationFee(order, actor);
  const riderId = order.rider_id;
  const cancelled = await transition(db, order, 'cancelled', actor, {
    set: { cancel_reason: reason, rider_id: order.rider_id },
    data: { reason, fee_minor: feeMinor },
  });
  await withdrawOffers(db, order.id, 'order_cancelled');
  await cancelJobs(db, 'dispatch.start', order.id);
  await releaseRedemption(db, order.id);

  if (order.payment_method === 'card') {
    await settleCardCancellation(db, order);
  } else if (feeMinor > 0) {
    await captureHold(db, order.id);
  } else {
    await releaseHold(db, order.id);
  }
  if (feeMinor > 0) await chargeCancellation(db, order, riderId, feeMinor);
  return { order: cancelled, feeMinor };
}

async function settleCardCancellation(db: pg.PoolClient, order: OrderRow) {
  if (order.status === 'pending_payment') {
    await cancelPendingPayment(db, order.id);
    return;
  }
  await releaseHold(db, order.id);
  await postJournal(db, {
    kind: 'topup',
    reference: `cancel:${order.id}`,
    description: `Card payment back for ${order.code}`,
    orderId: order.id,
    movements: [
      { wallet: merchantMain(order.merchant_id, order.currency), amountMinor: order.fee_minor },
      { wallet: platform('provider', order.currency), amountMinor: -order.fee_minor },
    ],
  });
}

async function chargeCancellation(
  db: pg.PoolClient,
  order: OrderRow,
  riderId: string | null,
  feeMinor: number,
) {
  const merchant = await getMerchant(db, order.merchant_id);
  const riderShare = riderId ? percentOf(feeMinor, 6_000) : 0;
  const { netMinor, vatMinor } = splitVat(feeMinor - riderShare, order.city);
  await postJournal(db, {
    kind: 'delivery_fee',
    reference: `cancel:${order.id}`,
    description: `Late cancellation of ${order.code}`,
    orderId: order.id,
    overdraftMinor: order.payment_method === 'invoice' ? creditLimitMinor(merchant) : 0,
    movements: [
      { wallet: merchantMain(order.merchant_id, order.currency), amountMinor: -feeMinor },
      ...(riderId
        ? [{ wallet: payable('rider', riderId, order.currency), amountMinor: riderShare }]
        : []),
      { wallet: platform('revenue', order.currency), amountMinor: netMinor },
      { wallet: platform('vat', order.currency), amountMinor: vatMinor },
    ],
  });
}

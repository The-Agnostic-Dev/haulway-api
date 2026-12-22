import type pg from 'pg';
import { config } from '../../lib/config.js';
import { cityOf } from '../../lib/cities.js';
import { WAITING_PER_MINUTE } from '../../lib/limits.js';
import type { Currency } from '../../lib/money.js';
import { minutesBetween } from '../../lib/time.js';
import { captureHold } from '../ledger/holds.js';
import { postJournal } from '../ledger/journal.js';
import { merchantMain, platform } from '../ledger/wallets.js';
import { creditLimitMinor, getMerchant } from '../merchants/service.js';
import type { OrderRow } from './types.js';

export function vatBps(city: string): number {
  return { NG: config.VAT_BPS_NG, GH: config.VAT_BPS_GH, KE: config.VAT_BPS_KE }[
    cityOf(city).country
  ];
}

/** Our prices include VAT: 107.50 at 7.5% is 100.00 for us and 7.50 for the tax office. */
export function splitVat(grossMinor: number, city: string): { netMinor: number; vatMinor: number } {
  const bps = vatBps(city);
  const vatMinor = Math.round((grossMinor * bps) / (10_000 + bps));
  return { netMinor: grossMinor - vatMinor, vatMinor };
}

/** Whole minutes past the free ones. A rider who waits 10:59 has waited 10 minutes. */
export function waitingCharge(arrivedAt: Date | null, leftAt: Date, currency: Currency): number {
  if (!arrivedAt) return 0;
  const waited = Math.floor(minutesBetween(arrivedAt, leftAt));
  return Math.max(0, waited - config.FREE_WAITING_MINUTES) * WAITING_PER_MINUTE[currency];
}

/** The fare is taken when the parcel is picked up. Waiting time is a separate line. */
export async function chargeForPickup(db: pg.PoolClient, order: OrderRow, waitingMinor: number) {
  await captureHold(db, order.id);
  const merchant = await getMerchant(db, order.merchant_id);
  const overdraftMinor = order.payment_method === 'invoice' ? creditLimitMinor(merchant) : 0;
  const fare = splitVat(order.fee_minor, order.city);
  await postJournal(db, {
    kind: 'delivery_fee',
    reference: order.id,
    description: `Delivery ${order.code}`,
    orderId: order.id,
    overdraftMinor,
    movements: [
      { wallet: merchantMain(order.merchant_id, order.currency), amountMinor: -order.fee_minor },
      { wallet: platform('revenue', order.currency), amountMinor: fare.netMinor },
      { wallet: platform('vat', order.currency), amountMinor: fare.vatMinor },
    ],
  });
  if (waitingMinor <= 0) return;
  const waiting = splitVat(waitingMinor, order.city);
  await postJournal(db, {
    kind: 'waiting_fee',
    reference: order.id,
    description: `Waiting time for ${order.code}`,
    orderId: order.id,
    // The rider is at the door already. A few minutes may take the wallet below zero.
    overdraftMinor: overdraftMinor + waitingMinor,
    movements: [
      { wallet: merchantMain(order.merchant_id, order.currency), amountMinor: -waitingMinor },
      { wallet: platform('revenue', order.currency), amountMinor: waiting.netMinor },
      { wallet: platform('vat', order.currency), amountMinor: waiting.vatMinor },
    ],
  });
}

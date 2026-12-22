import type pg from 'pg';
import { many, one, type Db } from '../../lib/db.js';
import { newId } from '../../lib/ids.js';
import type { Currency } from '../../lib/money.js';
import { businessDate, shiftDay } from '../../lib/time.js';
import { postJournal } from '../ledger/journal.js';
import { payable, platform } from '../ledger/wallets.js';
import type { OrderRow } from '../orders/types.js';
import { addSettlementLine } from '../settlements/service.js';

export type EarningKind =
  'trip' | 'attempt' | 'return' | 'waiting' | 'bonus' | 'adjustment' | 'cancel_fee';

export interface EarningRow {
  id: string;
  rider_id: string;
  order_id: string | null;
  kind: EarningKind;
  currency: Currency;
  amount_minor: number;
  note: string | null;
  business_date: string;
  created_at: Date;
}

export async function creditRider(
  db: pg.PoolClient,
  input: {
    riderId: string;
    order: OrderRow;
    kind: EarningKind;
    amountMinor: number;
    note?: string;
  },
  now = new Date(),
): Promise<EarningRow | null> {
  if (input.amountMinor <= 0) return null;
  const { order } = input;
  const day = businessDate(now, order.city);
  const earning = await one<EarningRow>(
    db,
    `INSERT INTO rider_earnings (id, rider_id, order_id, kind, currency, amount_minor, note, business_date)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (order_id, kind) DO NOTHING RETURNING *`,
    [
      newId('ern'),
      input.riderId,
      order.id,
      input.kind,
      order.currency,
      input.amountMinor,
      input.note ?? null,
      day,
    ],
  );
  if (!earning) return null;
  await postJournal(db, {
    kind: 'rider_earning',
    reference: earning.id,
    description: `${input.kind === 'trip' ? 'Trip' : capitalise(input.kind)} for ${order.code}`,
    orderId: order.id,
    movements: [
      { wallet: payable('rider', input.riderId, order.currency), amountMinor: input.amountMinor },
      { wallet: platform('revenue', order.currency), amountMinor: -input.amountMinor },
    ],
  });
  await addSettlementLine(db, {
    payeeType: 'rider',
    payeeId: input.riderId,
    orderId: order.id,
    kind: `earning_${input.kind}`,
    currency: order.currency,
    amountMinor: input.amountMinor,
    businessDate: day,
  });
  return earning;
}

export interface EarningsDay {
  day: string;
  trips: number;
  total_minor: number;
}

/** One row per day, also for days without trips, so that the chart in the app has no holes. */
export async function earningsByDay(
  db: Db,
  riderId: string,
  city: string,
  days: number,
  now = new Date(),
): Promise<EarningsDay[]> {
  const today = businessDate(now, city);
  const first = shiftDay(today, 1 - days);
  const rows = await many<EarningsDay>(
    db,
    `SELECT business_date AS day, count(*) FILTER (WHERE kind = 'trip')::int AS trips,
            sum(amount_minor)::bigint AS total_minor
       FROM rider_earnings WHERE rider_id = $1 AND business_date BETWEEN $2 AND $3
      GROUP BY business_date`,
    [riderId, first, today],
  );
  const found = new Map(rows.map((r) => [r.day, r]));
  return Array.from({ length: days }, (_, i) => {
    const day = shiftDay(first, i);
    return found.get(day) ?? { day, trips: 0, total_minor: 0 };
  });
}

export const recentEarnings = (db: Db, riderId: string, limit = 50) =>
  many<EarningRow & { code: string | null }>(
    db,
    `SELECT e.*, o.code FROM rider_earnings e LEFT JOIN orders o ON o.id = e.order_id
      WHERE e.rider_id = $1 ORDER BY e.created_at DESC, e.id DESC LIMIT $2`,
    [riderId, limit],
  );

const capitalise = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

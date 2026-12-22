import type pg from 'pg';
import { many, one, type Db } from '../../lib/db.js';
import { badRequest, conflict } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import type { Currency } from '../../lib/money.js';
import { businessDate } from '../../lib/time.js';
import { postJournal } from '../ledger/journal.js';
import { codFloat, payable, platform } from '../ledger/wallets.js';
import type { OrderRow } from '../orders/types.js';
import { addSettlementLine } from '../settlements/service.js';

export interface CollectionRow {
  id: string;
  order_id: string;
  rider_id: string;
  merchant_id: string;
  currency: Currency;
  expected_minor: number;
  collected_minor: number;
  status: 'with_rider' | 'remitted';
  remittance_id: string | null;
  collected_at: Date;
  remitted_at: Date | null;
}

/**
 * The rider now holds the merchant's cash: a debt on the rider's float, and money we owe the
 * merchant. The merchant is paid once the rider has handed it in.
 */
export async function recordCollection(db: pg.PoolClient, order: OrderRow, collectedMinor: number) {
  if (order.cod_minor === 0) return null;
  if (collectedMinor < order.cod_minor) {
    throw badRequest('cash_short', 'Collect the full amount before handing over the parcel', {
      expected_minor: order.cod_minor,
    });
  }
  const collection = await one<CollectionRow>(
    db,
    `INSERT INTO cod_collections (id, order_id, rider_id, merchant_id, currency, expected_minor, collected_minor)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
    [
      newId('cod'),
      order.id,
      order.rider_id,
      order.merchant_id,
      order.currency,
      order.cod_minor,
      // Change the recipient did not take back is a tip, not the merchant's money.
      order.cod_minor,
    ],
  );
  await postJournal(db, {
    kind: 'cod_collected',
    reference: order.id,
    description: `Cash for ${order.code}`,
    orderId: order.id,
    movements: [
      { wallet: codFloat(order.rider_id!, order.currency), amountMinor: -order.cod_minor },
      {
        wallet: payable('merchant', order.merchant_id, order.currency),
        amountMinor: order.cod_minor,
      },
    ],
  });
  return collection;
}

export const outstanding = (db: Db, riderId: string) =>
  many<CollectionRow & { code: string; merchant_name: string }>(
    db,
    `SELECT c.*, o.code, m.name AS merchant_name FROM cod_collections c
       JOIN orders o ON o.id = c.order_id JOIN merchants m ON m.id = c.merchant_id
      WHERE c.rider_id = $1 AND c.status = 'with_rider' ORDER BY c.collected_at`,
    [riderId],
  );

export interface RemitInput {
  riderId: string;
  collectionIds: string[];
  receivedMinor: number;
  method: 'hub_cash' | 'bank_transfer';
  receivedBy: string;
  note?: string | null;
}

/** A rider hands in cash for some of their deliveries. A shortage comes off their earnings. */
export async function remit(db: pg.PoolClient, input: RemitInput) {
  const rows = await many<CollectionRow & { city: string }>(
    db,
    `SELECT c.*, o.city FROM cod_collections c JOIN orders o ON o.id = c.order_id
      WHERE c.id = ANY($1) AND c.rider_id = $2 ORDER BY c.id FOR UPDATE OF c`,
    [input.collectionIds, input.riderId],
  );
  if (rows.length !== new Set(input.collectionIds).size) {
    throw badRequest('unknown_collection', 'Some of these deliveries are not in this rider’s cash');
  }
  if (rows.some((r) => r.status !== 'with_rider')) {
    throw conflict('already_remitted', 'Some of this cash was already handed in');
  }
  const currency = rows[0]!.currency;
  const expected = rows.reduce((sum, r) => sum + r.collected_minor, 0);
  if (input.receivedMinor > expected) {
    throw badRequest('too_much_cash', 'This is more than the rider owes', {
      expected_minor: expected,
    });
  }
  const shortage = expected - input.receivedMinor;
  const remittance = await one<{ id: string }>(
    db,
    `INSERT INTO cod_remittances (id, rider_id, currency, expected_minor, received_minor, shortage_minor,
                                  method, received_by, note)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
    [
      newId('rem'),
      input.riderId,
      currency,
      expected,
      input.receivedMinor,
      shortage,
      input.method,
      input.receivedBy,
      input.note ?? null,
    ],
  );
  await db.query(
    `UPDATE cod_collections SET status = 'remitted', remittance_id = $2, remitted_at = now() WHERE id = ANY($1)`,
    [rows.map((r) => r.id), remittance!.id],
  );
  await postJournal(db, {
    kind: 'cod_remitted',
    reference: remittance!.id,
    description: `Cash handed in, ${rows.length} deliveries`,
    createdBy: input.receivedBy,
    movements: [
      { wallet: codFloat(input.riderId, currency), amountMinor: expected },
      { wallet: platform('cash', currency), amountMinor: -input.receivedMinor },
      { wallet: payable('rider', input.riderId, currency), amountMinor: -shortage },
    ],
  });
  const day = businessDate(new Date(), rows[0]!.city);
  for (const row of rows) {
    await addSettlementLine(db, {
      payeeType: 'merchant',
      payeeId: row.merchant_id,
      orderId: row.order_id,
      kind: 'cod',
      currency,
      amountMinor: row.collected_minor,
      businessDate: day,
    });
  }
  if (shortage > 0) {
    await addSettlementLine(db, {
      payeeType: 'rider',
      payeeId: input.riderId,
      orderId: rows[0]!.order_id,
      kind: 'cod_shortage',
      currency,
      amountMinor: -shortage,
      businessDate: day,
    });
  }
  return {
    ...remittance!,
    deliveries: rows.length,
    expected_minor: expected,
    shortage_minor: shortage,
  };
}

export const cashByRider = (db: Db, city: string) =>
  many(
    db,
    `SELECT r.id AS rider_id, u.full_name AS name, u.phone, c.currency, count(*)::int AS deliveries,
            sum(c.collected_minor)::bigint AS cash_minor, min(c.collected_at) AS oldest_at
       FROM cod_collections c JOIN riders r ON r.id = c.rider_id JOIN users u ON u.id = r.user_id
      WHERE c.status = 'with_rider' AND r.city = $1
      GROUP BY r.id, u.full_name, u.phone, c.currency ORDER BY cash_minor DESC`,
    [city],
  );

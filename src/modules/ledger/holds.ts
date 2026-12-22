import type pg from 'pg';
import { one } from '../../lib/db.js';
import { unprocessable } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { availableMinor, ensureWallet, type WalletKey, type WalletRow } from './wallets.js';

export interface HoldRow {
  id: string;
  wallet_id: string;
  order_id: string | null;
  amount_minor: number;
  status: 'active' | 'captured' | 'released';
}

/** Reserves money for a delivery. It leaves the wallet when the parcel is picked up. */
export async function placeHold(
  db: pg.PoolClient,
  key: WalletKey,
  input: { orderId: string; amountMinor: number; creditMinor?: number },
): Promise<HoldRow> {
  await ensureWallet(db, key);
  const wallet = await one<WalletRow>(
    db,
    `SELECT * FROM wallets WHERE owner_type = $1 AND owner_id = $2 AND kind = $3 AND currency = $4 FOR UPDATE`,
    [key.ownerType, key.ownerId, key.kind, key.currency],
  );
  const spendable = availableMinor(wallet!) + (input.creditMinor ?? 0);
  if (spendable < input.amountMinor) {
    throw unprocessable('insufficient_funds', 'Top up your wallet to book this delivery', {
      available_minor: availableMinor(wallet!),
      needed_minor: input.amountMinor,
    });
  }
  await db.query('UPDATE wallets SET held_minor = held_minor + $2 WHERE id = $1', [
    wallet!.id,
    input.amountMinor,
  ]);
  return (await one<HoldRow>(
    db,
    `INSERT INTO wallet_holds (id, wallet_id, order_id, amount_minor) VALUES ($1, $2, $3, $4) RETURNING *`,
    [newId('hold'), wallet!.id, input.orderId, input.amountMinor],
  ))!;
}

async function closeHold(db: pg.PoolClient, orderId: string, status: 'captured' | 'released') {
  const hold = await one<HoldRow>(
    db,
    `UPDATE wallet_holds SET status = $2, closed_at = now()
      WHERE order_id = $1 AND status = 'active' RETURNING *`,
    [orderId, status],
  );
  if (hold) {
    await db.query('UPDATE wallets SET held_minor = held_minor - $2 WHERE id = $1', [
      hold.wallet_id,
      hold.amount_minor,
    ]);
  }
  return hold;
}

export const releaseHold = (db: pg.PoolClient, orderId: string) =>
  closeHold(db, orderId, 'released');
/** Frees the reservation just before the same money is taken with a journal. */
export const captureHold = (db: pg.PoolClient, orderId: string) =>
  closeHold(db, orderId, 'captured');

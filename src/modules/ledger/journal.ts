import type pg from 'pg';
import { many, one, type Db } from '../../lib/db.js';
import { unprocessable } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { assertMinor } from '../../lib/money.js';
import { ensureWallet, type WalletKey, type WalletRow } from './wallets.js';

export type JournalKind =
  | 'topup'
  | 'delivery_fee'
  | 'delivery_fee_refund'
  | 'cod_collected'
  | 'cod_remitted'
  | 'cod_shortage'
  | 'cod_due'
  | 'rider_earning'
  | 'payout'
  | 'payout_reversal'
  | 'claim'
  | 'adjustment'
  | 'referral_reward'
  | 'invoice_payment'
  | 'waiting_fee'
  | 'card_refund';

export interface Movement {
  wallet: WalletKey;
  /** Positive adds to the wallet, negative takes from it. */
  amountMinor: number;
}

export interface JournalInput {
  kind: JournalKind;
  /** Unique per kind: posting the same one again does nothing. */
  reference: string;
  description: string;
  orderId?: string | null;
  createdBy?: string | null;
  movements: Movement[];
  /** Merchant main wallets may not go below zero unless this says how far. */
  overdraftMinor?: number;
}

export interface JournalResult {
  id: string;
  posted: boolean;
}

/**
 * The only place that changes a wallet balance. Call it inside a transaction: wallets are locked in
 * id order so that two journals over the same wallets cannot deadlock.
 */
export async function postJournal(db: pg.PoolClient, input: JournalInput): Promise<JournalResult> {
  const movements = input.movements.filter((m) => m.amountMinor !== 0);
  const sum = movements.reduce((total, m) => total + assertMinor(m.amountMinor), 0);
  if (sum !== 0) throw new Error(`Journal ${input.kind}/${input.reference} is off by ${sum}`);
  const currencies = new Set(movements.map((m) => m.wallet.currency));
  if (currencies.size > 1)
    throw new Error(`Journal ${input.kind}/${input.reference} mixes currencies`);

  const inserted = await one<{ id: string }>(
    db,
    `INSERT INTO ledger_journals (id, kind, reference, description, order_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (kind, reference) DO NOTHING RETURNING id`,
    [
      newId('jrn'),
      input.kind,
      input.reference,
      input.description,
      input.orderId ?? null,
      input.createdBy ?? null,
    ],
  );
  if (!inserted) {
    const existing = await one<{ id: string }>(
      db,
      'SELECT id FROM ledger_journals WHERE kind = $1 AND reference = $2',
      [input.kind, input.reference],
    );
    return { id: existing!.id, posted: false };
  }

  const wallets: { row: WalletRow; amount: number }[] = [];
  for (const movement of movements) {
    wallets.push({ row: await ensureWallet(db, movement.wallet), amount: movement.amountMinor });
  }
  const ids = [...new Set(wallets.map((w) => w.row.id))].sort();
  const locked = new Map(
    (
      await many<WalletRow>(db, 'SELECT * FROM wallets WHERE id = ANY($1) ORDER BY id FOR UPDATE', [
        ids,
      ])
    ).map((row) => [row.id, row]),
  );

  for (const { row, amount } of wallets) {
    const wallet = locked.get(row.id)!;
    const after = wallet.balance_minor + amount;
    const floor = -(input.overdraftMinor ?? 0);
    if (
      amount < 0 &&
      wallet.owner_type === 'merchant' &&
      wallet.kind === 'main' &&
      after - wallet.held_minor < floor
    ) {
      throw unprocessable('insufficient_funds', 'The wallet balance is too low', {
        available_minor: wallet.balance_minor - wallet.held_minor,
        needed_minor: -amount,
      });
    }
    wallet.balance_minor = after;
    await db.query('UPDATE wallets SET balance_minor = $2 WHERE id = $1', [wallet.id, after]);
    await db.query(
      `INSERT INTO ledger_entries (journal_id, wallet_id, amount_minor, balance_after_minor)
       VALUES ($1, $2, $3, $4)`,
      [inserted.id, wallet.id, amount, after],
    );
  }
  return { id: inserted.id, posted: true };
}

export const findJournal = (db: Db, kind: JournalKind, reference: string) =>
  one<{ id: string; created_at: Date }>(
    db,
    'SELECT * FROM ledger_journals WHERE kind = $1 AND reference = $2',
    [kind, reference],
  );

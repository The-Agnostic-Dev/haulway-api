import { many, one, tx, Where, type Db } from '../../lib/db.js';
import { badRequest } from '../../lib/errors.js';
import { LOW_BALANCE } from '../../lib/limits.js';
import type { Currency } from '../../lib/money.js';
import { postJournal } from '../ledger/journal.js';
import {
  availableMinor,
  ensureWallet,
  findWallet,
  merchantMain,
  payable,
  platform,
} from '../ledger/wallets.js';
import { getMerchant, type MerchantRow } from '../merchants/service.js';

export async function walletSummary(db: Db, merchant: MerchantRow) {
  const main = await ensureWallet(db, merchantMain(merchant.id, merchant.currency));
  const owed = await findWallet(db, payable('merchant', merchant.id, merchant.currency));
  const cash = await one<{ total: number }>(
    db,
    `SELECT COALESCE(sum(collected_minor), 0)::bigint AS total FROM cod_collections
      WHERE merchant_id = $1 AND status = 'with_rider'`,
    [merchant.id],
  );
  return {
    currency: merchant.currency,
    balance_minor: main.balance_minor,
    held_minor: main.held_minor,
    available_minor: availableMinor(main),
    credit_limit_minor: merchant.billing_mode === 'invoice' ? merchant.credit_limit_minor : 0,
    // Cash collected for the shop: part is still with riders, the rest is in the next payout.
    owed_minor: owed?.balance_minor ?? 0,
    with_riders_minor: cash!.total,
    next_payout_minor: Math.max(0, (owed?.balance_minor ?? 0) - cash!.total),
  };
}

export interface StatementRow {
  id: number;
  kind: string;
  description: string;
  reference: string;
  order_id: string | null;
  order_code: string | null;
  amount_minor: number;
  balance_after_minor: number;
  created_at: Date;
}

/** Newest first. The cursor is the entry id: entries of one wallet are strictly ordered by it. */
export async function statement(
  db: Db,
  input: {
    merchantId: string;
    currency: Currency;
    kind?: string;
    from?: Date;
    to?: Date;
    before?: number;
    limit: number;
  },
): Promise<{ items: StatementRow[]; next: number | null }> {
  const wallet = await ensureWallet(db, merchantMain(input.merchantId, input.currency));
  const where = new Where()
    .add('e.wallet_id = ?', wallet.id)
    .addIf(input.kind, 'j.kind = ?', input.kind)
    .addIf(input.from, 'e.created_at >= ?', input.from)
    .addIf(input.to, 'e.created_at < ?', input.to)
    .addIf(input.before, 'e.id < ?', input.before);
  const rows = await many<StatementRow>(
    db,
    `SELECT e.id, j.kind, j.description, j.reference, j.order_id, o.code AS order_code, e.amount_minor,
            e.balance_after_minor, e.created_at
       FROM ledger_entries e JOIN ledger_journals j ON j.id = e.journal_id LEFT JOIN orders o ON o.id = j.order_id
       ${where.sql} ORDER BY e.id DESC LIMIT ${where.param(input.limit + 1)}`,
    where.params,
  );
  const items = rows.slice(0, input.limit);
  return { items, next: rows.length > input.limit ? items.at(-1)!.id : null };
}

export async function adjustWallet(input: {
  merchantId: string;
  amountMinor: number;
  reason: string;
  reference: string;
  by: string;
}) {
  if (input.amountMinor === 0) throw badRequest('zero_amount', 'Enter an amount');
  return tx(async (db) => {
    const merchant = await getMerchant(db, input.merchantId);
    const journal = await postJournal(db, {
      kind: 'adjustment',
      reference: input.reference,
      description: input.reason,
      createdBy: input.by,
      movements: [
        { wallet: merchantMain(merchant.id, merchant.currency), amountMinor: input.amountMinor },
        { wallet: platform('revenue', merchant.currency), amountMinor: -input.amountMinor },
      ],
    });
    return { journal, wallet: await walletSummary(db, merchant) };
  });
}

/** Hourly job: merchants whose balance fell below their own warning level. */
export const lowBalances = (db: Db) =>
  many<{ merchant_id: string; currency: Currency; available_minor: number }>(
    db,
    `SELECT m.id AS merchant_id, w.currency, (w.balance_minor - w.held_minor)::bigint AS available_minor
       FROM merchants m JOIN wallets w ON w.owner_type = 'merchant' AND w.owner_id = m.id AND w.kind = 'main'
        AND w.currency = m.currency
      WHERE m.status = 'active' AND m.billing_mode = 'prepaid'
        AND w.balance_minor - w.held_minor < COALESCE((m.settings->>'low_balance_minor')::bigint, ($1::jsonb->>m.currency)::bigint)
        AND EXISTS (SELECT 1 FROM orders o WHERE o.merchant_id = m.id AND o.created_at > now() - interval '14 days')`,
    [JSON.stringify(LOW_BALANCE)],
  );

import { one, type Db } from '../lib/db.js';

/**
 * The plugin reads merchant_wallets. The ledger is the truth: after every event that moves money we
 * copy what the merchant can spend.
 */
export async function syncLegacyWallet(db: Db, merchantId: string | undefined) {
  if (!merchantId) return;
  await db.query(
    `INSERT INTO merchant_wallets (merchant_id, balance, updated_at)
     SELECT m.id, COALESCE((w.balance_minor - w.held_minor) / 100.0, 0), now()
       FROM merchants m LEFT JOIN wallets w ON w.owner_type = 'merchant' AND w.owner_id = m.id
        AND w.kind = 'main' AND w.currency = m.currency
      WHERE m.id = $1
     ON CONFLICT (merchant_id) DO UPDATE SET balance = EXCLUDED.balance, updated_at = now()`,
    [merchantId],
  );
}

export const legacyBalance = (db: Db, merchantId: string) =>
  one<{ balance: string; updated_at: Date }>(
    db,
    'SELECT balance, updated_at FROM merchant_wallets WHERE merchant_id = $1',
    [merchantId],
  );

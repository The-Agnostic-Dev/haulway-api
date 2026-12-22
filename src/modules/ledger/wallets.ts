import { one, type Db } from '../../lib/db.js';
import { newId } from '../../lib/ids.js';
import type { Currency } from '../../lib/money.js';

export type OwnerType = 'merchant' | 'rider' | 'platform';
export type WalletKind =
  | 'main' // money a merchant can spend
  | 'payable' // money Haulway owes a merchant or rider and will pay out
  | 'cod_float' // cash in a rider's hands
  | 'revenue'
  | 'vat'
  | 'cash'
  | 'provider'
  | 'promo'
  | 'claims'
  | 'receivable';

export interface WalletRow {
  id: string;
  owner_type: OwnerType;
  owner_id: string;
  kind: WalletKind;
  currency: Currency;
  balance_minor: number;
  held_minor: number;
  created_at: Date;
}

export interface WalletKey {
  ownerType: OwnerType;
  ownerId: string;
  kind: WalletKind;
  currency: Currency;
}

export async function ensureWallet(db: Db, key: WalletKey): Promise<WalletRow> {
  await db.query(
    `INSERT INTO wallets (id, owner_type, owner_id, kind, currency) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (owner_type, owner_id, kind, currency) DO NOTHING`,
    [newId('wal'), key.ownerType, key.ownerId, key.kind, key.currency],
  );
  return (await findWallet(db, key))!;
}

export const findWallet = (db: Db, key: WalletKey) =>
  one<WalletRow>(
    db,
    `SELECT * FROM wallets WHERE owner_type = $1 AND owner_id = $2 AND kind = $3 AND currency = $4`,
    [key.ownerType, key.ownerId, key.kind, key.currency],
  );

export const merchantMain = (merchantId: string, currency: Currency): WalletKey => ({
  ownerType: 'merchant',
  ownerId: merchantId,
  kind: 'main',
  currency,
});

export const payable = (
  ownerType: 'merchant' | 'rider',
  ownerId: string,
  currency: Currency,
): WalletKey => ({
  ownerType,
  ownerId,
  kind: 'payable',
  currency,
});

export const codFloat = (riderId: string, currency: Currency): WalletKey => ({
  ownerType: 'rider',
  ownerId: riderId,
  kind: 'cod_float',
  currency,
});

export const platform = (kind: WalletKind, currency: Currency): WalletKey => ({
  ownerType: 'platform',
  ownerId: 'haulway',
  kind,
  currency,
});

export const availableMinor = (wallet: Pick<WalletRow, 'balance_minor' | 'held_minor'>) =>
  wallet.balance_minor - wallet.held_minor;

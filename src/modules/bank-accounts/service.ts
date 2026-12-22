import { many, one, tx, type Db } from '../../lib/db.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import type { Currency } from '../../lib/money.js';
import { findBank, validAccountNumber } from './banks.js';

export interface BankAccountRow {
  id: string;
  owner_type: 'merchant' | 'rider';
  owner_id: string;
  currency: Currency;
  bank_code: string;
  bank_name: string;
  account_number: string;
  account_name: string;
  verified_at: Date | null;
  is_primary: boolean;
  archived_at: Date | null;
  created_at: Date;
}

type Owner = { type: 'merchant' | 'rider'; id: string; name: string };

export const listAccounts = (db: Db, ownerType: string, ownerId: string) =>
  many<BankAccountRow>(
    db,
    `SELECT * FROM bank_accounts WHERE owner_type = $1 AND owner_id = $2 AND archived_at IS NULL
      ORDER BY is_primary DESC, created_at`,
    [ownerType, ownerId],
  );

export const primaryAccount = (db: Db, ownerType: string, ownerId: string, currency: string) =>
  one<BankAccountRow>(
    db,
    `SELECT * FROM bank_accounts WHERE owner_type = $1 AND owner_id = $2 AND currency = $3
        AND is_primary AND archived_at IS NULL`,
    [ownerType, ownerId, currency],
  );

const words = (name: string) =>
  name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z\s]/g, ' ')
    .split(/\s+/)
    .filter(
      (w) =>
        w.length > 1 &&
        !['ltd', 'limited', 'enterprises', 'ventures', 'mr', 'mrs', 'ms'].includes(w),
    );

/** Banks shuffle and shorten names: two shared words, or all of a one word name, is a match. */
export function namesMatch(a: string, b: string): boolean {
  const left = new Set(words(a));
  const right = new Set(words(b));
  const shared = [...left].filter((w) => right.has(w)).length;
  return shared >= Math.min(2, left.size, right.size) && shared > 0;
}

export async function addAccount(
  owner: Owner,
  currency: Currency,
  input: { bank_code: string; account_number: string; account_name: string },
): Promise<BankAccountRow> {
  const bank = findBank(currency, input.bank_code);
  if (!bank) throw badRequest('unknown_bank', 'Choose a bank from the list');
  const number = input.account_number.replace(/[\s-]/g, '');
  if (!validAccountNumber(bank, number)) {
    throw badRequest(
      'invalid_account_number',
      `${bank.name} account numbers have ${bank.digits} digits`,
    );
  }
  return tx(async (db) => {
    const existing = await listAccounts(db, owner.type, owner.id);
    if (existing.some((a) => a.bank_code === bank.code && a.account_number === number)) {
      throw conflict('account_exists', 'This account is already on the list');
    }
    const first = !existing.some((a) => a.currency === currency);
    return (await one<BankAccountRow>(
      db,
      `INSERT INTO bank_accounts (id, owner_type, owner_id, currency, bank_code, bank_name, account_number,
                                  account_name, verified_at, is_primary)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
      [
        newId('bnk'),
        owner.type,
        owner.id,
        currency,
        bank.code,
        bank.name,
        number,
        input.account_name,
        namesMatch(owner.name, input.account_name) ? new Date() : null,
        first,
      ],
    ))!;
  });
}

export async function makePrimary(
  owner: Pick<Owner, 'type' | 'id'>,
  id: string,
): Promise<BankAccountRow> {
  return tx(async (db) => {
    const account = await own(db, owner, id);
    if (!account.verified_at) throw conflict('not_verified', 'This account is still being checked');
    await db.query(
      `UPDATE bank_accounts SET is_primary = (id = $4)
        WHERE owner_type = $1 AND owner_id = $2 AND currency = $3 AND archived_at IS NULL`,
      [owner.type, owner.id, account.currency, id],
    );
    return { ...account, is_primary: true };
  });
}

export async function removeAccount(owner: Pick<Owner, 'type' | 'id'>, id: string) {
  await tx(async (db) => {
    const account = await own(db, owner, id);
    if (account.is_primary)
      throw conflict('primary_account', 'Choose another account for payouts first');
    await db.query('UPDATE bank_accounts SET archived_at = now() WHERE id = $1', [id]);
  });
}

async function own(db: Db, owner: Pick<Owner, 'type' | 'id'>, id: string): Promise<BankAccountRow> {
  const account = await one<BankAccountRow>(
    db,
    `SELECT * FROM bank_accounts WHERE id = $1 AND owner_type = $2 AND owner_id = $3 AND archived_at IS NULL FOR UPDATE`,
    [id, owner.type, owner.id],
  );
  if (!account) throw notFound('That account');
  return account;
}

export async function verifyAccount(db: Db, id: string): Promise<BankAccountRow> {
  const account = await one<BankAccountRow>(
    db,
    'UPDATE bank_accounts SET verified_at = COALESCE(verified_at, now()) WHERE id = $1 RETURNING *',
    [id],
  );
  if (!account) throw notFound('That account');
  return account;
}

export const unverifiedAccounts = (db: Db) =>
  many<BankAccountRow & { owner_name: string }>(
    db,
    `SELECT b.*, COALESCE(m.name, u.full_name) AS owner_name FROM bank_accounts b
       LEFT JOIN merchants m ON b.owner_type = 'merchant' AND m.id = b.owner_id
       LEFT JOIN riders r ON b.owner_type = 'rider' AND r.id = b.owner_id LEFT JOIN users u ON u.id = r.user_id
      WHERE b.verified_at IS NULL AND b.archived_at IS NULL ORDER BY b.created_at`,
  );

import { cityOf, type CitySlug } from '../../lib/cities.js';
import { many, one, updateSet, Where, type Db } from '../../lib/db.js';
import { conflict, notFound } from '../../lib/errors.js';
import { newId, randomString } from '../../lib/ids.js';
import { LOW_BALANCE } from '../../lib/limits.js';
import type { Currency } from '../../lib/money.js';
import { fromMajor, toMajorString } from '../../lib/money.js';
import { cursorCondition, cursorOrder, decodeCursor, toPage } from '../../lib/pagination.js';
import { publish } from '../events/bus.js';
import { ensureWallet } from '../ledger/wallets.js';

export type MerchantStatus = 'pending' | 'active' | 'suspended';
export type BillingMode = 'prepaid' | 'invoice';

export interface MerchantSettings {
  auto_dispatch?: boolean;
  low_balance_minor?: number;
  return_policy?: 'return' | 'hold_at_hub';
  sms_recipient?: boolean;
  default_package_size?: 'small' | 'medium' | 'large';
  payout_schedule?: 'daily' | 'weekly';
}

export interface MerchantRow {
  id: string;
  name: string;
  slug: string;
  contact_email: string;
  contact_phone: string;
  city: CitySlug;
  currency: Currency;
  status: MerchantStatus;
  billing_mode: BillingMode;
  credit_limit: string;
  credit_limit_minor: number;
  vat_number: string | null;
  locale: string;
  settings: MerchantSettings;
  approved_at: Date | null;
  created_at: Date;
}

const DEFAULT_SETTINGS: Omit<Required<MerchantSettings>, 'low_balance_minor'> = {
  auto_dispatch: true,
  return_policy: 'return',
  sms_recipient: true,
  default_package_size: 'small',
  payout_schedule: 'daily',
};

export const settingsOf = (
  merchant: Pick<MerchantRow, 'settings' | 'currency'>,
): Required<MerchantSettings> => ({
  ...DEFAULT_SETTINGS,
  low_balance_minor: LOW_BALANCE[merchant.currency],
  ...merchant.settings,
});

const slugify = (name: string) =>
  name
    .normalize('NFKD')
    .replace(/[^\w\s-]/g, '')
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .slice(0, 40) || 'shop';

export async function createMerchant(
  db: Db,
  input: {
    name: string;
    contactEmail: string;
    contactPhone: string;
    city: CitySlug;
    ownerId: string;
  },
): Promise<MerchantRow> {
  const base = slugify(input.name);
  const taken = await one(db, 'SELECT 1 FROM merchants WHERE slug = $1', [base]);
  const { currency } = cityOf(input.city);
  const merchant = await one<MerchantRow>(
    db,
    `INSERT INTO merchants (id, name, slug, contact_email, contact_phone, city, currency)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
    [
      newId('mer'),
      input.name,
      taken ? `${base}-${randomString(4)}` : base,
      input.contactEmail,
      input.contactPhone,
      input.city,
      currency,
    ],
  );
  await db.query('INSERT INTO merchant_members (merchant_id, user_id, role) VALUES ($1, $2, $3)', [
    merchant!.id,
    input.ownerId,
    'owner',
  ]);
  await db.query('INSERT INTO merchant_wallets (merchant_id) VALUES ($1)', [merchant!.id]);
  await ensureWallet(db, { ownerType: 'merchant', ownerId: merchant!.id, kind: 'main', currency });
  return merchant!;
}

export async function getMerchant(db: Db, id: string, lock = false): Promise<MerchantRow> {
  const row = await one<MerchantRow>(
    db,
    `SELECT * FROM merchants WHERE id = $1 ${lock ? 'FOR UPDATE' : ''}`,
    [id],
  );
  if (!row) throw notFound('That merchant');
  return row;
}

export interface MerchantPatch {
  name?: string;
  contact_email?: string;
  contact_phone?: string;
  vat_number?: string | null;
  locale?: string;
  settings?: MerchantSettings;
}

export async function updateMerchant(db: Db, id: string, patch: MerchantPatch) {
  const current = await getMerchant(db, id, true);
  const set = updateSet({
    ...patch,
    settings: patch.settings
      ? JSON.stringify({ ...current.settings, ...patch.settings })
      : undefined,
  });
  if (set.empty) return current;
  return (await one<MerchantRow>(
    db,
    `UPDATE merchants SET ${set.sql}, updated_at = now() WHERE id = $1 RETURNING *`,
    [id, ...set.params],
  ))!;
}

export async function setMerchantStatus(db: Db, id: string, status: MerchantStatus) {
  const current = await getMerchant(db, id, true);
  if (current.status === status) return current;
  const row = await one<MerchantRow>(
    db,
    `UPDATE merchants SET status = $2, updated_at = now(),
            approved_at = CASE WHEN $2 = 'active' THEN COALESCE(approved_at, now()) ELSE approved_at END
      WHERE id = $1 RETURNING *`,
    [id, status],
  );
  if (status === 'active' && !current.approved_at) {
    await publish(db, 'merchant.approved', { merchantId: id, data: { name: current.name } });
  }
  return row!;
}

/** credit_limit is read by v1, so both columns move together. */
export async function setBilling(
  db: Db,
  id: string,
  input: { billing_mode: BillingMode; credit_limit_minor: number },
) {
  const merchant = await getMerchant(db, id, true);
  if (merchant.billing_mode === 'invoice' && input.billing_mode === 'prepaid') {
    const open = await one<{ count: number }>(
      db,
      `SELECT count(*)::int AS count FROM invoices
        WHERE merchant_id = $1 AND status IN ('issued', 'overdue', 'part_paid')`,
      [id],
    );
    if (open!.count > 0) {
      throw conflict('open_invoices', 'Settle the open invoices before moving to prepaid');
    }
  }
  return (await one<MerchantRow>(
    db,
    `UPDATE merchants SET billing_mode = $2, credit_limit_minor = $3, credit_limit = $4, updated_at = now()
      WHERE id = $1 RETURNING *`,
    [id, input.billing_mode, input.credit_limit_minor, toMajorString(input.credit_limit_minor)],
  ))!;
}

export const creditLimitMinor = (merchant: MerchantRow) =>
  merchant.credit_limit_minor || fromMajor(merchant.credit_limit);

export async function listMerchants(
  db: Db,
  query: { q?: string; city?: string; status?: string; limit: number; cursor?: string },
) {
  const where = new Where()
    .addIf(query.city, 'm.city = ?', query.city)
    .addIf(query.status, 'm.status = ?', query.status);
  if (query.q) {
    const like = `%${query.q}%`;
    where.add(
      '(m.name ILIKE ? OR m.contact_email ILIKE ? OR m.contact_phone LIKE ?)',
      like,
      like,
      like,
    );
  }
  const cursor = decodeCursor(query.cursor);
  if (cursor) where.add(cursorCondition('m'), cursor.at, cursor.id);
  const rows = await many<MerchantRow & { orders_30d: number }>(
    db,
    `SELECT m.*, (SELECT count(*)::int FROM orders o WHERE o.merchant_id = m.id
                     AND o.created_at > now() - interval '30 days') AS orders_30d
       FROM merchants m ${where.sql} ${cursorOrder('m')} LIMIT ${where.param(query.limit + 1)}`,
    where.params,
  );
  return toPage(rows, query.limit);
}

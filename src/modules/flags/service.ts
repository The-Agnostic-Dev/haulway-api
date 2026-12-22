import { createHash } from 'node:crypto';
import { many, one, type Db } from '../../lib/db.js';
import { notFound } from '../../lib/errors.js';

export interface FlagRow {
  key: string;
  description: string;
  enabled: boolean;
  rollout_bps: number;
  cities: string[];
  merchant_ids: string[];
  updated_by: string | null;
  updated_at: Date;
}

/** The same merchant always lands in the same bucket for one flag, 0 to 9999. */
export function bucketOf(key: string, merchantId: string): number {
  return createHash('sha256').update(`${key}:${merchantId}`).digest().readUInt32BE(0) % 10_000;
}

/** Off beats everything. Then named merchants, then the city list, then the percentage. */
export function isOn(flag: FlagRow, subject: { merchantId: string; city: string }): boolean {
  if (!flag.enabled) return false;
  if (flag.merchant_ids.includes(subject.merchantId)) return true;
  if (flag.cities.length > 0 && !flag.cities.includes(subject.city)) return false;
  return bucketOf(flag.key, subject.merchantId) < flag.rollout_bps;
}

export const listFlags = (db: Db) => many<FlagRow>(db, 'SELECT * FROM feature_flags ORDER BY key');

export async function flagsFor(db: Db, subject: { merchantId: string; city: string }) {
  return Object.fromEntries((await listFlags(db)).map((f) => [f.key, isOn(f, subject)]));
}

export async function flagOn(db: Db, key: string, subject: { merchantId: string; city: string }) {
  const flag = await one<FlagRow>(db, 'SELECT * FROM feature_flags WHERE key = $1', [key]);
  return flag !== null && isOn(flag, subject);
}

export async function saveFlag(
  db: Db,
  key: string,
  patch: Partial<Pick<FlagRow, 'enabled' | 'rollout_bps' | 'cities' | 'merchant_ids'>>,
  by: string,
): Promise<FlagRow> {
  const flag = await one<FlagRow>(db, 'SELECT * FROM feature_flags WHERE key = $1', [key]);
  if (!flag) throw notFound('That flag');
  const next = { ...flag, ...patch };
  return (await one<FlagRow>(
    db,
    `UPDATE feature_flags SET enabled = $2, rollout_bps = $3, cities = $4, merchant_ids = $5, updated_by = $6,
            updated_at = now() WHERE key = $1 RETURNING *`,
    [key, next.enabled, next.rollout_bps, next.cities, next.merchant_ids, by],
  ))!;
}

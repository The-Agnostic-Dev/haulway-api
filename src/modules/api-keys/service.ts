import { many, one, type Db } from '../../lib/db.js';
import { notFound } from '../../lib/errors.js';
import { newId, randomString, sha256 } from '../../lib/ids.js';
import type { ApiKeyActor } from '../../http/actor.js';

export const SCOPES = [
  'orders:read',
  'orders:write',
  'wallet:read',
  'webhooks:write',
  'reports:read',
] as const;
export type Scope = (typeof SCOPES)[number];

export interface ApiKeyRow {
  id: string;
  merchant_id: string;
  label: string;
  prefix: string;
  scopes: string[];
  last_used_at: Date | null;
  revoked_at: Date | null;
  created_at: Date;
}

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

export async function createApiKey(
  db: Db,
  input: { merchantId: string; label: string; scopes: Scope[]; createdBy?: string },
): Promise<{ row: ApiKeyRow; secret: string }> {
  const secret = `hw_test_${randomString(36, BASE62)}`;
  const row = await one<ApiKeyRow>(
    db,
    `INSERT INTO api_keys (id, merchant_id, label, prefix, key_hash, scopes, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
    [
      newId('key'),
      input.merchantId,
      input.label,
      secret.slice(0, 14),
      sha256(secret),
      input.scopes,
      input.createdBy ?? null,
    ],
  );
  return { row: row!, secret };
}

export const listApiKeys = (db: Db, merchantId: string) =>
  many<ApiKeyRow>(
    db,
    'SELECT * FROM api_keys WHERE merchant_id = $1 ORDER BY revoked_at NULLS FIRST, created_at DESC',
    [merchantId],
  );

export async function revokeApiKey(db: Db, merchantId: string, id: string): Promise<ApiKeyRow> {
  const row = await one<ApiKeyRow>(
    db,
    `UPDATE api_keys SET revoked_at = COALESCE(revoked_at, now())
      WHERE id = $1 AND merchant_id = $2 RETURNING *`,
    [id, merchantId],
  );
  if (!row) throw notFound('That API key');
  return row;
}

export async function findActorByApiKey(db: Db, secret: string): Promise<ApiKeyActor | null> {
  const row = await one<ApiKeyRow & { merchant_status: string }>(
    db,
    `SELECT k.*, m.status AS merchant_status FROM api_keys k JOIN merchants m ON m.id = k.merchant_id
      WHERE k.key_hash = $1 AND k.revoked_at IS NULL`,
    [sha256(secret)],
  );
  if (!row || row.merchant_status === 'suspended') return null;
  // One write a minute is enough to answer "is this key still in use?".
  await db.query(
    `UPDATE api_keys SET last_used_at = now()
      WHERE id = $1 AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')`,
    [row.id],
  );
  return { kind: 'api_key', keyId: row.id, merchantId: row.merchant_id, scopes: row.scopes };
}

import type { FastifyReply, FastifyRequest } from 'fastify';
import { pool, one, type Db } from '../../lib/db.js';
import { badRequest, conflict, unprocessable } from '../../lib/errors.js';
import { sha256 } from '../../lib/ids.js';

interface StoredKey {
  request_hash: string;
  status_code: number | null;
  response: unknown;
  created_at: Date;
}

/** A key whose request never finished (the process died) can be taken over after this long. */
const ABANDONED_AFTER_SECONDS = 60;

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, stable(v)]),
    );
  }
  return value;
}

export const requestHash = (route: string, body: unknown) =>
  sha256(`${route}\n${JSON.stringify(stable(body ?? null))}`);

/**
 * Runs `handler` once per Idempotency-Key and scope (merchant). A repeat with the same body gets the
 * first answer back, a repeat with another body is refused. Without a key it just runs.
 */
export async function withIdempotency<T>(
  req: FastifyRequest,
  reply: FastifyReply,
  scope: string,
  handler: () => Promise<{ status: number; body: T }>,
) {
  const key = req.headers['idempotency-key'];
  if (key === undefined) {
    const result = await handler();
    return reply.status(result.status).send(result.body);
  }
  if (typeof key !== 'string' || key.length < 8 || key.length > 120) {
    throw badRequest('invalid_idempotency_key', 'Idempotency-Key must be 8 to 120 characters');
  }

  const hash = requestHash(`${req.method} ${req.routeOptions.url}`, req.body);
  const claimed = await claim(pool, scope, key, hash);
  if (!claimed) {
    const stored = await one<StoredKey>(
      pool,
      'SELECT * FROM idempotency_keys WHERE scope = $1 AND key = $2',
      [scope, key],
    );
    if (!stored) throw conflict('request_in_progress', 'Try this request again in a moment');
    if (stored.request_hash !== hash) {
      throw unprocessable('idempotency_key_reused', 'This key was used for a different request');
    }
    if (stored.status_code === null) {
      throw conflict('request_in_progress', 'The first request with this key is still running');
    }
    return reply
      .status(stored.status_code)
      .header('idempotent-replayed', 'true')
      .send(stored.response);
  }

  try {
    const result = await handler();
    await pool.query(
      'UPDATE idempotency_keys SET status_code = $3, response = $4 WHERE scope = $1 AND key = $2',
      [scope, key, result.status, JSON.stringify(result.body)],
    );
    return reply.status(result.status).send(result.body);
  } catch (error) {
    // Nothing was created, so the same key may be tried again.
    await pool.query('DELETE FROM idempotency_keys WHERE scope = $1 AND key = $2', [scope, key]);
    throw error;
  }
}

async function claim(db: Db, scope: string, key: string, hash: string): Promise<boolean> {
  const { rowCount } = await db.query(
    `INSERT INTO idempotency_keys (scope, key, request_hash) VALUES ($1, $2, $3)
     ON CONFLICT (scope, key) DO UPDATE SET request_hash = excluded.request_hash, created_at = now()
       WHERE idempotency_keys.status_code IS NULL
         AND idempotency_keys.created_at < now() - make_interval(secs => $4)`,
    [scope, key, hash, ABANDONED_AFTER_SECONDS],
  );
  return rowCount === 1;
}

export async function purgeIdempotencyKeys(db: Db, olderThanDays = 3): Promise<number> {
  const { rowCount } = await db.query(
    'DELETE FROM idempotency_keys WHERE created_at < now() - make_interval(days => $1)',
    [olderThanDays],
  );
  return rowCount ?? 0;
}

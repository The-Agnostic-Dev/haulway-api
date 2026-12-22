import pg from 'pg';
import { config } from './config.js';
import { logger } from './logger.js';

// bigint columns hold minor units, which stay far below 2^53.
pg.types.setTypeParser(pg.types.builtins.INT8, (value) => Number(value));
// Dates without a time are business dates: keep them as 'YYYY-MM-DD'.
pg.types.setTypeParser(pg.types.builtins.DATE, (value) => value);

export interface Db {
  query<T extends pg.QueryResultRow = any>(
    sql: string,
    params?: unknown[],
  ): Promise<pg.QueryResult<T>>;
}

export const pool = new pg.Pool({
  connectionString: config.DATABASE_URL,
  max: config.DATABASE_POOL_MAX,
  idleTimeoutMillis: 30_000,
});

pool.on('error', (error) => logger.error({ err: error }, 'idle database client failed'));

export async function tx<T>(fn: (db: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function one<T extends pg.QueryResultRow = any>(
  db: Db,
  sql: string,
  params: unknown[] = [],
): Promise<T | null> {
  const { rows } = await db.query<T>(sql, params);
  return rows[0] ?? null;
}

export async function many<T extends pg.QueryResultRow = any>(
  db: Db,
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  const { rows } = await db.query<T>(sql, params);
  return rows;
}

/** Builds `SET a = $2, b = $3` for the keys that are present. The first parameter is the id. */
export function updateSet(values: Record<string, unknown>, offset = 1) {
  const keys = Object.keys(values).filter((key) => values[key] !== undefined);
  return {
    sql: keys.map((key, i) => `${key} = $${i + 1 + offset}`).join(', '),
    params: keys.map((key) => values[key]),
    empty: keys.length === 0,
  };
}

/** Collects WHERE conditions and their parameters. */
export class Where {
  readonly params: unknown[] = [];
  private readonly parts: string[] = [];

  add(condition: string, ...values: unknown[]) {
    let sql = condition;
    for (const value of values) {
      this.params.push(value);
      sql = sql.replace('?', `$${this.params.length}`);
    }
    this.parts.push(sql);
    return this;
  }

  addIf(present: unknown, condition: string, ...values: unknown[]) {
    if (present !== undefined && present !== null && present !== '') this.add(condition, ...values);
    return this;
  }

  param(value: unknown) {
    this.params.push(value);
    return `$${this.params.length}`;
  }

  get sql() {
    return this.parts.length ? `WHERE ${this.parts.join(' AND ')}` : '';
  }
}

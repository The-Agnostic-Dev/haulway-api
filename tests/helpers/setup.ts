import pg from 'pg';
import { afterAll } from 'vitest';
import { ADMIN_URL, TEMPLATE, urlFor } from './global-setup.js';

const database = `haulway_test_${process.env.VITEST_POOL_ID}`;
const admin = new pg.Client(ADMIN_URL);
await admin.connect();
await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
await admin.query(`CREATE DATABASE ${database} TEMPLATE ${TEMPLATE}`);
await admin.end();

process.env.DATABASE_URL = urlFor(database);
process.env.LOG_LEVEL = 'silent';
process.env.RATE_LIMIT_PER_MINUTE = '100000';

const { registerHandlers } = await import('../../src/worker/handlers.js');
registerHandlers();

afterAll(async () => {
  const { pool } = await import('../../src/lib/db.js');
  await pool.end();
});

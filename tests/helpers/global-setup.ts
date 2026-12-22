import pg from 'pg';

export const ADMIN_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://haulway:haulway@localhost:5432/haulway';
export const TEMPLATE = 'haulway_test_template';

export const urlFor = (database: string) => {
  const url = new URL(ADMIN_URL);
  url.pathname = `/${database}`;
  return url.toString();
};

/** One migrated database with zones and prices. Every test file starts from its own copy. */
export default async function setup() {
  const admin = new pg.Client(ADMIN_URL);
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${TEMPLATE} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${TEMPLATE}`);
  await admin.end();

  process.env.DATABASE_URL = urlFor(TEMPLATE);
  const { pool } = await import('../../src/lib/db.js');
  const { migrate } = await import('../../src/lib/migrate.js');
  const { seedReference } = await import('../../src/seed/reference.js');
  await migrate(pool);
  await seedReference(pool, new Date());
  // Bookings must work at any hour and on Christmas Day too. Opening hours have their own test.
  await pool.query(
    `UPDATE service_windows SET opens_at = '00:00', closes_at = '23:59:59', cutoff_at = NULL`,
  );
  await pool.query(`DELETE FROM holidays WHERE day BETWEEN current_date - 2 AND current_date + 2`);
  await pool.end();
}

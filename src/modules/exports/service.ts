import { config } from '../../lib/config.js';
import { toCsv } from '../../lib/csv.js';
import { many, one, pool, type Db } from '../../lib/db.js';
import { conflict, notFound } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { enqueue } from '../jobs/queue.js';
import { sendNotification } from '../notifications/service.js';
import { REPORTS, type ReportInput } from '../reports/definitions.js';

export interface ExportRow {
  id: string;
  kind: string;
  requested_by: string;
  merchant_id: string | null;
  params: ReportInput;
  status: 'queued' | 'running' | 'ready' | 'failed' | 'expired';
  row_count: number | null;
  content: string | null;
  error: string | null;
  expires_at: Date | null;
  finished_at: Date | null;
  created_at: Date;
}

const KEEP_DAYS = 7;

/** For periods too long to wait for in the browser. The file is emailed as a link. */
export async function requestExport(
  db: Db,
  input: { kind: string; userId: string; params: ReportInput },
): Promise<ExportRow> {
  if (!REPORTS[input.kind]) throw notFound('That report');
  const running = await one<{ count: number }>(
    db,
    `SELECT count(*)::int AS count FROM exports WHERE requested_by = $1 AND status IN ('queued', 'running')`,
    [input.userId],
  );
  if (running!.count >= 3)
    throw conflict('too_many_exports', 'Wait for one of your exports to finish');
  const row = (await one<ExportRow>(
    db,
    `INSERT INTO exports (id, kind, requested_by, merchant_id, params) VALUES ($1, $2, $3, $4, $5) RETURNING *`,
    [newId('exp'), input.kind, input.userId, input.params.merchantId, JSON.stringify(input.params)],
  ))!;
  await enqueue(db, 'export.run', { exportId: row.id }, { dedupeKey: row.id, maxAttempts: 3 });
  return row;
}

export async function runExport(exportId: string) {
  const row = await one<ExportRow>(
    pool,
    `UPDATE exports SET status = 'running', error = NULL WHERE id = $1 AND status IN ('queued', 'running', 'failed') RETURNING *`,
    [exportId],
  );
  if (!row) return;
  try {
    const { rows, columns } = await REPORTS[row.kind]!.run(pool, row.params);
    await pool.query(
      `UPDATE exports SET status = 'ready', content = $2, row_count = $3, finished_at = now(),
              expires_at = now() + make_interval(days => $4) WHERE id = $1`,
      [row.id, toCsv(rows, columns), rows.length, KEEP_DAYS],
    );
  } catch (error) {
    await pool.query(`UPDATE exports SET status = 'failed', error = $2 WHERE id = $1`, [
      row.id,
      (error as Error).message,
    ]);
    throw error;
  }
  const user = await one<{ email: string }>(pool, 'SELECT email FROM users WHERE id = $1', [
    row.requested_by,
  ]);
  await sendNotification(pool, {
    channel: 'email',
    template: 'export_ready',
    recipient: user!.email,
    userId: row.requested_by,
    dedupeKey: `export:${row.id}`,
    data: {
      kind: REPORTS[row.kind]!.title.toLowerCase(),
      link: `${config.PUBLIC_WEB_URL}/exports/${row.id}`,
    },
  });
}

export const listExports = (db: Db, userId: string) =>
  many<ExportRow>(
    db,
    `SELECT id, kind, requested_by, merchant_id, params, status, row_count, error, expires_at, finished_at, created_at
       FROM exports WHERE requested_by = $1 ORDER BY created_at DESC, id DESC LIMIT 30`,
    [userId],
  );

export async function downloadExport(db: Db, userId: string, id: string): Promise<ExportRow> {
  const row = await one<ExportRow>(
    db,
    'SELECT * FROM exports WHERE id = $1 AND requested_by = $2',
    [id, userId],
  );
  if (!row) throw notFound('That export');
  if (row.status !== 'ready') throw conflict('not_ready', `This export is ${row.status}`);
  return row;
}

export async function expireExports(db: Db): Promise<number> {
  const { rowCount } = await db.query(
    `UPDATE exports SET status = 'expired', content = NULL WHERE status = 'ready' AND expires_at < now()`,
  );
  return rowCount ?? 0;
}

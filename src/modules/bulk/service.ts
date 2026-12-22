import { many, one, pool, tx, type Db } from '../../lib/db.js';
import { AppError, conflict, notFound } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { enqueue } from '../jobs/queue.js';
import { getMerchant } from '../merchants/service.js';
import { createOrderIn } from '../orders/create.js';
import { defaultStore, getStore } from '../stores/service.js';
import { parseUpload, type BulkRow } from './parse.js';

export interface UploadRow {
  id: string;
  merchant_id: string;
  store_id: string;
  filename: string;
  status: 'validating' | 'ready' | 'processing' | 'done' | 'cancelled';
  total_rows: number;
  valid_rows: number;
  created_orders: number;
  created_by: string | null;
  created_at: Date;
  finished_at: Date | null;
}

export interface UploadLine {
  row_number: number;
  raw: Record<string, string> & { __value?: BulkRow };
  errors: string[];
  order_id: string | null;
}

export async function createUpload(input: {
  merchantId: string;
  storeId?: string;
  filename: string;
  content: string;
  userId: string | null;
}): Promise<UploadRow> {
  return tx(async (db) => {
    const merchant = await getMerchant(db, input.merchantId);
    const store = input.storeId
      ? await getStore(db, merchant.id, input.storeId)
      : await defaultStore(db, merchant.id);
    const parsed = parseUpload(input.content, merchant.city);
    const valid = parsed.filter((r) => r.value).length;
    const upload = (await one<UploadRow>(
      db,
      `INSERT INTO bulk_uploads (id, merchant_id, store_id, filename, status, total_rows, valid_rows, created_by)
       VALUES ($1, $2, $3, $4, 'ready', $5, $6, $7) RETURNING *`,
      [newId('upl'), merchant.id, store.id, input.filename, parsed.length, valid, input.userId],
    ))!;
    for (const line of parsed) {
      await db.query(
        'INSERT INTO bulk_upload_rows (upload_id, row_number, raw, errors) VALUES ($1, $2, $3, $4)',
        [
          upload.id,
          line.row,
          JSON.stringify({ ...line.raw, __value: line.value }),
          JSON.stringify(line.errors),
        ],
      );
    }
    return upload;
  });
}

export async function getUpload(db: Db, merchantId: string, id: string) {
  const upload = await one<UploadRow>(
    db,
    'SELECT * FROM bulk_uploads WHERE id = $1 AND merchant_id = $2',
    [id, merchantId],
  );
  if (!upload) throw notFound('That upload');
  const lines = await many<UploadLine & { order_code: string | null }>(
    db,
    `SELECT r.row_number, r.raw, r.errors, r.order_id, o.code AS order_code
       FROM bulk_upload_rows r LEFT JOIN orders o ON o.id = r.order_id WHERE r.upload_id = $1 ORDER BY r.row_number`,
    [id],
  );
  return { upload, lines };
}

export const listUploads = (db: Db, merchantId: string) =>
  many<UploadRow>(
    db,
    'SELECT * FROM bulk_uploads WHERE merchant_id = $1 ORDER BY created_at DESC, id DESC LIMIT 50',
    [merchantId],
  );

export async function confirmUpload(merchantId: string, id: string): Promise<UploadRow> {
  return tx(async (db) => {
    const upload = await one<UploadRow>(
      db,
      'SELECT * FROM bulk_uploads WHERE id = $1 AND merchant_id = $2 FOR UPDATE',
      [id, merchantId],
    );
    if (!upload) throw notFound('That upload');
    if (upload.status !== 'ready')
      throw conflict('already_confirmed', 'This upload was already confirmed');
    if (upload.valid_rows === 0)
      throw conflict('nothing_to_book', 'No row can be booked. Fix the file first');
    const updated = await one<UploadRow>(
      db,
      `UPDATE bulk_uploads SET status = 'processing' WHERE id = $1 RETURNING *`,
      [id],
    );
    await enqueue(db, 'bulk.process', { uploadId: id }, { dedupeKey: id });
    return updated!;
  });
}

/**
 * Job. Each row is its own transaction that also marks the row, so a job that is run again carries on
 * after the last booked row. A row that cannot be booked keeps its reason and the others go on.
 */
export async function processUpload(uploadId: string) {
  const upload = await one<UploadRow>(pool, 'SELECT * FROM bulk_uploads WHERE id = $1', [uploadId]);
  if (!upload || upload.status !== 'processing') return;
  const lines = await many<UploadLine>(
    pool,
    `SELECT * FROM bulk_upload_rows WHERE upload_id = $1 AND order_id IS NULL AND errors = '[]'::jsonb ORDER BY row_number`,
    [uploadId],
  );
  for (const line of lines) {
    const value = line.raw.__value!;
    try {
      await tx(async (db) => {
        const fresh = await one<{ order_id: string | null }>(
          db,
          'SELECT order_id FROM bulk_upload_rows WHERE upload_id = $1 AND row_number = $2 FOR UPDATE',
          [uploadId, line.row_number],
        );
        if (fresh?.order_id) return;
        const { order } = await createOrderIn(
          db,
          {
            merchantId: upload.merchant_id,
            storeId: upload.store_id,
            recipientName: value.recipient_name,
            recipientPhone: value.recipient_phone,
            dropoffAddress: value.address,
            dropoff: { lat: value.lat, lng: value.lng },
            dropoffNote: value.note,
            packageSize: value.size,
            service: 'standard',
            codMinor: value.cod_minor,
            declaredValueMinor: value.declared_value_minor,
            merchantReference: value.reference,
          },
          { type: 'merchant', id: upload.created_by },
          upload.created_by,
        );
        await db.query(
          'UPDATE bulk_upload_rows SET order_id = $3 WHERE upload_id = $1 AND row_number = $2',
          [uploadId, line.row_number, order.id],
        );
      });
    } catch (error) {
      // Something about this row. Anything else (the database is away) fails the job, to try again.
      if (!(error instanceof AppError) || error.status >= 500) throw error;
      await pool.query(
        'UPDATE bulk_upload_rows SET errors = $3 WHERE upload_id = $1 AND row_number = $2',
        [uploadId, line.row_number, JSON.stringify([error.message])],
      );
    }
  }
  await pool.query(
    `UPDATE bulk_uploads SET status = 'done', finished_at = now(),
            created_orders = (SELECT count(*) FROM bulk_upload_rows WHERE upload_id = $1 AND order_id IS NOT NULL)
      WHERE id = $1`,
    [uploadId],
  );
}

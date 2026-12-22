import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireMerchant } from '../../http/actor.js';
import { csv, data } from '../../http/reply.js';
import { pool } from '../../lib/db.js';
import { idParam, parse, trimmed } from '../../lib/validate.js';
import { TEMPLATE_CSV } from './parse.js';
import { confirmUpload, createUpload, getUpload, listUploads, type UploadRow } from './service.js';

const present = (u: UploadRow) => ({
  id: u.id,
  store_id: u.store_id,
  filename: u.filename,
  status: u.status,
  total_rows: u.total_rows,
  valid_rows: u.valid_rows,
  created_orders: u.created_orders,
  created_at: u.created_at,
  finished_at: u.finished_at,
});

export async function bulkRoutes(app: FastifyInstance) {
  app.get('/v2/bulk-uploads/template.csv', async (_req, reply) =>
    csv(reply, 'haulway-bulk-template.csv', TEMPLATE_CSV),
  );

  app.get('/v2/bulk-uploads', async (req) =>
    data((await listUploads(pool, requireMerchant(req).merchantId)).map(present)),
  );

  app.post('/v2/bulk-uploads', { bodyLimit: 2 * 1024 * 1024 }, async (req, reply) => {
    const actor = requireMerchant(req, { role: 'staff' });
    const body = parse(
      z.object({
        filename: trimmed(200),
        content: z.string().min(1).max(1_500_000),
        store_id: z.string().optional(),
      }),
      req.body,
    );
    const upload = await createUpload({
      merchantId: actor.merchantId,
      storeId: body.store_id,
      filename: body.filename,
      content: body.content,
      userId: 'userId' in actor ? actor.userId : null,
    });
    return reply.status(201).send(data(present(upload)));
  });

  app.get('/v2/bulk-uploads/:id', async (req) => {
    const actor = requireMerchant(req);
    const { upload, lines } = await getUpload(
      pool,
      actor.merchantId,
      parse(idParam, req.params).id,
    );
    return data({
      ...present(upload),
      rows: lines.map((l) => ({
        row: l.row_number,
        recipient_name: l.raw.recipient_name ?? l.raw.name ?? l.raw.customer ?? '',
        address: l.raw.address ?? l.raw.delivery_address ?? '',
        errors: l.errors,
        order: l.order_id && { id: l.order_id, code: l.order_code },
      })),
    });
  });

  app.post('/v2/bulk-uploads/:id/confirm', async (req, reply) => {
    const actor = requireMerchant(req, { role: 'staff' });
    const upload = await confirmUpload(actor.merchantId, parse(idParam, req.params).id);
    return reply.status(202).send(data(present(upload)));
  });
}

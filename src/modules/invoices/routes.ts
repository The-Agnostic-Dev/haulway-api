import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { merchantFilter, requireStaff } from '../../http/actor.js';
import { csv, data, paged } from '../../http/reply.js';
import { toCsv } from '../../lib/csv.js';
import { pool } from '../../lib/db.js';
import { conflict } from '../../lib/errors.js';
import { toMajorString } from '../../lib/money.js';
import { pageQuery } from '../../lib/pagination.js';
import { dayString, idParam, minorAmount, parse, trimmed } from '../../lib/validate.js';
import { audit } from '../audit/index.js';
import {
  getInvoice,
  issueInvoice,
  listInvoices,
  recordInvoicePayment,
  type InvoiceRow,
} from './service.js';

const present = (i: InvoiceRow & { merchant_name?: string }) => ({
  id: i.id,
  number: i.number,
  merchant: { id: i.merchant_id, name: i.merchant_name },
  currency: i.currency,
  period_start: i.period_start,
  period_end: i.period_end,
  subtotal_minor: i.subtotal_minor,
  vat_minor: i.vat_minor,
  total_minor: i.total_minor,
  paid_minor: i.paid_minor,
  open_minor: i.total_minor - i.paid_minor,
  status: i.status,
  issued_at: i.issued_at,
  due_on: i.due_on,
  paid_at: i.paid_at,
});

export async function invoiceRoutes(app: FastifyInstance) {
  app.get('/v2/invoices', async (req) => {
    const query = parse(
      pageQuery.extend({
        status: z.enum(['issued', 'part_paid', 'paid', 'overdue', 'void']).optional(),
        merchant_id: z.string().optional(),
      }),
      req.query,
    );
    const { merchant_id, ...rest } = query;
    return paged(
      await listInvoices(pool, { ...rest, merchantId: merchantFilter(req, merchant_id) }),
      present,
    );
  });

  app.get('/v2/invoices/:id', async (req) => {
    const { invoice, lines } = await getInvoice(
      pool,
      parse(idParam, req.params).id,
      merchantFilter(req),
    );
    return data({ ...present(invoice), lines });
  });

  app.get('/v2/invoices/:id/lines.csv', async (req, reply) => {
    const { invoice, lines } = await getInvoice(
      pool,
      parse(idParam, req.params).id,
      merchantFilter(req),
    );
    return csv(
      reply,
      `${invoice.number}.csv`,
      toCsv(lines, [
        { header: 'Description', value: (l) => l.description },
        { header: 'Quantity', value: (l) => l.quantity },
        { header: `Amount (${invoice.currency})`, value: (l) => toMajorString(l.amount_minor) },
      ]),
    );
  });

  app.post('/v2/ops/merchants/:id/invoices', async (req, reply) => {
    const actor = requireStaff(req, 'finance');
    const { id } = parse(idParam, req.params);
    const body = parse(z.object({ start: dayString, end: dayString }), req.body);
    const invoice = await issueInvoice(id, body);
    if (!invoice) throw conflict('nothing_to_bill', 'There is nothing to bill in this period');
    await audit(pool, actor, {
      action: 'invoice.issued',
      entityType: 'merchant',
      entityId: id,
      after: { number: invoice.number, total_minor: invoice.total_minor },
    });
    return reply.status(201).send(data(present(invoice)));
  });

  app.post('/v2/ops/invoices/:id/payments', async (req, reply) => {
    const actor = requireStaff(req, 'finance');
    const { id } = parse(idParam, req.params);
    const body = parse(
      z.object({ amount_minor: minorAmount.min(1), reference: trimmed(80, 3) }),
      req.body,
    );
    const invoice = await recordInvoicePayment(id, {
      amountMinor: body.amount_minor,
      reference: body.reference,
      by: actor.userId,
    });
    await audit(pool, actor, {
      action: 'invoice.payment_recorded',
      entityType: 'merchant',
      entityId: invoice.merchant_id,
      after: { number: invoice.number, ...body },
    });
    return reply.status(201).send(data(present(invoice)));
  });
}

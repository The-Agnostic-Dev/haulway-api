import type pg from 'pg';
import { config } from '../../lib/config.js';
import { many, one, pool, tx, Where, type Db } from '../../lib/db.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { formatMoney, type Currency } from '../../lib/money.js';
import { cursorCondition, cursorOrder, decodeCursor, toPage } from '../../lib/pagination.js';
import { businessDate, shiftDay, startOfBusinessDay } from '../../lib/time.js';
import { addWorkingDays } from '../calendar/service.js';
import { publish } from '../events/bus.js';
import { postJournal } from '../ledger/journal.js';
import { merchantMain, platform } from '../ledger/wallets.js';
import { getMerchant, type MerchantRow } from '../merchants/service.js';
import { preferences, sendNotification } from '../notifications/service.js';
import { splitVat } from '../orders/charges.js';

export type InvoiceStatus = 'draft' | 'issued' | 'part_paid' | 'paid' | 'overdue' | 'void';

export interface InvoiceRow {
  id: string;
  number: string;
  merchant_id: string;
  currency: Currency;
  period_start: string;
  period_end: string;
  subtotal_minor: number;
  vat_minor: number;
  total_minor: number;
  paid_minor: number;
  status: InvoiceStatus;
  issued_at: Date | null;
  due_on: string | null;
  paid_at: Date | null;
  created_at: Date;
}

export interface InvoiceLine {
  id: number;
  order_id: string | null;
  description: string;
  quantity: number;
  unit_minor: number;
  amount_minor: number;
}

/** Everything the merchant's wallet was charged in the period. */
const chargesInPeriod = (db: Db, merchantId: string, from: Date, to: Date) =>
  many<{
    journal_id: string;
    kind: string;
    description: string;
    order_id: string | null;
    amount_minor: number;
  }>(
    db,
    `SELECT j.id AS journal_id, j.kind, j.description, j.order_id, (-e.amount_minor)::bigint AS amount_minor
       FROM ledger_entries e JOIN ledger_journals j ON j.id = e.journal_id JOIN wallets w ON w.id = e.wallet_id
      WHERE w.owner_type = 'merchant' AND w.owner_id = $1 AND w.kind = 'main'
        AND j.kind IN ('delivery_fee', 'waiting_fee', 'delivery_fee_refund')
        AND e.created_at >= $2 AND e.created_at < $3 ORDER BY e.id`,
    [merchantId, from, to],
  );

async function nextNumber(db: pg.PoolClient, periodEnd: string): Promise<string> {
  // The lock keeps two invoices of the same month from getting the same number.
  const stem = `HW-${periodEnd.slice(0, 7).replace('-', '')}`;
  await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [stem]);
  const last = await one<{ number: string }>(
    db,
    `SELECT number FROM invoices WHERE number LIKE $1 ORDER BY number DESC LIMIT 1`,
    [`${stem}-%`],
  );
  const next = last ? Number(last.number.slice(-4)) + 1 : 1;
  return `${stem}-${String(next).padStart(4, '0')}`;
}

/** Invoices a period (first and last day included). Returns null when there is nothing to bill. */
export async function issueInvoice(
  merchantId: string,
  period: { start: string; end: string },
): Promise<InvoiceRow | null> {
  if (period.end < period.start)
    throw badRequest('invalid_period', 'The period ends before it starts');
  return tx(async (db) => {
    const merchant = await getMerchant(db, merchantId, true);
    const charges = await chargesInPeriod(
      db,
      merchantId,
      startOfBusinessDay(period.start, merchant.city),
      startOfBusinessDay(shiftDay(period.end, 1), merchant.city),
    );
    const total = charges.reduce((sum, c) => sum + c.amount_minor, 0);
    const existing = await one<InvoiceRow>(
      db,
      'SELECT * FROM invoices WHERE merchant_id = $1 AND period_start = $2 AND period_end = $3',
      [merchantId, period.start, period.end],
    );
    if (existing) {
      if (!['issued', 'overdue', 'part_paid', 'paid'].includes(existing.status)) return existing;
      const { netMinor, vatMinor } = splitVat(total, merchant.city);
      const settled = existing.paid_minor > 0 && existing.paid_minor >= total;
      const status: InvoiceStatus = settled
        ? 'paid'
        : existing.paid_minor > 0
          ? existing.status === 'overdue'
            ? 'overdue'
            : 'part_paid'
          : existing.status === 'overdue'
            ? 'overdue'
            : 'issued';
      const invoice = (await one<InvoiceRow>(
        db,
        `UPDATE invoices
            SET subtotal_minor = $2, vat_minor = $3, total_minor = $4, status = $5,
                paid_at = CASE WHEN $6 THEN COALESCE(paid_at, now()) ELSE NULL END
          WHERE id = $1 RETURNING *`,
        [existing.id, netMinor, vatMinor, total, status, status === 'paid'],
      ))!;
      await db.query('DELETE FROM invoice_lines WHERE invoice_id = $1', [invoice.id]);
      for (const charge of charges) {
        await db.query(
          `INSERT INTO invoice_lines (invoice_id, order_id, description, quantity, unit_minor, amount_minor)
           VALUES ($1, $2, $3, 1, $4, $4)`,
          [invoice.id, charge.order_id, charge.description, charge.amount_minor],
        );
      }
      await emailInvoice(
        db,
        merchant,
        invoice,
        'invoice_issued',
        `${invoice.id}:${invoice.total_minor}`,
      );
      return invoice;
    }
    if (total <= 0) return null;
    const { netMinor, vatMinor } = splitVat(total, merchant.city);
    const today = businessDate(new Date(), merchant.city);
    const dueOn = await addWorkingDays(
      db,
      merchant.city,
      shiftDay(today, config.INVOICE_DUE_DAYS - 1),
      1,
    );
    const invoice = (await one<InvoiceRow>(
      db,
      `INSERT INTO invoices (id, number, merchant_id, currency, period_start, period_end, subtotal_minor, vat_minor,
                             total_minor, status, issued_at, due_on)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'issued', now(), $10) RETURNING *`,
      [
        newId('inv'),
        await nextNumber(db, period.end),
        merchantId,
        merchant.currency,
        period.start,
        period.end,
        netMinor,
        vatMinor,
        total,
        dueOn,
      ],
    ))!;
    for (const charge of charges) {
      await db.query(
        `INSERT INTO invoice_lines (invoice_id, order_id, description, quantity, unit_minor, amount_minor)
         VALUES ($1, $2, $3, 1, $4, $4)`,
        [invoice.id, charge.order_id, charge.description, charge.amount_minor],
      );
    }
    await publish(db, 'invoice.issued', {
      merchantId,
      data: {
        invoice_id: invoice.id,
        number: invoice.number,
        amount_minor: total,
        currency: invoice.currency,
      },
    });
    await emailInvoice(db, merchant, invoice, 'invoice_issued');
    return invoice;
  });
}

async function emailInvoice(
  db: Db,
  merchant: MerchantRow,
  invoice: InvoiceRow,
  template: 'invoice_issued' | 'invoice_reminder',
  dedupe: string = invoice.id,
) {
  if (template === 'invoice_issued' && !(await preferences(db, merchant.id)).invoice) return;
  await sendNotification(db, {
    channel: 'email',
    template,
    recipient: merchant.contact_email,
    dedupeKey: `${template}:${dedupe}`,
    data: {
      number: invoice.number,
      period: `${invoice.period_start} to ${invoice.period_end}`,
      amount_minor: invoice.total_minor - invoice.paid_minor,
      currency: invoice.currency,
      due_on: invoice.due_on,
      link: `${config.PUBLIC_WEB_URL}/m/invoices/${invoice.id}`,
    },
  });
}

/** Monthly job, on the first: last month for every merchant on invoice. */
export async function issueMonthly(city: string, today: string): Promise<number> {
  const end = shiftDay(`${today.slice(0, 7)}-01`, -1);
  const start = `${end.slice(0, 7)}-01`;
  const merchants = await many<{ id: string }>(
    pool,
    `SELECT id FROM merchants WHERE city = $1 AND billing_mode = 'invoice' ORDER BY id`,
    [city],
  );
  let issued = 0;
  for (const { id } of merchants) if (await issueInvoice(id, { start, end })) issued += 1;
  return issued;
}

/** Finance records a bank transfer. It tops the wallet back up, which frees the credit. */
export async function recordInvoicePayment(
  id: string,
  input: { amountMinor: number; reference: string; by: string },
): Promise<InvoiceRow> {
  return tx(async (db) => {
    const invoice = await one<InvoiceRow>(db, 'SELECT * FROM invoices WHERE id = $1 FOR UPDATE', [
      id,
    ]);
    if (!invoice) throw notFound('That invoice');
    if (!['issued', 'part_paid', 'overdue'].includes(invoice.status)) {
      throw conflict('not_payable', `This invoice is ${invoice.status}`);
    }
    const left = invoice.total_minor - invoice.paid_minor;
    if (input.amountMinor > left) {
      throw badRequest('too_much', `Only ${formatMoney(left, invoice.currency)} is open`, {
        open_minor: left,
      });
    }
    const journal = await postJournal(db, {
      kind: 'invoice_payment',
      reference: `${invoice.number}:${input.reference}`,
      description: `Payment for invoice ${invoice.number}`,
      createdBy: input.by,
      movements: [
        {
          wallet: merchantMain(invoice.merchant_id, invoice.currency),
          amountMinor: input.amountMinor,
        },
        { wallet: platform('cash', invoice.currency), amountMinor: -input.amountMinor },
      ],
    });
    if (!journal.posted)
      throw conflict('already_recorded', 'A payment with this reference was already recorded');
    const paid = invoice.paid_minor + input.amountMinor;
    const done = paid === invoice.total_minor;
    return (await one<InvoiceRow>(
      db,
      `UPDATE invoices SET paid_minor = $2, status = $3, paid_at = CASE WHEN $4 THEN now() END WHERE id = $1 RETURNING *`,
      [id, paid, done ? 'paid' : invoice.status === 'overdue' ? 'overdue' : 'part_paid', done],
    ))!;
  });
}

/** Daily: marks late invoices and reminds on the first day and then every seventh. */
export async function chaseInvoices(db: Db, city: string, today: string): Promise<number> {
  await db.query(
    `UPDATE invoices i SET status = 'overdue' FROM merchants m
      WHERE m.id = i.merchant_id AND m.city = $1 AND i.status IN ('issued', 'part_paid') AND i.due_on < $2`,
    [city, today],
  );
  const due = await many<InvoiceRow & { days_late: number }>(
    db,
    `SELECT i.*, ($2::date - i.due_on) AS days_late FROM invoices i JOIN merchants m ON m.id = i.merchant_id
      WHERE m.city = $1 AND i.status = 'overdue' AND ($2::date - i.due_on - 1) % 7 = 0`,
    [city, today],
  );
  for (const invoice of due) {
    const merchant = await getMerchant(db, invoice.merchant_id);
    await emailInvoice(
      db,
      merchant,
      invoice,
      'invoice_reminder',
      `${invoice.id}:${invoice.days_late}`,
    );
  }
  return due.length;
}

export async function getInvoice(db: Db, id: string, merchantId: string | null) {
  const invoice = await one<InvoiceRow>(
    db,
    'SELECT * FROM invoices WHERE id = $1 AND ($2::text IS NULL OR merchant_id = $2)',
    [id, merchantId],
  );
  if (!invoice) throw notFound('That invoice');
  const lines = await many<InvoiceLine>(
    db,
    'SELECT * FROM invoice_lines WHERE invoice_id = $1 ORDER BY id',
    [id],
  );
  return { invoice, lines };
}

export async function listInvoices(
  db: Db,
  query: { merchantId: string | null; status?: string; limit: number; cursor?: string },
) {
  const where = new Where()
    .addIf(query.merchantId, 'i.merchant_id = ?', query.merchantId)
    .addIf(query.status, 'i.status = ?', query.status);
  const cursor = decodeCursor(query.cursor);
  if (cursor) where.add(cursorCondition('i'), cursor.at, cursor.id);
  const rows = await many<InvoiceRow & { merchant_name: string }>(
    db,
    `SELECT i.*, m.name AS merchant_name FROM invoices i JOIN merchants m ON m.id = i.merchant_id
       ${where.sql} ${cursorOrder('i')} LIMIT ${where.param(query.limit + 1)}`,
    where.params,
  );
  return toPage(rows, query.limit);
}

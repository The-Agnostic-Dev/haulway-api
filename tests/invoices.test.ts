import { expect, it } from 'vitest';
import type { CitySlug } from '../src/lib/cities.js';
import { many, one, pool, tx } from '../src/lib/db.js';
import { chaseInvoices, issueInvoice, recordInvoicePayment } from '../src/modules/invoices/service.js';
import { postJournal } from '../src/modules/ledger/journal.js';
import { merchantMain, platform } from '../src/modules/ledger/wallets.js';
import { businessDate, shiftDay, startOfBusinessDay } from '../src/lib/time.js';
import { aRider, aShop, anOrder, bringTo, placesIn } from './helpers/fixtures.js';

async function ledgerNet(
  merchantId: string,
  city: CitySlug,
  period: { start: string; end: string },
) {
  const row = await one<{ total: number }>(
    pool,
    `SELECT coalesce(sum(-e.amount_minor), 0)::bigint AS total
       FROM ledger_entries e
       JOIN ledger_journals j ON j.id = e.journal_id
       JOIN wallets w ON w.id = e.wallet_id
      WHERE w.owner_type = 'merchant' AND w.owner_id = $1 AND w.kind = 'main'
        AND j.kind IN ('delivery_fee', 'waiting_fee', 'delivery_fee_refund')
        AND e.created_at >= $2 AND e.created_at < $3`,
    [
      merchantId,
      startOfBusinessDay(period.start, city),
      startOfBusinessDay(shiftDay(period.end, 1), city),
    ],
  );
  return row!.total;
}

async function moveJournal(journalId: string, at: Date) {
  await pool.query('UPDATE ledger_entries SET created_at = $2 WHERE journal_id = $1', [
    journalId,
    at,
  ]);
}

async function moveOrderJournal(orderId: string, kind: string, at: Date) {
  await pool.query(
    `UPDATE ledger_entries e SET created_at = $3
       FROM ledger_journals j
      WHERE e.journal_id = j.id AND j.order_id = $1 AND j.kind = $2`,
    [orderId, kind, at],
  );
}

it('corrects an issued invoice when the period is re-run after a refund', async () => {
  const shop = await aShop({ balanceMinor: 5_000_000 });
  await pool.query("UPDATE merchants SET billing_mode = 'invoice' WHERE id = $1", [
    shop.merchant.id,
  ]);
  const rider = await aRider({
    city: shop.merchant.city,
    at: placesIn(shop.merchant.city).store,
  });
  const order = await anOrder(shop);
  const delivered = await bringTo(order, rider.id, 'delivered');

  const date = businessDate(new Date(), shop.merchant.city);
  const issued = await issueInvoice(shop.merchant.id, { start: date, end: date });
  expect(issued).not.toBeNull();

  const before = await many<{ description: string; amount_minor: number }>(
    pool,
    'SELECT description, amount_minor FROM invoice_lines WHERE invoice_id = $1 ORDER BY id',
    [issued!.id],
  );
  expect(before.some((line) => /refund/i.test(line.description))).toBe(false);

  await tx((db) =>
    postJournal(db, {
      kind: 'delivery_fee_refund',
      reference: `test-refund:${delivered.id}`,
      description: `Refund for late delivery ${delivered.id}`,
      orderId: delivered.id,
      movements: [
        { wallet: merchantMain(shop.merchant.id, shop.merchant.currency), amountMinor: 50_000 },
        { wallet: platform('provider', shop.merchant.currency), amountMinor: -50_000 },
      ],
    }),
  );

  const corrected = await issueInvoice(shop.merchant.id, { start: date, end: date });
  expect(corrected).not.toBeNull();
  expect(corrected!.id).toBe(issued!.id);

  const lines = await many<{ description: string; amount_minor: number }>(
    pool,
    'SELECT description, amount_minor FROM invoice_lines WHERE invoice_id = $1 ORDER BY id',
    [corrected!.id],
  );

  const deliveryLine = lines.find((line) => !/refund/i.test(line.description));
  const refundLine = lines.find((line) => /refund/i.test(line.description));

  expect(deliveryLine).toBeDefined();
  expect(deliveryLine!.amount_minor).toBeGreaterThan(0);
  expect(refundLine).toBeDefined();
  expect(refundLine!.description).toMatch(/refund/i);
  expect(refundLine!.amount_minor).toBe(-50_000);
  expect(corrected!.total_minor).toBe(deliveryLine!.amount_minor - 50_000);
  expect(corrected!.subtotal_minor + corrected!.vat_minor).toBe(corrected!.total_minor);
});

it('matches the ledger for a delivery month and a later refund-only month', async () => {
  const shop = await aShop({ balanceMinor: 5_000_000 });
  await pool.query("UPDATE merchants SET billing_mode = 'invoice' WHERE id = $1", [
    shop.merchant.id,
  ]);
  const rider = await aRider({
    city: shop.merchant.city,
    at: placesIn(shop.merchant.city).store,
  });
  const order = await anOrder(shop);
  const delivered = await bringTo(order, rider.id, 'delivered');

  const city = shop.merchant.city;
  const deliveryPeriod = { start: '2026-01-15', end: '2026-01-15' };
  const refundPeriod = { start: '2026-02-15', end: '2026-02-15' };
  await moveOrderJournal(
    delivered.id,
    'delivery_fee',
    startOfBusinessDay(deliveryPeriod.start, city),
  );

  const deliveryInvoice = await issueInvoice(shop.merchant.id, deliveryPeriod);
  expect(deliveryInvoice).not.toBeNull();
  expect(deliveryInvoice!.total_minor).toBeGreaterThan(0);
  expect(deliveryInvoice!.total_minor).toBe(
    await ledgerNet(shop.merchant.id, city, deliveryPeriod),
  );

  const refund = await tx((db) =>
    postJournal(db, {
      kind: 'delivery_fee_refund',
      reference: `test-refund-only:${delivered.id}`,
      description: `Refund for late delivery ${delivered.id}`,
      orderId: delivered.id,
      movements: [
        { wallet: merchantMain(shop.merchant.id, shop.merchant.currency), amountMinor: 50_000 },
        { wallet: platform('provider', shop.merchant.currency), amountMinor: -50_000 },
      ],
    }),
  );
  await moveJournal(refund.id, startOfBusinessDay(refundPeriod.start, city));

  const refundInvoice = await issueInvoice(shop.merchant.id, refundPeriod);
  expect(refundInvoice).not.toBeNull();
  expect(refundInvoice!.total_minor).toBe(-50_000);
  expect(refundInvoice!.total_minor).toBe(
    await ledgerNet(shop.merchant.id, city, refundPeriod),
  );

  const lines = await many<{ description: string; amount_minor: number }>(
    pool,
    'SELECT description, amount_minor FROM invoice_lines WHERE invoice_id = $1 ORDER BY id',
    [refundInvoice!.id],
  );
  expect(lines).toHaveLength(1);
  expect(lines[0]!.description).toMatch(/refund/i);
  expect(lines[0]!.amount_minor).toBe(-50_000);
  expect(refundInvoice!.subtotal_minor + refundInvoice!.vat_minor).toBe(
    refundInvoice!.total_minor,
  );
});

it('recalculates a paid invoice when a delivery is refunded afterwards', async () => {
  const shop = await aShop({ balanceMinor: 5_000_000 });
  await pool.query("UPDATE merchants SET billing_mode = 'invoice' WHERE id = $1", [
    shop.merchant.id,
  ]);
  const rider = await aRider({
    city: shop.merchant.city,
    at: placesIn(shop.merchant.city).store,
  });
  const order = await anOrder(shop);
  const delivered = await bringTo(order, rider.id, 'delivered');

  const city = shop.merchant.city;
  const period = { start: '2026-03-12', end: '2026-03-12' };
  await moveOrderJournal(delivered.id, 'delivery_fee', startOfBusinessDay(period.start, city));

  const issued = await issueInvoice(shop.merchant.id, period);
  expect(issued).not.toBeNull();
  const paid = await recordInvoicePayment(issued!.id, {
    amountMinor: issued!.total_minor,
    reference: `test-paid:${delivered.id}`,
    by: shop.owner.id,
  });
  expect(paid.status).toBe('paid');
  expect(paid.paid_minor).toBe(issued!.total_minor);

  const refund = await tx((db) =>
    postJournal(db, {
      kind: 'delivery_fee_refund',
      reference: `test-paid-refund:${delivered.id}`,
      description: `Refund for late delivery ${delivered.id}`,
      orderId: delivered.id,
      movements: [
        { wallet: merchantMain(shop.merchant.id, shop.merchant.currency), amountMinor: 50_000 },
        { wallet: platform('provider', shop.merchant.currency), amountMinor: -50_000 },
      ],
    }),
  );
  await moveJournal(refund.id, startOfBusinessDay(period.start, city));

  const corrected = await issueInvoice(shop.merchant.id, period);
  expect(corrected).not.toBeNull();
  expect(corrected!.id).toBe(issued!.id);
  expect(corrected!.total_minor).toBe(issued!.total_minor - 50_000);
  expect(corrected!.paid_minor).toBe(issued!.total_minor);
  expect(corrected!.total_minor).toBe(await ledgerNet(shop.merchant.id, city, period));
  expect(corrected!.status).toBe('paid');
  expect(corrected!.paid_at).not.toBeNull();
  expect(corrected!.paid_at).toEqual(paid.paid_at);

  const lines = await many<{ description: string; amount_minor: number }>(
    pool,
    'SELECT description, amount_minor FROM invoice_lines WHERE invoice_id = $1 ORDER BY id',
    [corrected!.id],
  );
  const refundLine = lines.find((line) => /refund/i.test(line.description));
  expect(refundLine).toBeDefined();
  expect(refundLine!.amount_minor).toBe(-50_000);
});

it('settles a part-paid invoice when a refund clears the remaining balance', async () => {
  const shop = await aShop({ balanceMinor: 5_000_000 });
  await pool.query("UPDATE merchants SET billing_mode = 'invoice' WHERE id = $1", [
    shop.merchant.id,
  ]);
  const rider = await aRider({
    city: shop.merchant.city,
    at: placesIn(shop.merchant.city).store,
  });
  const order = await anOrder(shop);
  const delivered = await bringTo(order, rider.id, 'delivered');

  const city = shop.merchant.city;
  const period = { start: '2026-04-08', end: '2026-04-08' };
  await moveOrderJournal(delivered.id, 'delivery_fee', startOfBusinessDay(period.start, city));

  const issued = await issueInvoice(shop.merchant.id, period);
  expect(issued).not.toBeNull();
  expect(issued!.total_minor).toBeGreaterThan(1);
  expect(issued!.total_minor).toBe(await ledgerNet(shop.merchant.id, city, period));

  const part = Math.floor(issued!.total_minor / 2);
  expect(part).toBeGreaterThan(0);
  expect(part).toBeLessThan(issued!.total_minor);
  const paid = await recordInvoicePayment(issued!.id, {
    amountMinor: part,
    reference: `test-part-paid:${delivered.id}`,
    by: shop.owner.id,
  });
  expect(paid.status).toBe('part_paid');
  expect(paid.paid_minor).toBe(part);

  const refundAmount = issued!.total_minor - part;
  const refund = await tx((db) =>
    postJournal(db, {
      kind: 'delivery_fee_refund',
      reference: `test-part-paid-refund:${delivered.id}`,
      description: `Refund for late delivery ${delivered.id}`,
      orderId: delivered.id,
      movements: [
        {
          wallet: merchantMain(shop.merchant.id, shop.merchant.currency),
          amountMinor: refundAmount,
        },
        { wallet: platform('provider', shop.merchant.currency), amountMinor: -refundAmount },
      ],
    }),
  );
  await moveJournal(refund.id, startOfBusinessDay(period.start, city));

  const corrected = await issueInvoice(shop.merchant.id, period);
  expect(corrected).not.toBeNull();
  expect(corrected!.id).toBe(issued!.id);
  expect(corrected!.total_minor).toBe(part);
  expect(corrected!.total_minor).toBe(await ledgerNet(shop.merchant.id, city, period));
  expect(corrected!.status).toBe('paid');
  expect(corrected!.paid_minor).toBe(corrected!.total_minor);
  expect(corrected!.paid_at).not.toBeNull();

  const today = businessDate(new Date(), city);
  await pool.query('UPDATE invoices SET due_on = $2 WHERE id = $1', [
    corrected!.id,
    shiftDay(today, -1),
  ]);
  const reminders = async () =>
    (
      await one<{ n: number }>(
        pool,
        `SELECT count(*)::int AS n FROM notifications
          WHERE template = 'invoice_reminder' AND recipient = $1`,
        [shop.merchant.contact_email],
      )
    )!.n;
  const before = await reminders();
  await chaseInvoices(pool, city, today);
  expect(await reminders()).toBe(before);

  const row = await one<{
    status: string;
    paid_minor: number;
    total_minor: number;
  }>(pool, 'SELECT status, paid_minor, total_minor FROM invoices WHERE id = $1', [
    corrected!.id,
  ]);
  expect(row!.status).toBe('paid');
  expect(row!.paid_minor).toBe(row!.total_minor);
});

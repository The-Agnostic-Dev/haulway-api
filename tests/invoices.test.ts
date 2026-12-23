import { expect, it } from 'vitest';
import { many, one, pool, tx } from '../src/lib/db.js';
import { issueInvoice, recordInvoicePayment } from '../src/modules/invoices/service.js';
import { postJournal } from '../src/modules/ledger/journal.js';
import { merchantMain, platform } from '../src/modules/ledger/wallets.js';
import { businessDate, shiftDay, startOfBusinessDay } from '../src/lib/time.js';
import { aRider, aShop, anOrder, bringTo, placesIn, type Shop } from './helpers/fixtures.js';

async function ledgerNet(shop: Shop, date: string) {
  const row = await one<{ total_minor: number }>(
    pool,
    `SELECT COALESCE(sum(-e.amount_minor), 0)::bigint AS total_minor
       FROM ledger_entries e
       JOIN ledger_journals j ON j.id = e.journal_id
       JOIN wallets w ON w.id = e.wallet_id
      WHERE w.owner_type = 'merchant' AND w.owner_id = $1 AND w.kind = 'main'
        AND j.kind IN ('delivery_fee', 'waiting_fee', 'delivery_fee_refund')
        AND e.created_at >= $2 AND e.created_at < $3`,
    [
      shop.merchant.id,
      startOfBusinessDay(date, shop.merchant.city),
      startOfBusinessDay(shiftDay(date, 1), shop.merchant.city),
    ],
  );
  return row!.total_minor;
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

  const paid = await recordInvoicePayment(issued!.id, {
    amountMinor: issued!.total_minor,
    reference: `test-payment:${issued!.id}`,
    by: shop.owner.id,
  });
  expect(paid.status).toBe('paid');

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
  expect(corrected!.total_minor).toBe(await ledgerNet(shop, date));
  expect(corrected!.subtotal_minor + corrected!.vat_minor).toBe(corrected!.total_minor);
  expect(corrected!.paid_minor).toBe(paid.paid_minor);
  expect(corrected!.status).toBe('paid');
  expect(corrected!.paid_at).not.toBeNull();
});

it('matches the ledger for an invoice-billing shop with no refunds in the month', async () => {
  const shop = await aShop({ balanceMinor: 5_000_000 });
  await pool.query("UPDATE merchants SET billing_mode = 'invoice' WHERE id = $1", [
    shop.merchant.id,
  ]);
  const rider = await aRider({
    city: shop.merchant.city,
    at: placesIn(shop.merchant.city).store,
  });
  const order = await anOrder(shop);
  await bringTo(order, rider.id, 'delivered');

  const date = businessDate(new Date(), shop.merchant.city);
  const invoice = await issueInvoice(shop.merchant.id, { start: date, end: date });
  expect(invoice).not.toBeNull();

  expect(invoice!.total_minor).toBe(await ledgerNet(shop, date));
  expect(invoice!.subtotal_minor + invoice!.vat_minor).toBe(invoice!.total_minor);
});

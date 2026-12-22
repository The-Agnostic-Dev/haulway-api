import { expect, it } from 'vitest';
import { many, pool, tx } from '../src/lib/db.js';
import { issueInvoice } from '../src/modules/invoices/service.js';
import { postJournal } from '../src/modules/ledger/journal.js';
import { merchantMain, platform } from '../src/modules/ledger/wallets.js';
import { businessDate } from '../src/lib/time.js';
import { aRider, aShop, anOrder, bringTo, placesIn } from './helpers/fixtures.js';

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

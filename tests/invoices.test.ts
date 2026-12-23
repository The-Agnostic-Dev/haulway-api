import { describe, expect, it } from 'vitest';
import { one, pool, tx } from '../src/lib/db.js';
import { newId } from '../src/lib/ids.js';
import { businessDate, shiftDay } from '../src/lib/time.js';
import { getInvoice, issueInvoice } from '../src/modules/invoices/service.js';
import { postJournal } from '../src/modules/ledger/journal.js';
import { merchantMain, platform } from '../src/modules/ledger/wallets.js';
import { aRider, aShop, anOrder, bringTo } from './helpers/fixtures.js';

describe('invoices', () => {
  it('corrects an issued invoice when the period is re-run after a refund', async () => {
    const shop = await aShop();
    const rider = await aRider({ city: shop.merchant.city });
    const order = await anOrder(shop);
    await bringTo(order, rider.id, 'picked_up');

    const date = businessDate(new Date(), shop.merchant.city);
    const issued = await issueInvoice(shop.merchant.id, { start: date, end: date });
    expect(issued).not.toBeNull();

    const { lines: before } = await getInvoice(pool, issued!.id, shop.merchant.id);
    expect(before.length).toBeGreaterThan(0);

    const fee = await one<{ amount_minor: number }>(
      pool,
      `SELECT (-e.amount_minor)::bigint AS amount_minor
         FROM ledger_entries e
         JOIN ledger_journals j ON j.id = e.journal_id
         JOIN wallets w ON w.id = e.wallet_id
        WHERE j.kind = 'delivery_fee' AND j.order_id = $1
          AND w.owner_type = 'merchant' AND w.owner_id = $2 AND w.kind = 'main'
        ORDER BY e.id DESC LIMIT 1`,
      [order.id, shop.merchant.id],
    );
    expect(fee).not.toBeNull();

    await tx((db) =>
      postJournal(db, {
        kind: 'delivery_fee_refund',
        reference: newId('ref'),
        description: `Refund for order ${order.id}`,
        orderId: order.id,
        movements: [
          {
            wallet: merchantMain(shop.merchant.id, shop.merchant.currency),
            amountMinor: fee!.amount_minor,
          },
          {
            wallet: platform('provider', shop.merchant.currency),
            amountMinor: -fee!.amount_minor,
          },
        ],
      }),
    );

    const rerun = await issueInvoice(shop.merchant.id, { start: date, end: date });
    expect(rerun).not.toBeNull();
    expect(rerun!.id).toBe(issued!.id);
    expect(rerun!.total_minor).toBeLessThan(issued!.total_minor);
    expect(rerun!.paid_minor).toBe(issued!.paid_minor);
    expect(rerun!.due_on).toBe(issued!.due_on);

    const { lines: after } = await getInvoice(pool, issued!.id, shop.merchant.id);
    expect(after.some((line) => line.amount_minor < 0)).toBe(true);
    expect(after.reduce((sum, line) => sum + line.amount_minor, 0)).toBe(rerun!.total_minor);
  });

  it('returns null for a period with no invoice and nothing to bill', async () => {
    const shop = await aShop();
    const date = shiftDay(businessDate(new Date(), shop.merchant.city), -1);
    expect(await issueInvoice(shop.merchant.id, { start: date, end: date })).toBeNull();
  });
});

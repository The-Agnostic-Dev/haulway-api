import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireMerchant, requireStaff } from '../../http/actor.js';
import { csv, data } from '../../http/reply.js';
import { toCsv } from '../../lib/csv.js';
import { pool } from '../../lib/db.js';
import { newId } from '../../lib/ids.js';
import { toMajorString } from '../../lib/money.js';
import { businessDate, businessDayRange, formatLocal } from '../../lib/time.js';
import { dayString, idParam, parse, trimmed } from '../../lib/validate.js';
import { audit } from '../audit/index.js';
import { getMerchant } from '../merchants/service.js';
import { adjustWallet, statement, walletSummary, type StatementRow } from './service.js';

const filters = z.object({
  kind: z.string().optional(),
  from: dayString.optional(),
  to: dayString.optional(),
});

export async function walletRoutes(app: FastifyInstance) {
  app.get('/v2/wallet', async (req) => {
    const actor = requireMerchant(req, { scope: 'wallet:read' });
    return data(await walletSummary(pool, await getMerchant(pool, actor.merchantId)));
  });

  app.get('/v2/wallet/statement', async (req) => {
    const actor = requireMerchant(req, { scope: 'wallet:read' });
    const query = parse(
      filters.extend({
        limit: z.coerce.number().int().min(1).max(100).default(25),
        cursor: z.coerce.number().int().optional(),
      }),
      req.query,
    );
    const merchant = await getMerchant(pool, actor.merchantId);
    const result = await statement(pool, {
      merchantId: merchant.id,
      currency: merchant.currency,
      kind: query.kind,
      from: query.from ? businessDayRange(query.from, merchant.city).from : undefined,
      to: query.to ? businessDayRange(query.to, merchant.city).to : undefined,
      before: query.cursor,
      limit: query.limit,
    });
    return {
      data: result.items,
      page: { next_cursor: result.next === null ? null : String(result.next) },
    };
  });

  app.get('/v2/wallet/statement.csv', async (req, reply) => {
    const actor = requireMerchant(req, { scope: 'wallet:read' });
    const query = parse(filters.required({ from: true, to: true }), req.query);
    const merchant = await getMerchant(pool, actor.merchantId);
    const rows: StatementRow[] = [];
    let before: number | undefined;
    do {
      const page = await statement(pool, {
        merchantId: merchant.id,
        currency: merchant.currency,
        kind: query.kind,
        from: businessDayRange(query.from, merchant.city).from,
        to: businessDayRange(query.to, merchant.city).to,
        before,
        limit: 1_000,
      });
      rows.push(...page.items);
      before = page.next ?? undefined;
    } while (before);
    rows.reverse();
    return csv(
      reply,
      `haulway-statement-${query.from}-to-${query.to}.csv`,
      toCsv(rows, [
        { header: 'Date', value: (r) => businessDate(r.created_at, merchant.city) },
        { header: 'Time', value: (r) => formatLocal(r.created_at, merchant.city, 'time') },
        { header: 'Description', value: (r) => r.description },
        { header: 'Delivery', value: (r) => r.order_code },
        { header: `Amount (${merchant.currency})`, value: (r) => toMajorString(r.amount_minor) },
        {
          header: `Balance (${merchant.currency})`,
          value: (r) => toMajorString(r.balance_after_minor),
        },
      ]),
    );
  });

  app.get('/v2/ops/merchants/:id/wallet', async (req) => {
    requireStaff(req);
    const merchant = await getMerchant(pool, parse(idParam, req.params).id);
    const [summary, recent] = await Promise.all([
      walletSummary(pool, merchant),
      statement(pool, { merchantId: merchant.id, currency: merchant.currency, limit: 25 }),
    ]);
    return data({ ...summary, recent: recent.items });
  });

  app.post('/v2/ops/merchants/:id/wallet/adjustments', async (req, reply) => {
    const actor = requireStaff(req, 'finance');
    const { id } = parse(idParam, req.params);
    const body = parse(
      z.object({
        amount_minor: z.number().int().min(-1_000_000_000).max(1_000_000_000),
        reason: trimmed(200, 5),
        reference: trimmed(80).optional(),
      }),
      req.body,
    );
    const result = await adjustWallet({
      merchantId: id,
      amountMinor: body.amount_minor,
      reason: body.reason,
      reference: body.reference ?? newId('jrn'),
      by: actor.userId,
    });
    await audit(pool, actor, {
      action: 'wallet.adjusted',
      entityType: 'merchant',
      entityId: id,
      after: { amount_minor: body.amount_minor, reason: body.reason, journal: result.journal.id },
    });
    return reply.status(201).send(data(result.wallet));
  });
}

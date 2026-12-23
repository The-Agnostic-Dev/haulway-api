import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireMerchant, requireRider, requireStaff } from '../../http/actor.js';
import { csv, data, paged } from '../../http/reply.js';
import { config } from '../../lib/config.js';
import { toCsv } from '../../lib/csv.js';
import { pool } from '../../lib/db.js';
import { conflict, notFound, upstream } from '../../lib/errors.js';
import { fetchJson } from '../../lib/fetch-json.js';
import { CURRENCIES, toMajorString } from '../../lib/money.js';
import { pageQuery } from '../../lib/pagination.js';
import { dayString, idParam, parse, trimmed } from '../../lib/validate.js';
import { audit } from '../audit/index.js';
import { getPayout, listPayouts, payoutLines, presentPayout } from './service.js';

const status = z.enum(['pending', 'processing', 'sent', 'paid', 'failed', 'reversed', 'held']);

async function callPayouts(path: string, body: unknown) {
  const response = await fetchJson<{ detail?: string }>('payouts', `${config.PAYOUTS_URL}${path}`, {
    method: 'POST',
    timeoutMs: 10_000,
    headers: { 'content-type': 'application/json', 'x-service-token': config.SERVICE_TOKEN },
    body: JSON.stringify(body),
  });
  if (response.status === 409)
    throw conflict('payout_state', response.body?.detail ?? 'That is not possible now');
  if (!response.ok)
    throw upstream('payouts', response.body?.detail ?? `answered ${response.status}`);
  return response.body;
}

async function callPayoutsGet<T>(path: string) {
  const response = await fetchJson<T>('payouts', `${config.PAYOUTS_URL}${path}`, {
    method: 'GET',
    timeoutMs: 10_000,
    headers: { 'x-service-token': config.SERVICE_TOKEN },
  });
  if (!response.ok)
    throw upstream('payouts', `answered ${response.status}`);
  return response;
}

export async function payoutRoutes(app: FastifyInstance) {
  app.get('/v2/payouts', async (req) => {
    const actor = requireMerchant(req, { scope: 'wallet:read' });
    const query = parse(pageQuery.extend({ status: status.optional() }), req.query);
    return paged(
      await listPayouts(pool, { ...query, payeeType: 'merchant', payeeId: actor.merchantId }),
      presentPayout,
    );
  });

  app.get('/v2/payouts/:id', async (req) => {
    const actor = requireMerchant(req, { scope: 'wallet:read' });
    const payout = await getPayout(pool, parse(idParam, req.params).id, {
      type: 'merchant',
      id: actor.merchantId,
    });
    return data({ ...presentPayout(payout), lines: await payoutLines(pool, payout.id) });
  });

  app.get('/v2/payouts/:id/lines.csv', async (req, reply) => {
    const actor = requireMerchant(req, { scope: 'wallet:read' });
    const payout = await getPayout(pool, parse(idParam, req.params).id, {
      type: 'merchant',
      id: actor.merchantId,
    });
    return csv(
      reply,
      `haulway-payout-${payout.business_date}.csv`,
      toCsv(await payoutLines(pool, payout.id), [
        { header: 'Date', value: (l) => l.business_date },
        { header: 'Delivery', value: (l) => l.code },
        { header: 'Recipient', value: (l) => l.recipient_name },
        { header: 'Type', value: (l) => l.kind },
        { header: `Amount (${payout.currency})`, value: (l) => toMajorString(l.amount_minor) },
      ]),
    );
  });

  app.get('/v2/rider/payouts', async (req) => {
    const { riderId } = requireRider(req);
    const query = parse(pageQuery, req.query);
    return paged(
      await listPayouts(pool, { ...query, payeeType: 'rider', payeeId: riderId }),
      presentPayout,
    );
  });

  app.get('/v2/ops/payouts', async (req) => {
    requireStaff(req);
    const query = parse(
      pageQuery.extend({
        status: status.optional(),
        currency: z.enum(['NGN', 'GHS', 'KES']).optional(),
        payee_type: z.enum(['merchant', 'rider']).optional(),
        payee_id: z.string().optional(),
      }),
      req.query,
    );
    const { payee_type, payee_id, ...rest } = query;
    return paged(
      await listPayouts(pool, { ...rest, payeeType: payee_type, payeeId: payee_id }),
      presentPayout,
    );
  });

  app.get('/v2/ops/payouts/batch', async (req, reply) => {
    requireStaff(req, 'finance', 'admin');
    const query = parse(
      z.object({ currency: z.enum(CURRENCIES as ['NGN', 'GHS', 'KES']), day: dayString }),
      req.query,
    );
    const list = await callPayoutsGet<{ data?: { id?: string; business_date?: string }[] }>(
      `/batches?currency=${encodeURIComponent(query.currency)}&limit=200`,
    );
    const batch = list.body?.data?.find((row) => row.business_date === query.day);
    if (!batch?.id) throw notFound('That batch');
    const file = await callPayoutsGet<unknown>(
      `/batches/${encodeURIComponent(batch.id)}/payouts.csv`,
    );
    return csv(reply, `haulway-payouts-${query.currency}-${query.day}.csv`, file.text);
  });

  app.get('/v2/ops/payouts/:id', async (req) => {
    requireStaff(req);
    const payout = await getPayout(pool, parse(idParam, req.params).id);
    return data({
      ...presentPayout(payout),
      provider: payout.provider,
      provider_ref: payout.provider_ref,
      lines: await payoutLines(pool, payout.id),
    });
  });

  for (const action of ['hold', 'release', 'retry'] as const) {
    app.post(`/v2/ops/payouts/:id/${action}`, async (req, reply) => {
      const actor = requireStaff(req, 'finance');
      const { id } = parse(idParam, req.params);
      const body = parse(z.object({ reason: trimmed(200).optional() }), req.body);
      await getPayout(pool, id);
      const result = await callPayouts(`/payouts/${id}/${action}`, {
        reason: body.reason ?? null,
        by: actor.userId,
      });
      await audit(pool, actor, {
        action: `payout.${action}`,
        entityType: 'payout',
        entityId: id,
        after: body,
      });
      return reply.status(202).send(data(result));
    });
  }
}

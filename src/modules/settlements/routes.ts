import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireActor } from '../../http/actor.js';
import { data } from '../../http/reply.js';
import { CITIES } from '../../lib/cities.js';
import { config } from '../../lib/config.js';
import { verifyTimestamped } from '../../lib/crypto.js';
import { many, pool } from '../../lib/db.js';
import { forbidden, notFound, unauthorized } from '../../lib/errors.js';
import { CURRENCIES } from '../../lib/money.js';
import { dayString, parse } from '../../lib/validate.js';
import { primaryAccount } from '../bank-accounts/service.js';
import { applyPayoutEvent, payoutEventBody } from '../payouts/events.js';
import { claimLines, openLines, payeeDetails } from './internal.js';

function requireService(req: FastifyRequest) {
  if (requireActor(req).kind !== 'service') throw forbidden('This is only for Haulway services');
}

/** Contract with haulway-payouts. Changing a field here means changing it there first. */
export async function settlementRoutes(app: FastifyInstance) {
  app.get('/internal/settlements/lines', async (req) => {
    requireService(req);
    const query = parse(
      z.object({
        business_date: dayString,
        currency: z.enum(CURRENCIES as ['NGN', 'GHS', 'KES']),
        cursor: z.string().optional(),
        limit: z.coerce.number().int().min(1).max(1_000).default(500),
      }),
      req.query,
    );
    const page = await openLines(pool, {
      businessDate: query.business_date,
      currency: query.currency,
      cursor: query.cursor,
      limit: query.limit,
    });
    return {
      data: page.lines.map((l) => ({
        id: l.id,
        payee_type: l.payee_type,
        payee_id: l.payee_id,
        order_id: l.order_id,
        kind: l.kind,
        currency: l.currency,
        amount_minor: l.amount_minor,
        business_date: l.business_date,
      })),
      page: { next_cursor: page.next },
    };
  });

  app.post('/internal/settlements/claim', async (req) => {
    requireService(req);
    const body = parse(
      z.object({ payout_id: z.string().min(4), line_ids: z.array(z.string()).min(1).max(20_000) }),
      req.body,
    );
    return data(await claimLines(body.payout_id, body.line_ids));
  });

  app.get('/internal/payees/:type/:id', async (req) => {
    requireService(req);
    const params = parse(
      z.object({ type: z.enum(['merchant', 'rider']), id: z.string() }),
      req.params,
    );
    const { currency } = parse(
      z.object({ currency: z.enum(CURRENCIES as ['NGN', 'GHS', 'KES']) }),
      req.query,
    );
    const payee = await payeeDetails(pool, params.type, params.id);
    if (!payee) throw notFound('That payee');
    const account = await primaryAccount(pool, params.type, params.id, currency);
    return data({
      type: params.type,
      id: params.id,
      name: payee.name,
      email: payee.email,
      city: payee.city,
      is_active: payee.status === 'active',
      payout_schedule:
        params.type === 'merchant' ? payee.settings?.payout_schedule ?? 'daily' : 'daily',
      bank_account: account && {
        bank_code: account.bank_code,
        bank_name: account.bank_name,
        account_number: account.account_number,
        account_name: account.account_name,
        verified: account.verified_at !== null,
      },
    });
  });

  app.get('/internal/calendar', async (req) => {
    requireService(req);
    const { year } = parse(
      z.object({ year: z.coerce.number().int().min(2020).max(2100) }),
      req.query,
    );
    const holidays = await many<{ city: string; day: string; name: string }>(
      pool,
      'SELECT city, day, name FROM holidays WHERE extract(year FROM day) = $1 ORDER BY city, day',
      [year],
    );
    return data(
      Object.values(CITIES).map((c) => ({
        city: c.slug,
        currency: c.currency,
        timezone: c.timezone,
        holidays: holidays.filter((h) => h.city === c.slug).map(({ day, name }) => ({ day, name })),
      })),
    );
  });

  app.post('/internal/payouts/events', async (req) => {
    requireService(req);
    const valid = verifyTimestamped({
      secret: config.PAYOUTS_SIGNING_SECRET,
      rawBody: req.rawBody ?? Buffer.alloc(0),
      timestamp: req.headers['x-haulway-timestamp'] as string | undefined,
      signature: req.headers['x-haulway-signature'] as string | undefined,
      toleranceSeconds: config.SIGNATURE_TOLERANCE_SECONDS,
    });
    if (!valid) throw unauthorized('The signature does not match');
    return data(await applyPayoutEvent(parse(payoutEventBody, req.body)));
  });
}

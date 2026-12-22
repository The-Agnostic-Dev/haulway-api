import type { FastifyInstance } from 'fastify';
import { config } from '../lib/config.js';
import { hmacHex } from '../lib/crypto.js';
import { randomString } from '../lib/ids.js';
import { logger } from '../lib/logger.js';
import { checkoutPage } from './page.js';

interface FakeCharge {
  id: string;
  reference: string;
  status: 'initialized' | 'processing' | 'success' | 'paid' | 'failed';
  amount: number;
  fees: number | null;
  currency: string;
  gateway_response: string | null;
  redirect: string;
}

const charges = new Map<string, FakeCharge>();
const byReference = new Map<string, string>();

async function notify(event: string, data: unknown) {
  const body = JSON.stringify({ id: `evt_${randomString(16)}`, event, data });
  const send = () =>
    fetch(`${config.PUBLIC_API_URL}/webhooks/payments/paylink`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-paylink-signature': hmacHex(config.PAYLINK_SECRET, body, 'sha512'),
      },
      body,
    });
  try {
    await send();
    // Real Paylink often sends the same event twice.
    await send();
  } catch (error) {
    logger.warn({ err: error }, 'fake paylink could not reach the webhook');
  }
}

/** Stands in for Paylink on a developer's machine and in tests. State is lost on restart. */
export async function fakePaylink(app: FastifyInstance) {
  app.addHook('preHandler', async (req, reply) => {
    if (req.url.includes('/checkout/')) return;
    if (req.headers.authorization !== `Bearer ${config.PAYLINK_SECRET}`) {
      return reply.status(401).send({ message: 'Invalid key' });
    }
  });

  app.post('/_dev/paylink/charges', async (req, reply) => {
    const body = req.body as {
      reference: string;
      amount: number;
      currency: string;
      redirect_url: string;
    };
    const known = byReference.get(body.reference);
    const charge: FakeCharge = known
      ? charges.get(known)!
      : {
          id: `ch_${randomString(14)}`,
          reference: body.reference,
          status: 'initialized',
          amount: body.amount,
          fees: null,
          currency: body.currency,
          gateway_response: null,
          redirect: body.redirect_url,
        };
    charges.set(charge.id, charge);
    byReference.set(charge.reference, charge.id);
    return reply.status(201).send({
      data: {
        ...charge,
        checkout_url: `${config.PUBLIC_API_URL}/_dev/paylink/checkout/${charge.id}`,
      },
    });
  });

  app.get('/_dev/paylink/charges/:id', async (req, reply) => {
    const charge = charges.get((req.params as { id: string }).id);
    return charge ? { data: charge } : reply.status(404).send({ message: 'Charge not found' });
  });

  app.post('/_dev/paylink/refunds', async (req, reply) => {
    const body = req.body as { charge: string; reference: string; amount: number };
    if (!charges.has(body.charge)) return reply.status(404).send({ message: 'Charge not found' });
    setTimeout(
      () => void notify('refund.processed', { reference: body.reference }),
      config.FAKE_PROVIDER_DELAY_MS,
    );
    return reply.status(201).send({ data: { reference: body.reference, status: 'pending' } });
  });

  app.get('/_dev/paylink/checkout/:id', async (req, reply) => {
    const charge = charges.get((req.params as { id: string }).id);
    if (!charge) return reply.status(404).send('Unknown payment');
    return reply.type('text/html').send(
      checkoutPage({
        title: 'Paylink (test)',
        amountMinor: charge.amount,
        currency: charge.currency,
        action: `/_dev/paylink/checkout/${charge.id}`,
      }),
    );
  });

  app.get('/_dev/paylink/checkout/:id/:result', async (req, reply) => {
    const { id, result } = req.params as { id: string; result: string };
    const charge = charges.get(id);
    if (!charge) return reply.status(404).send('Unknown payment');
    if (charge.status === 'initialized') {
      charge.status = result === 'pay' ? 'paid' : 'failed';
      charge.fees = result === 'pay' ? Math.min(200_000, Math.round(charge.amount * 0.015)) : null;
      charge.gateway_response = result === 'pay' ? 'Approved' : 'Declined by the bank';
      const event = result === 'pay' ? 'charge.paid' : 'charge.failed';
      setTimeout(() => void notify(event, charge), config.FAKE_PROVIDER_DELAY_MS);
    }
    return reply.redirect(charge.redirect);
  });
}

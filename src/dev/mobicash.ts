import type { FastifyInstance } from 'fastify';
import { config } from '../lib/config.js';
import { signTimestamped, verifyTimestamped } from '../lib/crypto.js';
import { randomString } from '../lib/ids.js';
import { logger } from '../lib/logger.js';
import { fromMajor } from '../lib/money.js';
import { checkoutPage } from './page.js';

interface FakeCollection {
  transactionId: string;
  externalId: string;
  state: 'AWAITING_PIN' | 'COMPLETED' | 'REJECTED';
  amount: string;
  charge: string;
  currency: string;
  reason?: string;
  callbackReturn: string;
}

const collections = new Map<string, FakeCollection>();

async function notify(type: string, payload: unknown) {
  const body = JSON.stringify({ notificationId: randomString(20), type, payload });
  const timestamp = Math.floor(Date.now() / 1000);
  await fetch(`${config.PUBLIC_API_URL}/webhooks/payments/mobicash`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-timestamp': String(timestamp),
      'x-signature': signTimestamped(config.MOBICASH_SECRET, body, timestamp),
    },
    body,
  }).catch((error) => logger.warn({ err: error }, 'fake mobicash could not reach the webhook'));
}

/** Stands in for MobiCash. The customer's phone prompt is a page with two buttons. */
export async function fakeMobicash(app: FastifyInstance) {
  app.addHook('preHandler', async (req, reply) => {
    if (req.url.includes('/approve/')) return;
    const valid = verifyTimestamped({
      secret: config.MOBICASH_SECRET,
      rawBody: req.rawBody ?? Buffer.alloc(0),
      timestamp: req.headers['x-timestamp'] as string | undefined,
      signature: req.headers['x-signature'] as string | undefined,
      toleranceSeconds: 300,
    });
    if (!valid) return reply.status(401).send({ errorMessage: 'Bad signature' });
  });

  app.post('/_dev/mobicash/collections', async (req, reply) => {
    const body = req.body as Pick<
      FakeCollection,
      'externalId' | 'amount' | 'currency' | 'callbackReturn'
    >;
    const collection: FakeCollection = {
      transactionId: `MC${randomString(12).toUpperCase()}`,
      externalId: body.externalId,
      state: 'AWAITING_PIN',
      amount: body.amount,
      charge: '0.00',
      currency: body.currency,
      callbackReturn: body.callbackReturn,
    };
    collections.set(collection.transactionId, collection);
    return reply.status(201).send({
      ...collection,
      approvalUrl: `${config.PUBLIC_API_URL}/_dev/mobicash/approve/${collection.transactionId}`,
    });
  });

  app.get('/_dev/mobicash/collections/:id', async (req, reply) => {
    const found = collections.get((req.params as { id: string }).id);
    return found ?? reply.status(404).send({ errorMessage: 'No such transaction' });
  });

  app.post('/_dev/mobicash/reversals', async (req, reply) => {
    const body = req.body as { externalId: string };
    return reply.status(201).send({ externalId: body.externalId, state: 'COMPLETED' });
  });

  app.get('/_dev/mobicash/approve/:id', async (req, reply) => {
    const found = collections.get((req.params as { id: string }).id);
    if (!found) return reply.status(404).send('Unknown payment');
    return reply.type('text/html').send(
      checkoutPage({
        title: 'MobiCash (test phone)',
        amountMinor: fromMajor(found.amount),
        currency: found.currency,
        action: `/_dev/mobicash/approve/${found.transactionId}`,
      }),
    );
  });

  app.get('/_dev/mobicash/approve/:id/:result', async (req, reply) => {
    const { id, result } = req.params as { id: string; result: string };
    const found = collections.get(id);
    if (!found) return reply.status(404).send('Unknown payment');
    if (found.state === 'AWAITING_PIN') {
      found.state = result === 'pay' ? 'COMPLETED' : 'REJECTED';
      if (result === 'pay') found.charge = (fromMajor(found.amount) / 10_000).toFixed(2);
      else found.reason = 'USER_CANCELLED';
      setTimeout(() => void notify('COLLECTION', found), config.FAKE_PROVIDER_DELAY_MS);
    }
    return reply.redirect(found.callbackReturn);
  });
}

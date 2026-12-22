import { config } from '../lib/config.js';
import { signTimestamped, verifyTimestamped } from '../lib/crypto.js';
import { upstream } from '../lib/errors.js';
import { fetchJson } from '../lib/fetch-json.js';
import { fromMajor, toMajorString, type Currency } from '../lib/money.js';
import type {
  ChargeState,
  CheckoutRequest,
  PaymentProvider,
  ProviderEvent,
  ProviderStatus,
} from './types.js';

/** MobiCash: mobile money in Ghana and Kenya. Amounts are decimal strings in major units. */
interface MobicashPayment {
  transactionId: string;
  externalId: string;
  state: 'SUBMITTED' | 'AWAITING_PIN' | 'COMPLETED' | 'REJECTED' | 'EXPIRED';
  amount: string;
  charge: string;
  currency: Currency;
  reason?: string;
}

const STATUS: Record<MobicashPayment['state'], ProviderStatus> = {
  SUBMITTED: 'pending',
  AWAITING_PIN: 'pending',
  COMPLETED: 'succeeded',
  REJECTED: 'failed',
  EXPIRED: 'failed',
};

const REASONS: Record<string, string> = {
  LOW_BALANCE: 'Not enough money in the mobile wallet',
  WRONG_PIN: 'The PIN was wrong',
  USER_CANCELLED: 'The payment was cancelled on the phone',
};

function toCharge(raw: MobicashPayment): ChargeState {
  const status = STATUS[raw.state];
  if (!status) throw upstream('mobicash', `unknown state "${raw.state}"`);
  return {
    providerRef: raw.transactionId,
    reference: raw.externalId,
    status,
    amountMinor: fromMajor(raw.amount),
    feeMinor: fromMajor(raw.charge || '0'),
    currency: raw.currency,
    failureReason:
      status === 'failed'
        ? (REASONS[raw.reason ?? ''] ?? raw.reason ?? 'The payment timed out')
        : null,
  };
}

export class Mobicash implements PaymentProvider {
  readonly name = 'mobicash' as const;

  constructor(
    private readonly baseUrl = config.MOBICASH_BASE_URL,
    private readonly secret = config.MOBICASH_SECRET,
  ) {}

  private async call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const raw = body ? JSON.stringify(body) : '';
    const timestamp = Math.floor(Date.now() / 1000);
    const response = await fetchJson<T & { errorMessage?: string }>(
      'mobicash',
      `${this.baseUrl}${path}`,
      {
        method,
        timeoutMs: 10_000,
        headers: {
          'content-type': 'application/json',
          'x-timestamp': String(timestamp),
          'x-signature': signTimestamped(this.secret, raw, timestamp),
        },
        body: raw || undefined,
      },
    );
    if (!response.ok || !response.body) {
      throw upstream('mobicash', response.body?.errorMessage ?? `answered ${response.status}`);
    }
    return response.body;
  }

  async createCheckout(request: CheckoutRequest) {
    const payment = await this.call<MobicashPayment & { approvalUrl: string }>(
      'POST',
      '/collections',
      {
        externalId: request.reference,
        amount: toMajorString(request.amountMinor),
        currency: request.currency,
        payer: { msisdn: request.phone.replace('+', '') },
        note: request.description.slice(0, 40),
        callbackReturn: request.returnUrl,
      },
    );
    return { providerRef: payment.transactionId, checkoutUrl: payment.approvalUrl };
  }

  async fetchCharge(providerRef: string) {
    return toCharge(
      await this.call<MobicashPayment>('GET', `/collections/${encodeURIComponent(providerRef)}`),
    );
  }

  async refund(input: {
    providerRef: string;
    refundRef: string;
    amountMinor: number;
    currency: Currency;
  }) {
    const refund = await this.call<{ state: string }>('POST', '/reversals', {
      transactionId: input.providerRef,
      externalId: input.refundRef,
      amount: toMajorString(input.amountMinor),
      currency: input.currency,
    });
    return { status: refund.state === 'COMPLETED' ? ('succeeded' as const) : ('pending' as const) };
  }

  readWebhook(
    rawBody: Buffer,
    headers: Record<string, string | string[] | undefined>,
  ): ProviderEvent | null {
    const valid = verifyTimestamped({
      secret: this.secret,
      rawBody,
      timestamp: headers['x-timestamp'] as string | undefined,
      signature: headers['x-signature'] as string | undefined,
      toleranceSeconds: config.SIGNATURE_TOLERANCE_SECONDS,
    });
    if (!valid) return null;
    const body = JSON.parse(rawBody.toString('utf8')) as {
      notificationId: string;
      type: string;
      payload: any;
    };
    if (body.type === 'COLLECTION') {
      return { id: body.notificationId, kind: 'charge', charge: toCharge(body.payload) };
    }
    if (body.type === 'REVERSAL') {
      return {
        id: body.notificationId,
        kind: 'refund',
        refundRef: body.payload.externalId,
        status: body.payload.state === 'COMPLETED' ? 'succeeded' : 'failed',
      };
    }
    return { id: body.notificationId, kind: 'ignored', name: body.type };
  }
}

import { config } from '../lib/config.js';
import { hmacHex, safeEqual } from '../lib/crypto.js';
import { upstream } from '../lib/errors.js';
import { fetchJson } from '../lib/fetch-json.js';
import type { Currency } from '../lib/money.js';
import type {
  ChargeState,
  Checkout,
  CheckoutRequest,
  PaymentProvider,
  ProviderEvent,
  ProviderStatus,
} from './types.js';

/** Paylink: cards and bank transfer. Amounts are minor units. */
interface PaylinkCharge {
  id: string;
  reference: string;
  status: string;
  amount: number;
  fees: number | null;
  currency: Currency;
  gateway_response: string | null;
}

/** API 2024-08 says "success", API 2026-02 says "paid". Webhooks can be either for a while. */
const STATUS: Record<string, ProviderStatus> = {
  initialized: 'pending',
  pending: 'pending',
  processing: 'pending',
  success: 'succeeded',
  paid: 'succeeded',
  failed: 'failed',
  abandoned: 'failed',
  reversed: 'failed',
};

function toCharge(raw: PaylinkCharge): ChargeState {
  const status = STATUS[raw.status];
  if (!status) throw upstream('paylink', `unknown charge status "${raw.status}"`);
  return {
    providerRef: raw.id,
    reference: raw.reference,
    status,
    amountMinor: raw.amount,
    feeMinor: raw.fees ?? 0,
    currency: raw.currency,
    failureReason: status === 'failed' ? (raw.gateway_response ?? raw.status) : null,
  };
}

export class Paylink implements PaymentProvider {
  readonly name = 'paylink' as const;

  constructor(
    private readonly baseUrl = config.PAYLINK_BASE_URL,
    private readonly secret = config.PAYLINK_SECRET,
    private readonly timeoutMs = config.PAYLINK_TIMEOUT_MS,
  ) {}

  private async call<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    key?: string,
  ): Promise<T> {
    const response = await fetchJson<{ data?: T; message?: string }>(
      'paylink',
      `${this.baseUrl}${path}`,
      {
        method,
        timeoutMs: this.timeoutMs,
        headers: {
          authorization: `Bearer ${this.secret}`,
          'content-type': 'application/json',
          ...(key ? { 'idempotency-key': key } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      },
    );
    if (!response.ok || !response.body?.data) {
      throw upstream('paylink', response.body?.message ?? `answered ${response.status}`);
    }
    return response.body.data;
  }

  async createCheckout(request: CheckoutRequest): Promise<Checkout> {
    const charge = await this.call<PaylinkCharge & { checkout_url: string }>(
      'POST',
      '/charges',
      {
        reference: request.reference,
        amount: request.amountMinor,
        currency: request.currency,
        customer: { email: request.email, phone: request.phone },
        description: request.description,
        redirect_url: request.returnUrl,
      },
      request.reference,
    );
    return { providerRef: charge.id, checkoutUrl: charge.checkout_url };
  }

  async fetchCharge(providerRef: string) {
    return toCharge(
      await this.call<PaylinkCharge>('GET', `/charges/${encodeURIComponent(providerRef)}`),
    );
  }

  async refund(input: { providerRef: string; refundRef: string; amountMinor: number }) {
    const refund = await this.call<{ status: string }>(
      'POST',
      '/refunds',
      { charge: input.providerRef, reference: input.refundRef, amount: input.amountMinor },
      input.refundRef,
    );
    return {
      status: refund.status === 'processed' ? ('succeeded' as const) : ('pending' as const),
    };
  }

  readWebhook(
    rawBody: Buffer,
    headers: Record<string, string | string[] | undefined>,
  ): ProviderEvent | null {
    const signature = headers['x-paylink-signature'];
    if (typeof signature !== 'string') return null;
    if (!safeEqual(signature.toLowerCase(), hmacHex(this.secret, rawBody, 'sha512'))) return null;
    const event = JSON.parse(rawBody.toString('utf8')) as { id: string; event: string; data: any };
    if (event.event.startsWith('charge.'))
      return { id: event.id, kind: 'charge', charge: toCharge(event.data) };
    if (event.event === 'refund.processed' || event.event === 'refund.failed') {
      return {
        id: event.id,
        kind: 'refund',
        refundRef: event.data.reference,
        status: event.event === 'refund.processed' ? 'succeeded' : 'failed',
      };
    }
    return { id: event.id, kind: 'ignored', name: event.event };
  }
}

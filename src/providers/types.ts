import type { Currency } from '../lib/money.js';

export type ProviderName = 'paylink' | 'mobicash';

export type ProviderStatus = 'pending' | 'succeeded' | 'failed';

export interface CheckoutRequest {
  reference: string;
  amountMinor: number;
  currency: Currency;
  email: string;
  phone: string;
  description: string;
  returnUrl: string;
}

export interface Checkout {
  providerRef: string;
  checkoutUrl: string;
}

export interface ChargeState {
  providerRef: string;
  reference: string;
  status: ProviderStatus;
  amountMinor: number;
  feeMinor: number;
  currency: Currency;
  failureReason: string | null;
}

export type ProviderEvent =
  | { id: string; kind: 'charge'; charge: ChargeState }
  | { id: string; kind: 'refund'; refundRef: string; status: ProviderStatus }
  | { id: string; kind: 'ignored'; name: string };

export interface PaymentProvider {
  readonly name: ProviderName;
  createCheckout(request: CheckoutRequest): Promise<Checkout>;
  fetchCharge(providerRef: string): Promise<ChargeState>;
  refund(input: {
    providerRef: string;
    refundRef: string;
    amountMinor: number;
    currency: Currency;
  }): Promise<{
    status: ProviderStatus;
  }>;
  /** Returns null when the signature does not match. */
  readWebhook(
    rawBody: Buffer,
    headers: Record<string, string | string[] | undefined>,
  ): ProviderEvent | null;
}

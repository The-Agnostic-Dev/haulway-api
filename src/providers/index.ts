import { config } from '../lib/config.js';
import type { Currency } from '../lib/money.js';
import { Mobicash } from './mobicash.js';
import { Paylink } from './paylink.js';
import type { PaymentProvider, ProviderName } from './types.js';

const providers: Record<ProviderName, PaymentProvider> = {
  paylink: new Paylink(),
  mobicash: new Mobicash(),
};

export const provider = (name: string): PaymentProvider => {
  const found = providers[name as ProviderName];
  if (!found) throw new Error(`Unknown payment provider: ${name}`);
  return found;
};

/** Mobile money is the default outside Nigeria. */
export const providerFor = (currency: Currency): PaymentProvider =>
  currency === 'NGN' ? providers[config.PAYMENTS_PROVIDER] : providers.mobicash;

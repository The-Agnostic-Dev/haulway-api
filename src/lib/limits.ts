import type { Currency } from './money.js';

type PerCurrency = Record<Currency, number>;

/** Amounts people set by feel, not by exchange rate. Minor units. Reviewed by finance every January. */
export const WAITING_PER_MINUTE: PerCurrency = { NGN: 3_000, GHS: 40, KES: 500 };

/** Cash one rider may carry before we stop offering cash deliveries. */
export const RIDER_CASH_LIMIT: PerCurrency = { NGN: 15_000_000, GHS: 180_000, KES: 2_500_000 };

/** From this declared value on, only the recipient's code counts as proof. */
export const CODE_NEEDED_FROM: PerCurrency = { NGN: 5_000_000, GHS: 60_000, KES: 850_000 };

/** The balance at which a merchant is warned, unless they chose their own. */
export const LOW_BALANCE: PerCurrency = { NGN: 500_000, GHS: 6_000, KES: 85_000 };

export const COD_FEE: Record<Currency, { min: number; max: number }> = {
  NGN: { min: 10_000, max: 100_000 },
  GHS: { min: 150, max: 1_500 },
  KES: { min: 2_000, max: 20_000 },
};

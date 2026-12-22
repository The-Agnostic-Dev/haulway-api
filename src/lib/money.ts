export type Currency = 'NGN' | 'GHS' | 'KES';

export const CURRENCIES: readonly Currency[] = ['NGN', 'GHS', 'KES'];

const SYMBOLS: Record<Currency, string> = { NGN: '₦', GHS: 'GH₵', KES: 'KSh' };

export function assertMinor(amount: number, what = 'amount'): number {
  if (!Number.isSafeInteger(amount))
    throw new Error(`${what} must be whole minor units, got ${amount}`);
  return amount;
}

/** Half away from zero, the rule finance uses on invoices and refunds. */
export function roundHalfUp(value: number): number {
  const rounded = Math.floor(Math.abs(value) + 0.5 + Number.EPSILON);
  return value < 0 ? 0 - rounded : rounded;
}

export function percentOf(amountMinor: number, bps: number): number {
  return roundHalfUp((amountMinor * bps) / 10_000);
}

/** Splits an amount by weights so that the parts always add up to the whole. */
export function allocate(totalMinor: number, weights: readonly number[]): number[] {
  assertMinor(totalMinor, 'total');
  const sum = weights.reduce((a, b) => a + b, 0);
  if (weights.length === 0) return [];
  if (sum <= 0)
    return allocate(
      totalMinor,
      weights.map(() => 1),
    );
  const exact = weights.map((w) => (totalMinor * w) / sum);
  const parts = exact.map((x) => Math.floor(x));
  let left = totalMinor - parts.reduce((a, b) => a + b, 0);
  const order = exact
    .map((x, i) => ({ i, frac: x - Math.floor(x) }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (const { i } of order) {
    if (left <= 0) break;
    parts[i]! += 1;
    left -= 1;
  }
  return parts;
}

/** v1 speaks major units as a decimal string: 150050 becomes "1500.50". */
export function toMajorString(amountMinor: number): string {
  assertMinor(amountMinor);
  const sign = amountMinor < 0 ? '-' : '';
  const abs = Math.abs(amountMinor);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

/** Parses "1500.5", "1,500.50" or 1500.5 without going through floating point. */
export function fromMajor(value: string | number): number {
  const text = String(value).replace(/,/g, '').trim();
  const match = /^(-)?(\d+)(?:\.(\d{1,2})\d*)?$/.exec(text);
  if (!match) throw new Error(`Not an amount: ${value}`);
  const minor = Number(match[2]) * 100 + Number((match[3] ?? '').padEnd(2, '0'));
  return match[1] ? -minor : minor;
}

export function formatMoney(amountMinor: number, currency: Currency): string {
  const major = toMajorString(Math.abs(amountMinor));
  const [whole, fraction] = major.split('.') as [string, string];
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${amountMinor < 0 ? '-' : ''}${SYMBOLS[currency]}${grouped}.${fraction}`;
}

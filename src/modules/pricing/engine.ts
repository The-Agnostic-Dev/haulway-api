import { COD_FEE } from '../../lib/limits.js';
import { percentOf, roundHalfUp, type Currency } from '../../lib/money.js';

export type PackageSize = 'small' | 'medium' | 'large';

export interface RateCard {
  id: string;
  city: string;
  name: string;
  currency: Currency;
  service: string;
  base_minor: number;
  per_km_minor: number;
  included_km: string | number;
  minimum_minor: number;
  size_multipliers: Record<string, number>;
}

export interface Surcharge {
  id: string;
  kind: 'peak' | 'zone' | 'night' | 'weather' | 'weekend';
  label: string;
  amount_minor: number;
  percent_bps: number;
  rule: SurchargeRule;
}

export interface SurchargeRule {
  zones?: string[];
  weekdays?: number[];
  /** Local minutes after midnight. `from` may be later than `to`: 22:00 to 05:00. */
  from?: number;
  to?: number;
}

export interface PriceInput {
  card: RateCard;
  distanceM: number;
  size: PackageSize;
  surcharges: Surcharge[];
  zoneSlugs: string[];
  localMinutes: number;
  weekday: number;
  merchantDiscountBps: number;
  codMinor: number;
}

export interface PriceLine {
  kind:
    'base' | 'distance' | 'size' | 'minimum' | 'surcharge' | 'cod' | 'merchant_discount' | 'promo';
  label: string;
  amount_minor: number;
}

export interface Price {
  lines: PriceLine[];
  subtotalMinor: number;
  surchargeMinor: number;
  discountMinor: number;
  totalMinor: number;
}

export function surchargeApplies(s: Surcharge, input: PriceInput): boolean {
  const { rule } = s;
  if (rule.zones?.length && !rule.zones.some((z) => input.zoneSlugs.includes(z))) return false;
  if (rule.weekdays?.length && !rule.weekdays.includes(input.weekday)) return false;
  if (rule.from !== undefined && rule.to !== undefined) {
    const t = input.localMinutes;
    const within =
      rule.from <= rule.to ? t >= rule.from && t < rule.to : t >= rule.from || t < rule.to;
    if (!within) return false;
  }
  return true;
}

/** Carrying cash costs 1% of it, with a floor and a ceiling per currency. */
export function codFee(codMinor: number, currency: Currency): number {
  if (codMinor <= 0) return 0;
  const { min, max } = COD_FEE[currency];
  return Math.min(max, Math.max(min, percentOf(codMinor, 100)));
}

export function price(input: PriceInput): Price {
  const { card } = input;
  const lines: PriceLine[] = [{ kind: 'base', label: 'Base fare', amount_minor: card.base_minor }];

  const billableKm = Math.max(0, input.distanceM / 1000 - Number(card.included_km));
  const distance = roundHalfUp(billableKm * card.per_km_minor);
  if (distance > 0) {
    lines.push({ kind: 'distance', label: `${billableKm.toFixed(1)} km`, amount_minor: distance });
  }

  const multiplier = card.size_multipliers[input.size] ?? 1;
  const sizeExtra = roundHalfUp((card.base_minor + distance) * (multiplier - 1));
  if (sizeExtra !== 0) {
    lines.push({
      kind: 'size',
      label: `${capitalise(input.size)} parcel`,
      amount_minor: sizeExtra,
    });
  }

  let subtotal = card.base_minor + distance + sizeExtra;
  if (subtotal < card.minimum_minor) {
    lines.push({
      kind: 'minimum',
      label: 'Minimum fare',
      amount_minor: card.minimum_minor - subtotal,
    });
    subtotal = card.minimum_minor;
  }

  let surcharge = 0;
  for (const s of input.surcharges) {
    if (!surchargeApplies(s, input)) continue;
    const amount = s.amount_minor + percentOf(subtotal, s.percent_bps);
    if (amount === 0) continue;
    surcharge += amount;
    lines.push({ kind: 'surcharge', label: s.label, amount_minor: amount });
  }

  const cod = codFee(input.codMinor, card.currency);
  if (cod > 0) {
    surcharge += cod;
    lines.push({ kind: 'cod', label: 'Cash collection', amount_minor: cod });
  }

  // The negotiated discount is on the fare, never on surcharges or cash handling.
  const discount = percentOf(subtotal, input.merchantDiscountBps);
  if (discount > 0) {
    lines.push({ kind: 'merchant_discount', label: 'Your rate', amount_minor: -discount });
  }

  return {
    lines,
    subtotalMinor: subtotal,
    surchargeMinor: surcharge,
    discountMinor: discount,
    totalMinor: subtotal + surcharge - discount,
  };
}

export function applyPromo(price: Price, code: string, discountMinor: number): Price {
  if (discountMinor <= 0) return price;
  const discount = Math.min(discountMinor, price.totalMinor);
  return {
    ...price,
    lines: [...price.lines, { kind: 'promo', label: `Code ${code}`, amount_minor: -discount }],
    discountMinor: price.discountMinor + discount,
    totalMinor: price.totalMinor - discount,
  };
}

const capitalise = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

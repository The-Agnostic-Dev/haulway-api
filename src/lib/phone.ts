import { cityOf } from './cities.js';

const NATIONAL_LENGTH: Record<string, number> = { '234': 10, '233': 9, '254': 9 };

/**
 * Turns what people type (0803 123 4567, 234803..., +234 (0)803...) into +2348031234567.
 * Returns null when it cannot be a mobile number for the city.
 */
export function normalisePhone(input: string, city: string): string | null {
  const { dialCode } = cityOf(city);
  const length = NATIONAL_LENGTH[dialCode]!;
  let digits = input.replace(/\(0\)/g, '').replace(/[^\d+]/g, '');
  if (digits.startsWith('+')) digits = digits.slice(1);
  else if (digits.startsWith('00')) digits = digits.slice(2);
  else if (digits.startsWith('0')) digits = dialCode + digits.slice(1);
  else if (digits.length === length) digits = dialCode + digits;
  if (!digits.startsWith(dialCode)) return null;
  let national = digits.slice(dialCode.length);
  if (national.startsWith('0')) national = national.slice(1);
  return national.length === length ? `+${dialCode}${national}` : null;
}

export function maskPhone(phone: string): string {
  return phone.length < 8 ? phone : `${phone.slice(0, 6)}****${phone.slice(-3)}`;
}

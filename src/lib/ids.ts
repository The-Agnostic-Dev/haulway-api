import { createHash, randomBytes, randomInt } from 'node:crypto';

const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';

export function randomString(length: number, alphabet = ALPHABET): string {
  let out = '';
  for (let i = 0; i < length; i++) out += alphabet[randomInt(alphabet.length)];
  return out;
}

export type IdPrefix =
  | 'usr'
  | 'ses'
  | 'mer'
  | 'sto'
  | 'rid'
  | 'doc'
  | 'ord'
  | 'key'
  | 'zon'
  | 'rate'
  | 'sur'
  | 'quo'
  | 'off'
  | 'wal'
  | 'jrn'
  | 'hold'
  | 'pay'
  | 'ref'
  | 'ntf'
  | 'whe'
  | 'whd'
  | 'evt'
  | 'prf'
  | 'att'
  | 'prm'
  | 'red'
  | 'cod'
  | 'rem'
  | 'stl'
  | 'pyt'
  | 'bnk'
  | 'tkt'
  | 'msg'
  | 'clm'
  | 'shf'
  | 'ern'
  | 'upl'
  | 'rat'
  | 'inv'
  | 'cus'
  | 'adr'
  | 'hub'
  | 'prc'
  | 'inc'
  | 'str'
  | 'exp'
  | 'rfl'
  | 'pwr'
  | 'ivt';

/** Time-ordered id: a millisecond timestamp in base 32 followed by random characters. */
export function newId(prefix: IdPrefix, at = Date.now()): string {
  let time = '';
  let rest = at;
  for (let i = 0; i < 9; i++) {
    time = ALPHABET[rest % 32]! + time;
    rest = Math.floor(rest / 32);
  }
  return `${prefix}_${time}${randomString(11)}`;
}

const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

/** Tracking code printed on the label, e.g. HW-7KQ2-M9XT. No 0/O or 1/I. */
export function newOrderCode(): string {
  return `HW-${randomString(4, CODE_ALPHABET)}-${randomString(4, CODE_ALPHABET)}`;
}

export function normaliseOrderCode(input: string): string {
  const compact = input
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .replace(/^HW/, '');
  return compact.length === 8
    ? `HW-${compact.slice(0, 4)}-${compact.slice(4)}`
    : input.toUpperCase();
}

export const newDeliveryCode = () => String(randomInt(0, 10_000)).padStart(4, '0');

export const newToken = (bytes = 32) => randomBytes(bytes).toString('base64url');

export const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

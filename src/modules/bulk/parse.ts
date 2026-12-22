import { parseCsvObjects } from '../../lib/csv.js';
import { badRequest } from '../../lib/errors.js';
import { fromMajor } from '../../lib/money.js';
import { normalisePhone } from '../../lib/phone.js';
import type { PackageSize } from '../pricing/engine.js';

export interface BulkRow {
  recipient_name: string;
  recipient_phone: string;
  address: string;
  lat: number;
  lng: number;
  note: string | null;
  size: PackageSize;
  cod_minor: number;
  declared_value_minor: number;
  reference: string | null;
}

export interface ParsedRow {
  row: number;
  raw: Record<string, string>;
  value: BulkRow | null;
  errors: string[];
}

export const MAX_ROWS = 500;

const REQUIRED = ['recipient_name', 'recipient_phone', 'address', 'lat', 'lng'];

/** Names people use for the columns in their own sheets. */
const ALIASES: Record<string, string> = {
  name: 'recipient_name',
  customer: 'recipient_name',
  phone: 'recipient_phone',
  phone_number: 'recipient_phone',
  delivery_address: 'address',
  latitude: 'lat',
  longitude: 'lng',
  long: 'lng',
  package_size: 'size',
  cash_on_delivery: 'cod',
  cod_amount: 'cod',
  value: 'declared_value',
  order_id: 'reference',
  ref: 'reference',
};

export function parseUpload(text: string, city: string): ParsedRow[] {
  const { headers, rows } = parseCsvObjects(text);
  const names = headers.map((h) => ALIASES[h] ?? h);
  const missing = REQUIRED.filter((c) => !names.includes(c));
  if (missing.length) {
    throw badRequest('missing_columns', `The file has no column for: ${missing.join(', ')}`, {
      missing,
    });
  }
  if (rows.length === 0) throw badRequest('empty_file', 'The file has no rows');
  if (rows.length > MAX_ROWS)
    throw badRequest('too_many_rows', `Upload ${MAX_ROWS} rows at a time`);
  const seen = new Map<string, number>();
  return rows.map((raw, i) => {
    const row = i + 2; // The first line is the header.
    const cells = Object.fromEntries(
      Object.entries(raw).map(([key, v]) => [ALIASES[key] ?? key, v]),
    );
    const errors: string[] = [];
    const phone = normalisePhone(cells.recipient_phone ?? '', city);
    if (!cells.recipient_name) errors.push('Recipient name is empty');
    if (!phone) errors.push(`"${cells.recipient_phone}" is not a mobile number in this city`);
    if ((cells.address ?? '').length < 5) errors.push('Address is too short');
    const lat = Number(cells.lat);
    const lng = Number(cells.lng);
    if (!cells.lat || !Number.isFinite(lat) || Math.abs(lat) > 90)
      errors.push('Latitude is not a number');
    if (!cells.lng || !Number.isFinite(lng) || Math.abs(lng) > 180)
      errors.push('Longitude is not a number');
    const size = (cells.size || 'small').toLowerCase();
    if (!['small', 'medium', 'large'].includes(size))
      errors.push(`Size "${cells.size}" is not small, medium or large`);
    const cod = amount(cells.cod, 'Cash on delivery', errors);
    const declared = amount(cells.declared_value, 'Declared value', errors);
    const reference = cells.reference || null;
    if (reference) {
      const first = seen.get(reference);
      if (first) errors.push(`Reference ${reference} is also on row ${first}`);
      else seen.set(reference, row);
    }
    if (errors.length) return { row, raw, value: null, errors };
    return {
      row,
      raw,
      errors,
      value: {
        recipient_name: cells.recipient_name!,
        recipient_phone: phone!,
        address: cells.address!,
        lat,
        lng,
        note: cells.note || null,
        size: size as PackageSize,
        cod_minor: cod,
        declared_value_minor: declared,
        reference,
      },
    };
  });
}

function amount(value: string | undefined, label: string, errors: string[]): number {
  if (!value) return 0;
  try {
    const minor = fromMajor(value.replace(/[₦\s]|NGN|GHS|KES|KSh|GH₵/gi, ''));
    if (minor < 0) throw new Error('negative');
    return minor;
  } catch {
    errors.push(`${label} "${value}" is not an amount`);
    return 0;
  }
}

export const TEMPLATE_CSV =
  'recipient_name,recipient_phone,address,lat,lng,size,cod,declared_value,reference,note\r\n' +
  'Bola Adeyemi,0803 123 4567,"12 Herbert Macaulay Way, Yaba",6.5095,3.3711,small,15000,,SO-1001,Call on arrival\r\n';

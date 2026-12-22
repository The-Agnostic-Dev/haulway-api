import { describe, expect, it } from 'vitest';
import { parseCsvObjects, toCsv } from './csv.js';
import { insidePolygon, roadDistance } from './geo.js';
import { normaliseOrderCode } from './ids.js';
import { allocate, formatMoney, fromMajor, toMajorString } from './money.js';
import { maskPhone, normalisePhone } from './phone.js';
import { atLocalTime, businessDate, businessDayRange, weekdayOf } from './time.js';

describe('money', () => {
  it('goes to major units and back without losing a kobo', () => {
    for (const minor of [0, 1, 99, 100, 150_050, -2_005])
      expect(fromMajor(toMajorString(minor))).toBe(minor);
    expect(fromMajor('1,500.5')).toBe(150_050);
    expect(() => fromMajor('12.x')).toThrow();
  });
  it('splits so that the parts add up', () => {
    expect(allocate(100, [1, 1, 1])).toEqual([34, 33, 33]);
    expect(allocate(10, [0, 0])).toEqual([5, 5]);
  });
  it('formats with the local symbol', () => {
    expect(formatMoney(123_456_789, 'NGN')).toBe('₦1,234,567.89');
    expect(formatMoney(-500, 'GHS')).toBe('-GH₵5.00');
  });
});

describe('phone numbers', () => {
  it.each([
    ['0803 123 4567', 'lagos', '+2348031234567'],
    ['+234 (0)803 123 4567', 'lagos', '+2348031234567'],
    ['2348031234567', 'lagos', '+2348031234567'],
    ['024 123 4567', 'accra', '+233241234567'],
    ['712345678', 'nairobi', '+254712345678'],
    ['12345', 'lagos', null],
    ['+447911123456', 'lagos', null],
  ])('%s in %s', (input, city, expected) => {
    expect(normalisePhone(input, city)).toBe(expected);
  });
  it('are masked', () => expect(maskPhone('+2348031234567')).toBe('+23480****567'));
});

describe('csv', () => {
  it('reads what Excel writes', () => {
    const { headers, rows } = parseCsvObjects(
      '\uFEFFName;Phone Number\r\n"Ada; Obi";0803\r\n;\r\n',
    );
    expect(headers).toEqual(['name', 'phone_number']);
    expect(rows).toEqual([{ name: 'Ada; Obi', phone_number: '0803' }]);
  });
  it('disarms formulas but leaves phone numbers alone', () => {
    const text = toCsv(
      [{ a: '=SUM(A1)', b: '+2348031234567' }],
      [
        { header: 'A', value: (r) => r.a },
        { header: 'B', value: (r) => r.b },
      ],
    );
    expect(text).toBe("A,B\r\n'=SUM(A1),+2348031234567\r\n");
  });
});

describe('local days', () => {
  it('change at midnight in the city', () => {
    const at = new Date('2026-03-01T23:30:00Z');
    expect(businessDate(at, 'lagos')).toBe('2026-03-02');
    expect(businessDate(at, 'accra')).toBe('2026-03-01');
    expect(businessDayRange('2026-03-02', 'nairobi').from.toISOString()).toBe(
      '2026-03-01T21:00:00.000Z',
    );
    expect(atLocalTime('2026-03-02', '08:15', 'lagos').toISOString()).toBe(
      '2026-03-02T07:15:00.000Z',
    );
    expect(weekdayOf('2026-03-02')).toBe(1);
  });
});

it('reads tracking codes the way people type them', () => {
  expect(normaliseOrderCode('hw 7kq2 m9xt')).toBe('HW-7KQ2-M9XT');
  expect(normaliseOrderCode('7kq2m9xt')).toBe('HW-7KQ2-M9XT');
});

it('knows what is inside a zone', () => {
  const square: [number, number][] = [
    [0, 0],
    [0, 2],
    [2, 2],
    [2, 0],
  ];
  expect(insidePolygon({ lat: 1, lng: 1 }, square)).toBe(true);
  expect(insidePolygon({ lat: 3, lng: 1 }, square)).toBe(false);
  expect(roadDistance({ lat: 6.5, lng: 3.3 }, { lat: 6.5, lng: 3.3 }, 'lagos')).toBe(0);
});

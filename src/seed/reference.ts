import type { CitySlug } from '../lib/cities.js';
import type { Db } from '../lib/db.js';
import type { Currency } from '../lib/money.js';
import { shiftDay } from '../lib/time.js';

type Point = [number, number];
const box = (south: number, west: number, north: number, east: number): Point[] => [
  [south, west],
  [south, east],
  [north, east],
  [north, west],
];

/** Neighbourhoods as rough boxes, good enough for pricing. Small zones win over the big ones. */
const ZONES: Record<
  CitySlug,
  { slug: string; name: string; polygon: Point[]; priority?: number }[]
> = {
  lagos: [
    { slug: 'yaba', name: 'Yaba', polygon: box(6.49, 3.36, 6.53, 3.4), priority: 2 },
    { slug: 'ikeja', name: 'Ikeja', polygon: box(6.57, 3.32, 6.64, 3.38), priority: 2 },
    { slug: 'surulere', name: 'Surulere', polygon: box(6.48, 3.33, 6.52, 3.36), priority: 2 },
    {
      slug: 'victoria-island',
      name: 'Victoria Island',
      polygon: box(6.42, 3.4, 6.445, 3.45),
      priority: 2,
    },
    { slug: 'lekki', name: 'Lekki', polygon: box(6.42, 3.45, 6.47, 3.58), priority: 2 },
    { slug: 'greater-lagos', name: 'Greater Lagos', polygon: box(6.4, 3.25, 6.7, 3.6) },
  ],
  accra: [
    { slug: 'osu', name: 'Osu', polygon: box(5.545, -0.195, 5.57, -0.17), priority: 2 },
    { slug: 'east-legon', name: 'East Legon', polygon: box(5.62, -0.18, 5.66, -0.13), priority: 2 },
    { slug: 'madina', name: 'Madina', polygon: box(5.66, -0.18, 5.7, -0.14), priority: 2 },
    { slug: 'greater-accra', name: 'Greater Accra', polygon: box(5.5, -0.32, 5.75, 0.02) },
  ],
  nairobi: [
    {
      slug: 'westlands',
      name: 'Westlands',
      polygon: box(-1.275, 36.79, -1.25, 36.82),
      priority: 2,
    },
    { slug: 'kilimani', name: 'Kilimani', polygon: box(-1.305, 36.77, -1.28, 36.8), priority: 2 },
    { slug: 'cbd', name: 'City Centre', polygon: box(-1.295, 36.81, -1.275, 36.84), priority: 2 },
    { slug: 'greater-nairobi', name: 'Greater Nairobi', polygon: box(-1.4, 36.65, -1.15, 37.0) },
  ],
};

const RATES: Record<
  CitySlug,
  { currency: Currency; base: number; perKm: number; minimum: number }
> = {
  lagos: { currency: 'NGN', base: 120_000, perKm: 18_000, minimum: 150_000 },
  accra: { currency: 'GHS', base: 1_800, perKm: 260, minimum: 2_200 },
  nairobi: { currency: 'KES', base: 20_000, perKm: 3_000, minimum: 25_000 },
};

const SERVICE_FACTOR = { standard: 1, same_day: 1.4, scheduled: 1.1 };

const HUBS: Record<CitySlug, { name: string; address: string; lat: number; lng: number }[]> = {
  lagos: [
    { name: 'Yaba hub', address: '34 Commercial Avenue, Yaba', lat: 6.5117, lng: 3.3786 },
    { name: 'Ikeja hub', address: '8 Allen Avenue, Ikeja', lat: 6.6018, lng: 3.3515 },
  ],
  accra: [{ name: 'Osu hub', address: '12 Oxford Street, Osu', lat: 5.5571, lng: -0.1818 }],
  nairobi: [
    { name: 'Westlands hub', address: 'Mpaka Road, Westlands', lat: -1.2635, lng: 36.8037 },
  ],
};

/** Fixed-date public holidays, and Easter, which moves. */
const FIXED: Record<CitySlug, [string, string][]> = {
  lagos: [
    ['01-01', "New Year's Day"],
    ['05-01', "Workers' Day"],
    ['06-12', 'Democracy Day'],
    ['10-01', 'Independence Day'],
    ['12-25', 'Christmas Day'],
    ['12-26', 'Boxing Day'],
  ],
  accra: [
    ['01-01', "New Year's Day"],
    ['03-06', 'Independence Day'],
    ['05-01', 'May Day'],
    ['12-25', 'Christmas Day'],
    ['12-26', 'Boxing Day'],
  ],
  nairobi: [
    ['01-01', "New Year's Day"],
    ['05-01', 'Labour Day'],
    ['06-01', 'Madaraka Day'],
    ['10-20', 'Mashujaa Day'],
    ['12-12', 'Jamhuri Day'],
    ['12-25', 'Christmas Day'],
    ['12-26', 'Boxing Day'],
  ],
};

/** Gauss's method, Gregorian calendar. */
export function easterSunday(year: number): string {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const g = Math.floor((8 * b + 13) / 25);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export async function seedReference(db: Db, now: Date) {
  for (const city of Object.keys(ZONES) as CitySlug[]) {
    for (const zone of ZONES[city]) {
      await db.query(
        `INSERT INTO zones (id, city, name, slug, polygon, priority) VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          `zon_${city}_${zone.slug}`,
          city,
          zone.name,
          zone.slug,
          JSON.stringify(zone.polygon),
          zone.priority ?? 0,
        ],
      );
    }
    const rate = RATES[city];
    for (const [service, factor] of Object.entries(SERVICE_FACTOR)) {
      const values = (discount: number) =>
        [rate.base, rate.perKm, rate.minimum].map(
          (v) => Math.round((v * factor * discount) / 10) * 10,
        );
      // Last year's prices ended three weeks ago.
      const change = new Date(now.getTime() - 21 * 86_400_000);
      const start = new Date(now.getTime() - 400 * 86_400_000);
      const insert = `INSERT INTO rate_cards (id, city, name, currency, service, base_minor, per_km_minor, minimum_minor,
                                              valid_from, valid_to) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`;
      await db.query(insert, [
        `rate_${city}_${service}_1`,
        city,
        'First prices',
        rate.currency,
        service,
        ...values(0.9),
        start,
        change,
      ]);
      await db.query(insert, [
        `rate_${city}_${service}_2`,
        city,
        'Current prices',
        rate.currency,
        service,
        ...values(1),
        change,
        null,
      ]);
    }
    await seedSurcharges(db, city, rate);
    await seedWindows(db, city);
    for (const year of [now.getUTCFullYear() - 1, now.getUTCFullYear(), now.getUTCFullYear() + 1]) {
      const easter = easterSunday(year);
      const days: [string, string][] = [
        ...FIXED[city].map(([day, name]): [string, string] => [`${year}-${day}`, name]),
        [shiftDay(easter, -2), 'Good Friday'],
        [shiftDay(easter, 1), 'Easter Monday'],
      ];
      for (const [day, name] of days) {
        await db.query(
          'INSERT INTO holidays (city, day, name) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
          [city, day, name],
        );
      }
    }
    for (const [i, hub] of HUBS[city].entries()) {
      await db.query(
        'INSERT INTO hubs (id, city, name, address, lat, lng) VALUES ($1, $2, $3, $4, $5, $6)',
        [`hub_${city}_${i + 1}`, city, hub.name, hub.address, hub.lat, hub.lng],
      );
    }
  }
  await seedPromotions(db, now);
  await seedFlags(db);
}

async function seedSurcharges(db: Db, city: CitySlug, rate: { base: number }) {
  const tenth = Math.round(rate.base / 100) * 10;
  const rows: [string, string, string, number, number, object, boolean][] = [
    [
      'peak',
      'peak',
      'Evening rush',
      0,
      1_500,
      { weekdays: [1, 2, 3, 4, 5], from: 16 * 60 + 30, to: 19 * 60 + 30 },
      true,
    ],
    ['night', 'night', 'Late delivery', tenth * 3, 0, { from: 21 * 60, to: 5 * 60 }, true],
    ['weekend', 'weekend', 'Sunday', tenth, 0, { weekdays: [0] }, true],
    ['rain', 'weather', 'Heavy rain', 0, 1_000, {}, false],
  ];
  if (city === 'lagos') {
    rows.push([
      'bridge',
      'zone',
      'Island crossing',
      30_000,
      0,
      { zones: ['victoria-island', 'lekki'] },
      true,
    ]);
  }
  for (const [id, kind, label, amount, bps, rule, active] of rows) {
    await db.query(
      `INSERT INTO surcharges (id, city, kind, label, amount_minor, percent_bps, rule, is_active)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [`sur_${city}_${id}`, city, kind, label, amount, bps, JSON.stringify(rule), active],
    );
  }
}

async function seedWindows(db: Db, city: CitySlug) {
  for (let weekday = 0; weekday < 7; weekday++) {
    const sunday = weekday === 0;
    const rows: [string, string, string, string | null, number | null][] = [
      ['standard', sunday ? '10:00' : '06:00', sunday ? '20:00' : '23:00', null, null],
      ['scheduled', '08:00', sunday ? '18:00' : '20:00', null, sunday ? 40 : 120],
    ];
    if (!sunday) rows.push(['same_day', '07:00', '21:00', weekday === 6 ? '13:00' : '15:00', 80]);
    for (const [service, opens, closes, cutoff, capacity] of rows) {
      await db.query(
        `INSERT INTO service_windows (city, service, weekday, opens_at, closes_at, cutoff_at, capacity)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [city, service, weekday, opens, closes, cutoff, capacity],
      );
    }
  }
}

async function seedPromotions(db: Db, now: Date) {
  const days = (n: number) => new Date(now.getTime() + n * 86_400_000);
  const insert = `INSERT INTO promotions (id, code, description, city, percent_bps, amount_minor, max_discount_minor,
                    min_total_minor, max_redemptions, per_merchant_limit, first_order_only, starts_at, ends_at)
                  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`;
  await db.query(insert, [
    'prm_welcome',
    'WELCOME',
    'Half off your first delivery',
    null,
    5_000,
    0,
    150_000,
    0,
    null,
    1,
    true,
    days(-300),
    null,
  ]);
  await db.query(insert, [
    'prm_lagos10',
    'LAGOS10',
    '10% off in Lagos',
    'lagos',
    1_000,
    0,
    50_000,
    200_000,
    500,
    5,
    false,
    days(-20),
    days(25),
  ]);
  await db.query(insert, [
    'prm_harmattan',
    'HARMATTAN',
    'Ended season offer',
    'lagos',
    0,
    40_000,
    null,
    150_000,
    100,
    2,
    false,
    days(-90),
    days(-30),
  ]);
}

async function seedFlags(db: Db) {
  const flags: [string, string, boolean, number, string[]][] = [
    ['schedule_slots', 'Booking screen offers delivery slots', true, 10_000, []],
    ['bulk_upload_v2', 'New screen for CSV uploads', true, 5_000, ['lagos']],
    ['rider_tips', 'Recipients can tip after rating', false, 0, []],
    ['card_checkout', 'Pay for one delivery by card', true, 10_000, []],
  ];
  for (const [key, description, enabled, bps, cities] of flags) {
    await db.query(
      'INSERT INTO feature_flags (key, description, enabled, rollout_bps, cities) VALUES ($1, $2, $3, $4, $5)',
      [key, description, enabled, bps, cities],
    );
  }
}

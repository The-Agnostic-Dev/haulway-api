import type { CitySlug } from '../lib/cities.js';
import { many, pool, type Db } from '../lib/db.js';
import { newId } from '../lib/ids.js';
import { businessDate, shiftDay } from '../lib/time.js';
import { createUser } from '../modules/auth/service.js';
import { addAccount } from '../modules/bank-accounts/service.js';
import { listBanks } from '../modules/bank-accounts/banks.js';
import {
  createMerchant,
  getMerchant,
  setBilling,
  setMerchantStatus,
  updateMerchant,
  type MerchantRow,
} from '../modules/merchants/service.js';
import { DOCUMENT_KINDS } from '../modules/riders/documents.js';
import { getRider, type RiderProfile, type VehicleType } from '../modules/riders/service.js';
import { createStore } from '../modules/stores/service.js';
import type { Random } from './random.js';

/** Every demo account has this password. The accounts are listed in the README. */
export const DEMO_PASSWORD = 'haulway-demo';

interface Shop {
  key: string;
  name: string;
  city: CitySlug;
  owner: string;
  stores: { name: string; address: string; lat: number; lng: number }[];
  perDay: number;
  codShare: number;
  invoice?: boolean;
  staff?: [string, string, 'manager' | 'staff'][];
}

export const SHOPS: Shop[] = [
  {
    key: 'bukky',
    name: "Bukky's Fabrics",
    city: 'lagos',
    owner: 'Bukola Adewale',
    stores: [
      { name: 'Yaba', address: '15 Tejuosho Street, Yaba', lat: 6.5083, lng: 3.3667 },
      { name: 'Ikeja', address: 'Shop 4, Computer Village, Ikeja', lat: 6.5965, lng: 3.3421 },
    ],
    perDay: 3,
    codShare: 0.5,
    staff: [
      ['tunde', 'Tunde Bello', 'manager'],
      ['ngozi', 'Ngozi Eze', 'staff'],
    ],
  },
  {
    key: 'kola',
    name: 'Kola Electronics',
    city: 'lagos',
    owner: 'Kolawole Ogunleye',
    stores: [
      { name: 'Alaba', address: 'Block C, Adeniran Ogunsanya, Surulere', lat: 6.4926, lng: 3.3558 },
    ],
    perDay: 2,
    codShare: 0.1,
    invoice: true,
  },
  {
    key: 'greenbasket',
    name: 'GreenBasket',
    city: 'lagos',
    owner: 'Ifeoma Nwosu',
    stores: [
      { name: 'Lekki kitchen', address: '7 Admiralty Way, Lekki', lat: 6.4474, lng: 3.4723 },
    ],
    perDay: 2,
    codShare: 0,
  },
  {
    key: 'akosua',
    name: 'Akosua Beauty',
    city: 'accra',
    owner: 'Akosua Mensah',
    stores: [{ name: 'Osu', address: '40 Oxford Street, Osu', lat: 5.5562, lng: -0.1829 }],
    perDay: 2,
    codShare: 0.4,
  },
  {
    key: 'wanjiru',
    name: 'Wanjiru Books',
    city: 'nairobi',
    owner: 'Grace Wanjiru',
    stores: [
      { name: 'Westlands', address: 'Woodvale Grove, Westlands', lat: -1.2657, lng: 36.8031 },
    ],
    perDay: 2,
    codShare: 0.25,
  },
];

const STAFF: [string, string, string][] = [
  ['admin', 'Damilola Ajayi', 'admin'],
  ['ops', 'Chidi Okafor', 'ops'],
  ['support', 'Amina Yusuf', 'support'],
  ['finance', 'Kwame Boateng', 'finance'],
];

const RIDERS: [string, string, CitySlug, VehicleType, string | null][] = [
  ['musa', 'Musa Ibrahim', 'lagos', 'motorbike', 'LSD-482-QK'],
  ['emeka', 'Emeka Obi', 'lagos', 'motorbike', 'KJA-119-XA'],
  ['segun', 'Segun Alabi', 'lagos', 'motorbike', 'EKY-774-YB'],
  ['blessing', 'Blessing Udo', 'lagos', 'bicycle', null],
  ['yusuf', 'Yusuf Sani', 'lagos', 'car', 'APP-301-HH'],
  ['peter', 'Peter Adeniyi', 'lagos', 'van', 'MUS-560-ZT'],
  ['kofi', 'Kofi Asante', 'accra', 'motorbike', 'M-24-GR-1180'],
  ['yaw', 'Yaw Owusu', 'accra', 'motorbike', 'M-23-GR-402'],
  ['esi', 'Esi Appiah', 'accra', 'car', 'GW-8812-24'],
  ['brian', 'Brian Otieno', 'nairobi', 'motorbike', 'KMFX 204B'],
  ['faith', 'Faith Njeri', 'nairobi', 'motorbike', 'KMGD 871T'],
  ['joseph', 'Joseph Kamau', 'nairobi', 'van', 'KDK 330M'],
];

const PHONE_START: Record<CitySlug, string> = {
  lagos: '+234803',
  accra: '+23324',
  nairobi: '+254712',
};
const phoneIn = (city: CitySlug, random: Random) => {
  const length = { lagos: 7, accra: 7, nairobi: 6 }[city];
  return PHONE_START[city] + Array.from({ length }, () => random.int(0, 9)).join('');
};

const email = (key: string) => `${key}@haulway.test`;

async function bankAccount(
  ownerType: 'merchant' | 'rider',
  id: string,
  name: string,
  person: string,
  city: CitySlug,
  random: Random,
) {
  const currency = { lagos: 'NGN', accra: 'GHS', nairobi: 'KES' }[city] as 'NGN' | 'GHS' | 'KES';
  const bank = random.pick(listBanks(currency));
  const digits = Array.from({ length: bank.digits }, (_, i) => random.int(i === 0 ? 1 : 0, 9)).join(
    '',
  );
  await addAccount({ type: ownerType, id, name }, currency, {
    bank_code: bank.code,
    account_number: digits,
    account_name: person,
  });
}

export async function seedStaff(db: Db) {
  const ids: Record<string, string> = {};
  for (const [key, fullName, role] of STAFF) {
    const user = await createUser(db, {
      email: email(key),
      fullName,
      password: DEMO_PASSWORD,
      role,
    });
    ids[key] = user.id;
  }
  return ids as Record<'admin' | 'ops' | 'support' | 'finance', string>;
}

export async function seedMerchants(random: Random, now: Date): Promise<Map<string, MerchantRow>> {
  const db = pool;
  const merchants = new Map<string, MerchantRow>();
  const joined = new Date(now.getTime() - 120 * 86_400_000);
  for (const shop of SHOPS) {
    const owner = await createUser(db, {
      email: email(shop.key),
      phone: phoneIn(shop.city, random),
      fullName: shop.owner,
      password: DEMO_PASSWORD,
    });
    const merchant = await createMerchant(db, {
      name: shop.name,
      contactEmail: owner.email,
      contactPhone: owner.phone!,
      city: shop.city,
      ownerId: owner.id,
    });
    for (const store of shop.stores) {
      await createStore(db, merchant.id, shop.city, {
        ...store,
        contact_name: shop.owner,
        contact_phone: owner.phone!,
        opens_at: '08:00',
        closes_at: '19:00',
        is_default: store === shop.stores[0],
      });
    }
    for (const [key, fullName, role] of shop.staff ?? []) {
      const user = await createUser(db, { email: email(key), fullName, password: DEMO_PASSWORD });
      await db.query(
        'INSERT INTO merchant_members (merchant_id, user_id, role) VALUES ($1, $2, $3)',
        [merchant.id, user.id, role],
      );
    }
    await setMerchantStatus(db, merchant.id, 'active');
    if (shop.invoice)
      await setBilling(db, merchant.id, {
        billing_mode: 'invoice',
        credit_limit_minor: 60_000_000,
      });
    await bankAccount('merchant', merchant.id, shop.name, shop.name, shop.city, random);
    await db.query('UPDATE merchants SET created_at = $2, approved_at = $2 WHERE id = $1', [
      merchant.id,
      joined,
    ]);
    merchants.set(shop.key, await getMerchant(db, merchant.id));
  }
  await updateMerchant(db, merchants.get('greenbasket')!.id, {
    settings: { return_policy: 'hold_at_hub', default_package_size: 'medium' },
  });
  await seedWaitingShop(random);
  return merchants;
}

/** Signed up yesterday, not approved yet, so that ops has something to review. */
async function seedWaitingShop(random: Random) {
  const owner = await createUser(pool, {
    email: email('newshop'),
    phone: phoneIn('lagos', random),
    fullName: 'Halima Danjuma',
    password: DEMO_PASSWORD,
  });
  const merchant = await createMerchant(pool, {
    name: 'Halima Home',
    contactEmail: owner.email,
    contactPhone: owner.phone!,
    city: 'lagos',
    ownerId: owner.id,
  });
  await pool.query(`UPDATE merchants SET created_at = now() - interval '1 day' WHERE id = $1`, [
    merchant.id,
  ]);
}

export async function seedRiders(
  random: Random,
  now: Date,
  reviewerId: string,
): Promise<RiderProfile[]> {
  const riders: RiderProfile[] = [];
  const joined = new Date(now.getTime() - 150 * 86_400_000);
  for (const [i, [key, fullName, city, vehicle, plate]] of RIDERS.entries()) {
    const user = await createUser(pool, {
      email: email(key),
      phone: phoneIn(city, random),
      fullName,
      password: DEMO_PASSWORD,
      role: 'rider',
    });
    const id = newId('rid');
    await pool.query(
      `INSERT INTO riders (id, user_id, city, vehicle_type, plate_number, status, is_online, created_at)
       VALUES ($1, $2, $3, $4, $5, 'active', $6, $7)`,
      [id, user.id, city, vehicle, plate, i % 5 !== 4, joined],
    );
    for (const kind of DOCUMENT_KINDS) {
      const expires = ['licence', 'insurance', 'vehicle_papers'].includes(kind);
      // One licence runs out next week.
      const days = key === 'segun' && kind === 'licence' ? 7 : random.int(60, 400);
      await pool.query(
        `INSERT INTO rider_documents (id, rider_id, kind, file_ref, status, expires_on, reviewed_by, reviewed_at, created_at)
         VALUES ($1, $2, $3, $4, 'approved', $5, $6, $7, $7)`,
        [
          newId('doc'),
          id,
          kind,
          `documents/${key}/${kind}.jpg`,
          expires ? shiftDay(businessDate(now, city), days) : null,
          reviewerId,
          joined,
        ],
      );
    }
    await bankAccount('rider', id, fullName, fullName, city, random);
    riders.push(await getRider(pool, id));
  }
  await seedLocations(random, now);
  return riders;
}

/** Riders stand near a shop. Their phones last reported a moment ago. */
export async function seedLocations(random: Random, now: Date) {
  const rows = await many<{ id: string; lat: number; lng: number }>(
    pool,
    `SELECT DISTINCT ON (r.id) r.id, s.lat, s.lng FROM riders r JOIN stores s ON s.city = r.city ORDER BY r.id, md5(r.id || s.id)`,
  );
  for (const row of rows) {
    await pool.query(
      `INSERT INTO rider_locations (rider_id, lat, lng, accuracy_m, heading, recorded_at) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (rider_id) DO UPDATE SET lat = EXCLUDED.lat, lng = EXCLUDED.lng, recorded_at = EXCLUDED.recorded_at`,
      [
        row.id,
        row.lat + random.between(-0.015, 0.015),
        row.lng + random.between(-0.015, 0.015),
        12,
        random.int(0, 359),
        now,
      ],
    );
  }
}

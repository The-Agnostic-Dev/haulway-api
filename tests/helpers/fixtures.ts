import { pool } from '../../src/lib/db.js';
import type { CitySlug } from '../../src/lib/cities.js';
import { newId, randomString } from '../../src/lib/ids.js';
import { SYSTEM, type StaffRole } from '../../src/http/actor.js';
import { createUser } from '../../src/modules/auth/service.js';
import { createSession } from '../../src/modules/auth/sessions.js';
import { assignManually } from '../../src/modules/dispatch/service.js';
import { postJournal } from '../../src/modules/ledger/journal.js';
import { merchantMain, platform } from '../../src/modules/ledger/wallets.js';
import {
  createMerchant,
  getMerchant,
  setMerchantStatus,
} from '../../src/modules/merchants/service.js';
import { createOrder, type CreateOrderInput } from '../../src/modules/orders/create.js';
import type { OrderRow } from '../../src/modules/orders/types.js';
import * as trip from '../../src/modules/riders/trip.js';
import { createStore } from '../../src/modules/stores/service.js';
import { tx, one } from '../../src/lib/db.js';

const PLACES: Record<
  CitySlug,
  {
    store: { lat: number; lng: number };
    dropoff: { lat: number; lng: number };
    phone: () => string;
  }
> = {
  lagos: {
    store: { lat: 6.5083, lng: 3.3667 },
    dropoff: { lat: 6.5244, lng: 3.3792 },
    phone: () => `+234803${randomString(7, '0123456789')}`,
  },
  accra: {
    store: { lat: 5.5562, lng: -0.1829 },
    dropoff: { lat: 5.5742, lng: -0.1719 },
    phone: () => `+23324${randomString(7, '0123456789')}`,
  },
  nairobi: {
    store: { lat: -1.2657, lng: 36.8031 },
    dropoff: { lat: -1.2831, lng: 36.8172 },
    phone: () => `+254712${randomString(6, '0123456789')}`,
  },
};

export const placesIn = (city: CitySlug) => PLACES[city];
const uniqueEmail = (kind: string) => `${kind}-${randomString(10)}@example.test`;

export async function aShop(options: { city?: CitySlug; balanceMinor?: number } = {}) {
  const city = options.city ?? 'lagos';
  const owner = await createUser(pool, {
    email: uniqueEmail('owner'),
    phone: PLACES[city].phone(),
    fullName: 'Test Owner',
    password: 'correct horse battery',
  });
  const created = await createMerchant(pool, {
    name: `Shop ${randomString(5)}`,
    contactEmail: owner.email,
    contactPhone: owner.phone!,
    city,
    ownerId: owner.id,
  });
  await setMerchantStatus(pool, created.id, 'active');
  const store = await createStore(pool, created.id, city, {
    name: 'Main',
    address: '1 Test Street',
    ...PLACES[city].store,
    contact_name: 'Test Owner',
    contact_phone: owner.phone!,
    opens_at: '08:00',
    closes_at: '19:00',
    is_default: true,
  });
  const merchant = await getMerchant(pool, created.id);
  if (options.balanceMinor !== 0) await fund(merchant.id, options.balanceMinor ?? 5_000_000);
  const { token } = await createSession(pool, owner.id);
  return { merchant, owner, store, token, headers: { authorization: `Bearer ${token}` } };
}
export type Shop = Awaited<ReturnType<typeof aShop>>;

export async function fund(merchantId: string, amountMinor: number) {
  const merchant = await getMerchant(pool, merchantId);
  await tx((db) =>
    postJournal(db, {
      kind: 'topup',
      reference: newId('pay'),
      description: 'Test top-up',
      movements: [
        { wallet: merchantMain(merchantId, merchant.currency), amountMinor },
        { wallet: platform('provider', merchant.currency), amountMinor: -amountMinor },
      ],
    }),
  );
}

export async function aRider(
  options: {
    city?: CitySlug;
    vehicle?: string;
    online?: boolean;
    at?: { lat: number; lng: number };
  } = {},
) {
  const city = options.city ?? 'lagos';
  const user = await createUser(pool, {
    email: uniqueEmail('rider'),
    phone: PLACES[city].phone(),
    fullName: 'Test Rider',
    password: 'correct horse battery',
    role: 'rider',
  });
  const id = newId('rid');
  await pool.query(
    `INSERT INTO riders (id, user_id, city, vehicle_type, plate_number, status, is_online)
     VALUES ($1, $2, $3, $4, 'TST-001-AA', 'active', $5)`,
    [id, user.id, city, options.vehicle ?? 'motorbike', options.online ?? true],
  );
  const at = options.at ?? PLACES[city].store;
  await pool.query(
    'INSERT INTO rider_locations (rider_id, lat, lng, recorded_at) VALUES ($1, $2, $3, now())',
    [id, at.lat, at.lng],
  );
  const { token } = await createSession(pool, user.id);
  return { id, user, token, headers: { authorization: `Bearer ${token}` } };
}

export async function aStaff(role: StaffRole) {
  const user = await createUser(pool, {
    email: uniqueEmail(role),
    fullName: `Test ${role}`,
    password: 'correct horse battery',
    role,
  });
  const { token } = await createSession(pool, user.id);
  return { id: user.id, role, headers: { authorization: `Bearer ${token}` } };
}

export async function anOrder(
  shop: Shop,
  input: Partial<CreateOrderInput> = {},
): Promise<OrderRow> {
  const city = shop.merchant.city;
  const { order } = await createOrder(
    {
      merchantId: shop.merchant.id,
      recipientName: 'Ada Obi',
      recipientPhone: PLACES[city].phone(),
      dropoffAddress: '22 Sample Road',
      dropoff: PLACES[city].dropoff,
      packageSize: 'small',
      service: 'standard',
      codMinor: 0,
      declaredValueMinor: 0,
      ...input,
      ...(input.paymentMethod === 'card' ? { deferCheckout: true } : {}),
    },
    { type: 'merchant', id: shop.owner.id },
    shop.owner.id,
  );
  return order;
}

/** Moves an order to a stage of the trip with a given rider. */
export async function bringTo(
  order: OrderRow,
  riderId: string,
  stage:
    'assigned' | 'arrived_pickup' | 'picked_up' | 'in_transit' | 'arrived_dropoff' | 'delivered',
) {
  const steps = {
    assigned: () => assignManually(order.id, riderId, SYSTEM),
    arrived_pickup: () => trip.arriveAtPickup(order.id, riderId),
    picked_up: () => trip.pickUp(order.id, riderId),
    in_transit: () => trip.startTransit(order.id, riderId),
    arrived_dropoff: () => trip.arriveAtDropoff(order.id, riderId),
    delivered: () =>
      trip.deliver(order.id, riderId, {
        kind: 'code',
        code: order.delivery_code!,
        codCollectedMinor: order.cod_minor || null,
      }),
  };
  for (const [name, step] of Object.entries(steps)) {
    await step();
    if (name === stage) break;
  }
  return reload(order.id);
}

export const reload = async (id: string) =>
  (await one<OrderRow>(pool, 'SELECT * FROM orders WHERE id = $1', [id]))!;

export async function balance(ownerType: string, ownerId: string, kind: string) {
  const row = await one<{ balance_minor: number; held_minor: number }>(
    pool,
    'SELECT balance_minor, held_minor FROM wallets WHERE owner_type = $1 AND owner_id = $2 AND kind = $3',
    [ownerType, ownerId, kind],
  );
  return row ?? { balance_minor: 0, held_minor: 0 };
}

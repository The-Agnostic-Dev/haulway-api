import { beforeAll, expect, it } from 'vitest';
import { aShop, anOrder, placesIn } from './helpers/fixtures.js';
import { request } from './helpers/app.js';

const blockedNames = ['Blocked Alpha', 'Blocked Beta'];
const activeNames = ['Active Gamma', 'Active Delta'];

let shop: Awaited<ReturnType<typeof aShop>>;
let blockedIds: string[] = [];

const bodyOf = async (response: any) => {
  if (typeof response.json === 'function') return response.json();
  if ('body' in response)
    return typeof response.body === 'string' ? JSON.parse(response.body) : response.body;
  if ('json' in response) return response.json;
  return response;
};

const call = async (method: string, url: string, options: any = {}) => {
  const response = await request(method, url, options);
  return { status: response.status, body: (await bodyOf(response)) as any };
};

beforeAll(async () => {
  shop = await aShop();
  for (const name of [...blockedNames, ...activeNames]) {
    await anOrder(shop, {
      recipientName: name,
      recipientPhone: placesIn(shop.merchant.city).phone(),
    });
  }

  const listed = await call('GET', '/v2/customers?q=Blocked', { headers: shop.headers });
  expect(listed.status).toBe(200);
  blockedIds = listed.body.data.map((customer: any) => customer.id);
  expect(blockedIds).toHaveLength(blockedNames.length);

  for (const id of blockedIds) {
    const patched = await call('PATCH', `/v2/customers/${id}`, {
      headers: shop.headers,
      payload: { blocked: true },
    });
    expect(patched.status).toBe(200);
    expect(patched.body.data.blocked).toBe(true);
  }
});

it('lists only blocked customers with blocked_at when blocked=true', async () => {
  const res = await call('GET', '/v2/customers?blocked=true', { headers: shop.headers });
  expect(res.status).toBe(200);
  const customers = res.body.data as any[];
  expect(customers.map((customer) => customer.name).sort()).toEqual([...blockedNames].sort());
  for (const customer of customers) {
    expect(customer.blocked).toBe(true);
    expect(customer.blocked_at).not.toBeNull();
  }
});

it('keeps search, limit and cursor pagination working with blocked=true', async () => {
  const first = await call('GET', '/v2/customers?blocked=true&q=Blocked&limit=1', {
    headers: shop.headers,
  });
  expect(first.status).toBe(200);
  expect(first.body.data).toHaveLength(1);
  expect(first.body.page.next_cursor).toBeTruthy();

  const second = await call(
    'GET',
    `/v2/customers?blocked=true&q=Blocked&limit=1&cursor=${encodeURIComponent(first.body.page.next_cursor)}`,
    { headers: shop.headers },
  );
  expect(second.status).toBe(200);
  expect(second.body.data).toHaveLength(1);
  expect(second.body.page.next_cursor).toBeNull();

  const seen = [first.body.data[0].id, second.body.data[0].id].sort();
  expect(seen).toEqual([...blockedIds].sort());
});

it('returns every customer when blocked is false or absent', async () => {
  const expected = [...blockedNames, ...activeNames].sort();
  for (const url of ['/v2/customers', '/v2/customers?blocked=false']) {
    const res = await call('GET', url, { headers: shop.headers });
    expect(res.status).toBe(200);
    expect(res.body.data.map((customer: any) => customer.name).sort()).toEqual(expected);
  }
});

it('keeps the blocked flag and existing fields on a blocked list item', async () => {
  const res = await call('GET', '/v2/customers?blocked=true&q=Blocked%20Alpha', {
    headers: shop.headers,
  });
  expect(res.status).toBe(200);
  expect(res.body.data).toHaveLength(1);
  const customer = res.body.data[0];
  expect(customer.name).toBe('Blocked Alpha');
  expect(customer.blocked).toBe(true);
  expect(customer.blocked_at).not.toBeNull();
  expect(customer).toHaveProperty('id');
  expect(customer).toHaveProperty('phone');
  expect(customer).toHaveProperty('orders_count');
  expect(customer).toHaveProperty('last_order_at');
  expect(customer).toHaveProperty('created_at');
});

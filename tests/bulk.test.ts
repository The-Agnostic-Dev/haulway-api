import { describe, expect, it } from 'vitest';
import { pool } from '../src/lib/db.js';
import { drainJobs } from '../src/modules/jobs/runner.js';
import { request } from './helpers/app.js';
import { aShop } from './helpers/fixtures.js';

const FILE = [
  'Name,Phone,Address,Lat,Lng,Size,COD,Ref',
  'Ada Obi,08031234567,"22 Sample Road, Yaba",6.5244,3.3792,small,"15,000",A-1',
  'Femi Ade,12345,4 Other Road,6.5144,3.3692,small,,A-2',
  'Uche Eze,08051234567,9 Third Road,6.5194,3.3732,medium,,A-3',
  'Same Ref,08051234568,9 Fourth Road,6.5194,3.3732,medium,,A-3',
].join('\n');

describe('bulk upload', () => {
  it('books the good rows and explains the others', async () => {
    const shop = await aShop();
    const created = await request('POST', '/v2/bulk-uploads', {
      headers: shop.headers,
      payload: { filename: 'monday.csv', content: FILE },
    });
    expect(created.body.data).toMatchObject({ total_rows: 4, valid_rows: 2, status: 'ready' });
    const { id } = created.body.data;
    expect(
      (await request('POST', `/v2/bulk-uploads/${id}/confirm`, { headers: shop.headers })).status,
    ).toBe(202);
    await drainJobs();
    const { body } = await request('GET', `/v2/bulk-uploads/${id}`, { headers: shop.headers });
    expect(body.data).toMatchObject({ status: 'done', created_orders: 2 });
    expect(body.data.rows.map((r: any) => [r.row, r.order !== null, r.errors.length])).toEqual([
      [2, true, 0],
      [3, false, 1],
      [4, true, 0],
      [5, false, 1],
    ]);
    const { rows } = await pool.query(
      `SELECT cod_minor FROM orders WHERE merchant_id = $1 AND merchant_reference = 'A-1'`,
      [shop.merchant.id],
    );
    expect(rows[0].cod_minor).toBe(1_500_000);
  });

  it('keeps going when the money runs out', async () => {
    const shop = await aShop({ balanceMinor: 200_000 });
    const { body } = await request('POST', '/v2/bulk-uploads', {
      headers: shop.headers,
      payload: { filename: 'x.csv', content: FILE },
    });
    await request('POST', `/v2/bulk-uploads/${body.data.id}/confirm`, { headers: shop.headers });
    await drainJobs();
    const after = await request('GET', `/v2/bulk-uploads/${body.data.id}`, {
      headers: shop.headers,
    });
    expect(after.body.data.status).toBe('done');
    expect(after.body.data.created_orders).toBeLessThan(2);
  });
});

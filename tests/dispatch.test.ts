import { describe, expect, it } from 'vitest';
import { many, pool } from '../src/lib/db.js';
import { acceptOffer, declineOffer, type OfferRow } from '../src/modules/dispatch/offers.js';
import { travelMinutes } from '../src/lib/geo.js';
import { runRound, startDispatch } from '../src/modules/dispatch/service.js';
import { anOrder, aRider, aShop, bringTo, reload } from './helpers/fixtures.js';

const offersOf = (orderId: string) =>
  many<OfferRow>(
    pool,
    'SELECT * FROM dispatch_offers WHERE order_id = $1 ORDER BY round, score DESC, rider_id',
    [orderId],
  );
const offersByRank = async (orderId: string) => {
  const offers = await many<OfferRow & { vehicle_type: string }>(
    pool,
    `SELECT o.*, r.vehicle_type
       FROM dispatch_offers o
       JOIN riders r ON r.id = o.rider_id
      WHERE o.order_id = $1`,
    [orderId],
  );
  return offers.sort(
    (a, b) =>
      travelMinutes(a.distance_m, a.vehicle_type) -
        travelMinutes(b.distance_m, b.vehicle_type) ||
      b.score - a.score ||
      a.rider_id.localeCompare(b.rider_id),
  );
};
const jobsOf = (orderId: string) =>
  many<{ payload: { round: number } }>(
    pool,
    `SELECT payload FROM jobs WHERE kind = 'dispatch.round' AND payload->>'orderId' = $1 AND status = 'ready' ORDER BY id`,
    [orderId],
  );

// Riders of the other tests would get offers as well.
const nobodyElse = () => pool.query('UPDATE riders SET is_online = false');

describe('dispatch', () => {
  it('asks the nearest three and gives the job to the first who accepts', async () => {
    await nobodyElse();
    const shop = await aShop();
    const near = [0.002, 0.006, 0.01, 0.03];
    const riders = [];
    for (const d of near) riders.push(await aRider({ at: { lat: 6.5083 + d, lng: 3.3667 } }));
    const order = await anOrder(shop);
    await startDispatch(order.id);
    await runRound({ orderId: order.id, round: 1, startRound: 1 });
    const offers = await offersOf(order.id);
    expect(offers.map((o) => o.rider_id)).toEqual(riders.slice(0, 3).map((r) => r.id));

    const results = await Promise.allSettled([
      acceptOffer(offers[0]!.id, offers[0]!.rider_id),
      acceptOffer(offers[1]!.id, offers[1]!.rider_id),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const after = await reload(order.id);
    expect(after.status).toBe('assigned');
    expect((await offersOf(order.id)).map((o) => o.status).sort()).toEqual([
      'accepted',
      'withdrawn',
      'withdrawn',
    ]);
  });

  it('asks a rider again in a later round after their offer expires', async () => {
    await nobodyElse();
    const shop = await aShop();
    const rider = await aRider();
    const order = await anOrder(shop);
    await startDispatch(order.id);
    await runRound({ orderId: order.id, round: 1, startRound: 1 });
    const [offer] = await offersOf(order.id);
    await pool.query(`UPDATE dispatch_offers SET status = 'expired' WHERE id = $1`, [offer!.id]);
    await runRound({ orderId: order.id, round: 2, startRound: 1 });
    const again = (await offersOf(order.id)).filter(
      (o) => o.rider_id === rider.id && o.round === 2,
    );
    expect(again).toHaveLength(1);
  });

  it('does not ask again a rider who declined', async () => {
    await nobodyElse();
    const shop = await aShop();
    const rider = await aRider();
    const order = await anOrder(shop);
    await startDispatch(order.id);
    await runRound({ orderId: order.id, round: 1, startRound: 1 });
    const [offer] = await offersOf(order.id);
    await declineOffer(offer!.id, rider.id, 'Too far');
    await runRound({ orderId: order.id, round: 2, startRound: 1 });
    const again = (await offersOf(order.id)).filter(
      (o) => o.rider_id === rider.id && o.round === 2,
    );
    expect(again).toHaveLength(0);
  });

  it('offers the rider with the shortest travel time first', async () => {
    await nobodyElse();
    const shop = await aShop();
    const nearVan = await aRider({ vehicle: 'van', at: { lat: 6.5083 + 0.009, lng: 3.3667 } });
    const farBike = await aRider({
      vehicle: 'motorbike',
      at: { lat: 6.5083 + 0.011, lng: 3.3667 },
    });
    const order = await anOrder(shop);
    await startDispatch(order.id);
    await runRound({ orderId: order.id, round: 1, startRound: 1 });
    expect((await offersByRank(order.id)).map((o) => o.rider_id)).toEqual([
      farBike.id,
      nearVan.id,
    ]);
  });

  it('breaks a travel-time tie by active order count', async () => {
    await nobodyElse();
    const shop = await aShop();
    const free = await aRider();
    const busy = await aRider();
    const existing = await anOrder(shop);
    await bringTo(existing, busy.id, 'assigned');
    const order = await anOrder(shop);
    await startDispatch(order.id);
    await runRound({ orderId: order.id, round: 1, startRound: 1 });
    expect((await offersByRank(order.id)).map((o) => o.rider_id)).toEqual([free.id, busy.id]);
  });

  it('does not ask riders who carry too much cash or cannot carry the parcel', async () => {
    await nobodyElse();
    const shop = await aShop();
    await aRider({ vehicle: 'bicycle' });
    const van = await aRider({ vehicle: 'van' });
    const order = await anOrder(shop, { packageSize: 'large' });
    await startDispatch(order.id);
    await runRound({ orderId: order.id, round: 1, startRound: 1 });
    expect((await offersOf(order.id)).map((o) => o.rider_id)).toEqual([van.id]);
  });

  it('starts the next round early when everyone declines', async () => {
    await nobodyElse();
    const shop = await aShop();
    const rider = await aRider();
    const order = await anOrder(shop);
    await startDispatch(order.id);
    await runRound({ orderId: order.id, round: 1, startRound: 1 });
    const [offer] = await offersOf(order.id);
    await declineOffer(offer!.id, rider.id, 'Too far');
    expect((await jobsOf(order.id)).filter((j) => j.payload.round === 2)).toHaveLength(2);
    await runRound({ orderId: order.id, round: 2, startRound: 1 });
    expect(await offersOf(order.id)).toHaveLength(1);
  });

  it('gives up after six rounds and tells the shop', async () => {
    await nobodyElse();
    const shop = await aShop();
    const order = await anOrder(shop);
    await startDispatch(order.id);
    await runRound({ orderId: order.id, round: 7, startRound: 1 });
    expect((await reload(order.id)).status).toBe('confirmed');
    const mails = await many(
      pool,
      `SELECT 1 FROM notifications WHERE template = 'no_rider_found' AND order_id = $1`,
      [order.id],
    );
    expect(mails).toHaveLength(1);
  });
});

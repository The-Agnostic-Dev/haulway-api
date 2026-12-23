import { describe, expect, it } from 'vitest';
import { many, pool } from '../src/lib/db.js';
import {
  acceptOffer,
  declineOffer,
  openOffersFor,
  type OfferRow,
} from '../src/modules/dispatch/offers.js';
import { runRound, startDispatch } from '../src/modules/dispatch/service.js';
import { anOrder, aRider, aShop, bringTo, reload } from './helpers/fixtures.js';

const offersOf = (orderId: string) =>
  many<OfferRow>(
    pool,
    'SELECT * FROM dispatch_offers WHERE order_id = $1 ORDER BY round, score DESC',
    [orderId],
  );
const offersInOrder = (orderId: string) =>
  many<OfferRow>(
    pool,
    'SELECT * FROM dispatch_offers WHERE order_id = $1 ORDER BY round, ctid',
    [orderId],
  );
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
    expect((await offersInOrder(order.id)).map((o) => o.rider_id)).toEqual([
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
    expect((await offersInOrder(order.id)).map((o) => o.rider_id)).toEqual([free.id, busy.id]);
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

  it('offers an Accra cash-on-delivery order to an online Accra rider', async () => {
    await nobodyElse();
    const shop = await aShop({ city: 'accra' });
    const rider = await aRider({ city: 'accra' });
    const order = await anOrder(shop, { codMinor: 50_000 });
    await startDispatch(order.id);
    await runRound({ orderId: order.id, round: 1, startRound: 1 });
    const offers = await offersOf(order.id);
    expect(offers.map((o) => o.rider_id)).toEqual([rider.id]);
    expect((await openOffersFor(pool, rider.id)).map((o) => o.order_id)).toContain(order.id);
    await acceptOffer(offers[0]!.id, rider.id);
    expect((await reload(order.id)).status).toBe('assigned');
    const events = await many(
      pool,
      `SELECT 1 FROM order_events WHERE order_id = $1 AND type = 'no_rider_found'`,
      [order.id],
    );
    expect(events).toHaveLength(0);
    const mails = await many(
      pool,
      `SELECT 1 FROM notifications WHERE template = 'no_rider_found' AND order_id = $1`,
      [order.id],
    );
    expect(mails).toHaveLength(0);
  });

  it('still offers an Accra prepaid order to an online Accra rider', async () => {
    await nobodyElse();
    const shop = await aShop({ city: 'accra' });
    const rider = await aRider({ city: 'accra' });
    const order = await anOrder(shop);
    await startDispatch(order.id);
    await runRound({ orderId: order.id, round: 1, startRound: 1 });
    const offers = await offersOf(order.id);
    expect(offers.map((o) => o.rider_id)).toEqual([rider.id]);
    await acceptOffer(offers[0]!.id, rider.id);
    expect((await reload(order.id)).status).toBe('assigned');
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

  it('keeps a live offer window open when a stale round job runs early', async () => {
    await nobodyElse();
    const shop = await aShop();
    const riders = [];
    for (const d of [0.002, 0.004, 0.006, 0.012, 0.016, 0.02]) {
      riders.push(await aRider({ at: { lat: 6.5083 + d, lng: 3.3667 } }));
    }
    const order = await anOrder(shop);
    await startDispatch(order.id);
    await runRound({ orderId: order.id, round: 1, startRound: 1 });

    const first = await offersOf(order.id);
    expect(first.map((o) => o.rider_id)).toEqual(riders.slice(0, 3).map((r) => r.id));
    const window = new Map(first.map((o) => [o.id, o.expires_at]));

    await declineOffer(first[0]!.id, riders[0]!.id, 'Too far');
    const live = (await offersOf(order.id)).filter((o) => o.status === 'offered');
    expect(live.map((o) => o.rider_id).sort()).toEqual([riders[1]!.id, riders[2]!.id].sort());
    for (const offer of live) expect(offer.expires_at).toEqual(window.get(offer.id));

    await declineOffer(first[1]!.id, riders[1]!.id, 'Too far');
    await declineOffer(first[2]!.id, riders[2]!.id, 'Too far');
    await runRound({ orderId: order.id, round: 2, startRound: 1 });
    const second = (await offersOf(order.id)).filter(
      (o) => o.round === 2 && o.status === 'offered',
    );
    expect(second.length).toBeGreaterThan(0);
    const secondWindow = new Map(second.map((o) => [o.id, o.expires_at]));

    await runRound({ orderId: order.id, round: 1, startRound: 1 });
    const after = (await offersOf(order.id)).filter(
      (o) => o.round === 2 && o.status === 'offered',
    );
    expect(after.map((o) => o.id).sort()).toEqual(second.map((o) => o.id).sort());
    for (const offer of after) expect(offer.expires_at).toEqual(secondWindow.get(offer.id));

    const target = after[0]!;
    await acceptOffer(target.id, target.rider_id);
    const assigned = await reload(order.id);
    expect(assigned.status).toBe('assigned');
    expect(assigned.rider_id).toBe(target.rider_id);
  });
});

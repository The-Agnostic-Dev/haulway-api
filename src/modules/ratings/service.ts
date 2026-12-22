import { many, one, tx, type Db } from '../../lib/db.js';
import { conflict, isUniqueViolation } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { findOrder } from '../orders/repository.js';

export const RATING_TAGS = [
  'on_time',
  'polite',
  'careful',
  'late',
  'rude',
  'damaged',
  'hard_to_reach',
] as const;

const WINDOW_DAYS = 7;
/** New riders start as if they had five 5-star ratings, so one bad day does not sink them. */
const PRIOR_COUNT = 5;
const PRIOR_STARS = 5;

export async function rateDelivery(
  code: string,
  input: { stars: number; tags: string[]; comment: string | null },
) {
  return tx(async (db) => {
    const order = await findOrder(db, code);
    if (order.status !== 'delivered' || !order.rider_id) {
      throw conflict('not_delivered', 'You can rate a delivery once it has arrived');
    }
    if (Date.now() - order.delivered_at!.getTime() > WINDOW_DAYS * 86_400_000) {
      throw conflict('rating_closed', 'Ratings close seven days after delivery');
    }
    try {
      await db.query(
        `INSERT INTO ratings (id, order_id, rider_id, stars, tags, comment) VALUES ($1, $2, $3, $4, $5, $6)`,
        [newId('rat'), order.id, order.rider_id, input.stars, input.tags, input.comment],
      );
    } catch (error) {
      if (isUniqueViolation(error))
        throw conflict('already_rated', 'You have already rated this delivery');
      throw error;
    }
    return refreshRating(db, order.rider_id);
  });
}

/** The last 100 visible ratings count. */
export async function refreshRating(db: Db, riderId: string) {
  const row = await one<{ count: number; sum: number }>(
    db,
    `SELECT count(*)::int AS count, COALESCE(sum(stars), 0)::int AS sum FROM (
       SELECT stars FROM ratings WHERE rider_id = $1 AND hidden_at IS NULL
        ORDER BY created_at DESC LIMIT 100) recent`,
    [riderId],
  );
  const average = (row!.sum + PRIOR_COUNT * PRIOR_STARS) / (row!.count + PRIOR_COUNT);
  await db.query(
    `UPDATE riders SET rating = round($2::numeric, 2),
            ratings_count = (SELECT count(*) FROM ratings WHERE rider_id = $1 AND hidden_at IS NULL)
      WHERE id = $1`,
    [riderId, average],
  );
  return { rating: Math.round(average * 100) / 100, count: row!.count };
}

export const listRatings = (db: Db, riderId: string, limit: number) =>
  many(
    db,
    `SELECT t.id, t.stars, t.tags, t.comment, t.hidden_at, t.created_at, o.code
       FROM ratings t JOIN orders o ON o.id = t.order_id
      WHERE t.rider_id = $1 ORDER BY t.created_at DESC LIMIT $2`,
    [riderId, limit],
  );

export async function hideRating(id: string, hidden: boolean) {
  return tx(async (db) => {
    const row = await one<{ rider_id: string }>(
      db,
      'UPDATE ratings SET hidden_at = CASE WHEN $2 THEN now() END WHERE id = $1 RETURNING rider_id',
      [id, hidden],
    );
    return row ? refreshRating(db, row.rider_id) : null;
  });
}

import { z } from 'zod';
import { badRequest } from './errors.js';

export const pageQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.string().optional(),
});

export interface Cursor {
  at: Date;
  id: string;
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export function encodeCursor(row: { created_at: Date; id: string }): string {
  return Buffer.from(JSON.stringify([row.created_at.toISOString(), row.id])).toString('base64url');
}

export function decodeCursor(cursor: string | undefined): Cursor | null {
  if (!cursor) return null;
  try {
    const [at, id] = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    const date = new Date(at);
    if (typeof id !== 'string' || Number.isNaN(date.getTime())) throw new Error('bad cursor');
    return { at: date, id };
  } catch {
    throw badRequest(
      'invalid_cursor',
      'This page link is no longer valid. Start from the first page.',
    );
  }
}

/** Repositories fetch limit + 1 rows; the extra row only tells us there is another page. */
export function toPage<T extends { created_at: Date; id: string }>(
  rows: T[],
  limit: number,
): Page<T> {
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return { items, nextCursor: rows.length > limit && last ? encodeCursor(last) : null };
}

/** Timestamps come back with millisecond precision, so compare at that precision too. */
export const cursorCondition = (alias: string) =>
  `(date_trunc('milliseconds', ${alias}.created_at), ${alias}.id) < (?, ?)`;

export const cursorOrder = (alias: string) =>
  `ORDER BY date_trunc('milliseconds', ${alias}.created_at) DESC, ${alias}.id DESC`;

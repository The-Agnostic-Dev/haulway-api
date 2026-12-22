import type { FastifyReply } from 'fastify';
import type { Page } from '../lib/pagination.js';

/** v2 envelope. */
export const data = <T>(value: T) => ({ data: value });

export const paged = <T, U>(page: Page<T>, map: (item: T) => U) => ({
  data: page.items.map(map),
  page: { next_cursor: page.nextCursor },
});

export function csv(reply: FastifyReply, filename: string, content: string) {
  return reply
    .header('content-type', 'text/csv; charset=utf-8')
    .header('content-disposition', `attachment; filename="${filename}"`)
    .send(content);
}

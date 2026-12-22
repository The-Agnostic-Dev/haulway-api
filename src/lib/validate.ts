import { z } from 'zod';
import { AppError } from './errors.js';

export function parse<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const result = schema.safeParse(input ?? {});
  if (result.success) return result.data;
  const fields = result.error.issues.map((issue) => ({
    field: issue.path.join('.'),
    message: issue.message,
  }));
  throw new AppError(422, 'validation_failed', 'Some fields need attention', { fields });
}

export const idParam = z.object({ id: z.string().min(1) });
export const dayString = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
export const latitude = z.number().min(-90).max(90);
export const longitude = z.number().min(-180).max(180);
export const minorAmount = z.number().int().min(0).max(1_000_000_000);
export const trimmed = (max: number, min = 1) => z.string().trim().min(min).max(max);
export const boolQuery = z.enum(['true', 'false']).transform((v) => v === 'true');
export const listQuery = z.string().transform((v) =>
  v
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
);

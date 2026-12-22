import type { FastifyInstance, InjectOptions } from 'fastify';
import { afterAll } from 'vitest';
import { buildApp } from '../../src/app.js';

let app: Promise<FastifyInstance> | null = null;

export async function request(
  method: InjectOptions['method'],
  url: string,
  options: Omit<InjectOptions, 'method' | 'url'> = {},
) {
  app ??= buildApp();
  const response = await (await app).inject({ method, url, ...options });
  let body: any = response.body;
  if (String(response.headers['content-type']).includes('json')) body = response.json();
  return { status: response.statusCode, body, headers: response.headers };
}

afterAll(async () => {
  if (app) await (await app).close();
  app = null;
});

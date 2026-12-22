import { upstream } from './errors.js';

export interface JsonResponse<T> {
  status: number;
  ok: boolean;
  body: T;
  text: string;
}

/** fetch with a hard timeout. Network failures and timeouts become provider errors. */
export async function fetchJson<T = unknown>(
  provider: string,
  url: string,
  init: RequestInit & { timeoutMs: number },
): Promise<JsonResponse<T>> {
  const { timeoutMs, ...rest } = init;
  let response: Response;
  try {
    response = await fetch(url, { ...rest, signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    const timedOut = (error as Error).name === 'TimeoutError';
    throw upstream(
      provider,
      timedOut ? `no answer within ${timeoutMs} ms` : 'could not be reached',
    );
  }
  const text = await response.text();
  let body: T;
  try {
    body = (text ? JSON.parse(text) : null) as T;
  } catch {
    body = null as T;
  }
  return { status: response.status, ok: response.ok, body, text };
}

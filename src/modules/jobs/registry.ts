import type { Job } from './queue.js';

export type JobHandler<P = any> = (payload: P, job: Job<P>) => Promise<void>;

const handlers = new Map<string, JobHandler>();

export function onJob<P>(kind: string, handler: JobHandler<P>) {
  if (handlers.has(kind)) throw new Error(`Two handlers for job ${kind}`);
  handlers.set(kind, handler as JobHandler);
}

export const handlerFor = (kind: string) => handlers.get(kind);
export const registeredKinds = () => [...handlers.keys()].sort();

import { describe, expect, it } from 'vitest';
import { one, pool } from '../src/lib/db.js';
import { claimJobs, enqueue, failJob } from '../src/modules/jobs/queue.js';
import { onJob } from '../src/modules/jobs/registry.js';
import { drainJobs, Worker } from '../src/modules/jobs/runner.js';

const seen: string[] = [];
onJob<{ name: string }>('test.note', async ({ name }) => {
  seen.push(name);
});
onJob('test.broken', async () => {
  throw new Error('nope');
});
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('the queue', () => {
  it('runs a job once when it is added twice with the same key', async () => {
    await enqueue(pool, 'test.note', { name: 'twice' }, { dedupeKey: 'same' });
    await enqueue(pool, 'test.note', { name: 'twice' }, { dedupeKey: 'same' });
    await drainJobs();
    expect(seen.filter((s) => s === 'twice')).toHaveLength(1);
  });

  it('never gives one job to two workers', async () => {
    for (let i = 0; i < 20; i++) await enqueue(pool, 'test.note', { name: `n${i}` });
    const claims = await Promise.all([
      claimJobs(pool, 'a', 15),
      claimJobs(pool, 'b', 15),
      claimJobs(pool, 'c', 15),
    ]);
    const ids = claims.flat().map((j) => j.id);
    expect(ids).toHaveLength(20);
    expect(new Set(ids).size).toBe(20);
  });

  it('waits longer after every failure and stops at the limit', async () => {
    await enqueue(pool, 'test.broken', {}, { maxAttempts: 2, dedupeKey: 'broken' });
    await drainJobs();
    const first = await one(pool, `SELECT * FROM jobs WHERE dedupe_key = 'broken'`);
    expect(first).toMatchObject({ status: 'ready', attempts: 1, last_error: 'nope' });
    expect(first.run_at.getTime()).toBeGreaterThan(Date.now());
    await failJob(pool, { ...first, attempts: 2, max_attempts: 2 }, new Error('again'));
    expect((await one(pool, 'SELECT status FROM jobs WHERE id = $1', [first.id]))!.status).toBe(
      'dead',
    );
  });
});

describe('the worker', () => {
  it('picks up new jobs', async () => {
    const worker = new Worker();
    worker.start();
    try {
      await sleep(100);
      await enqueue(pool, 'test.note', { name: 'live' });
      const deadline = Date.now() + 5_000;
      while (!seen.includes('live') && Date.now() < deadline) await sleep(50);
      expect(seen).toContain('live');
    } finally {
      await worker.stop();
    }
  });
});

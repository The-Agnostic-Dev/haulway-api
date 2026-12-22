import { randomUUID } from 'node:crypto';
import { config } from '../../lib/config.js';
import { pool } from '../../lib/db.js';
import { logger } from '../../lib/logger.js';
import { claimJobs, completeJob, failJob, releaseStuckJobs, type Job } from './queue.js';
import { handlerFor } from './registry.js';

export async function runJob(job: Job): Promise<boolean> {
  const handler = handlerFor(job.kind);
  try {
    if (!handler) throw new Error(`No handler for job ${job.kind}`);
    await handler(job.payload, job);
    await completeJob(pool, job.id);
    return true;
  } catch (error) {
    logger.warn({ err: error, job: job.id, kind: job.kind, attempt: job.attempts }, 'job failed');
    try {
      await failJob(pool, job, error as Error);
    } catch (failError) {
      logger.error(
        { err: failError, job: job.id, kind: job.kind },
        'failed to record job failure',
      );
    }
    return false;
  }
}

/** Runs everything that is due, including jobs those jobs add. For tests and the dev panel. */
export async function drainJobs(maxJobs = 500): Promise<number> {
  let ran = 0;
  while (ran < maxJobs) {
    const jobs = await claimJobs(pool, 'drain', 10);
    if (jobs.length === 0) return ran;
    for (const job of jobs) await runJob(job);
    ran += jobs.length;
  }
  return ran;
}

export class Worker {
  private readonly id = `worker-${randomUUID().slice(0, 8)}`;
  private stopping = false;
  private readonly active = new Set<Promise<unknown>>();
  private loop: Promise<void> | null = null;

  start() {
    logger.info({ worker: this.id }, 'worker started');
    this.loop = this.run();
  }

  private async run() {
    let lastRelease = 0;
    while (!this.stopping) {
      try {
        if (Date.now() - lastRelease > 30_000) {
          lastRelease = Date.now();
          const released = await releaseStuckJobs(pool, config.JOB_LOCK_TIMEOUT_SECONDS);
          if (released) logger.warn({ released }, 'released stuck jobs');
        }
        const free = config.WORKER_CONCURRENCY - this.active.size;
        const jobs = free > 0 ? await claimJobs(pool, this.id, free) : [];
        for (const job of jobs) {
          const running = runJob(job).finally(() => this.active.delete(running));
          this.active.add(running);
        }
        if (jobs.length === 0) await sleep(config.WORKER_POLL_MS);
      } catch (error) {
        logger.error({ err: error }, 'worker loop failed');
        await sleep(2_000);
      }
    }
  }

  async stop() {
    this.stopping = true;
    await this.loop;
    await Promise.allSettled(this.active);
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

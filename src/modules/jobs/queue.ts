import { many, one, type Db } from '../../lib/db.js';

export interface Job<P = any> {
  id: number;
  queue: string;
  kind: string;
  payload: P;
  dedupe_key: string | null;
  attempts: number;
  max_attempts: number;
  run_at: Date;
}

export interface EnqueueOptions {
  queue?: string;
  runAt?: Date;
  dedupeKey?: string;
  maxAttempts?: number;
}

type JobAddedListener = () => void;
const jobAddedListeners = new Set<JobAddedListener>();

/** Registers a listener called when a job is added in this process. Returns an unsubscribe function. */
export function onJobAdded(listener: JobAddedListener): () => void {
  jobAddedListeners.add(listener);
  return () => {
    jobAddedListeners.delete(listener);
  };
}

function notifyJobAdded() {
  for (const listener of jobAddedListeners) {
    try {
      listener();
    } catch {
      // a listener must never make adding a job fail
    }
  }
}

/** Adds a job. With a dedupe key, a job that is still waiting or running is not added twice. */
export async function enqueue(db: Db, kind: string, payload: object, options: EnqueueOptions = {}) {
  await db.query(
    `INSERT INTO jobs (queue, kind, payload, dedupe_key, run_at, max_attempts)
     VALUES ($1, $2, $3, $4, COALESCE($5, now()), $6)
     ON CONFLICT (kind, dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('ready', 'running')
     DO NOTHING`,
    [
      options.queue ?? 'default',
      kind,
      JSON.stringify(payload),
      options.dedupeKey ?? null,
      options.runAt ?? null,
      options.maxAttempts ?? 8,
    ],
  );
  notifyJobAdded();
}

export function claimJobs(db: Db, workerId: string, limit: number): Promise<Job[]> {
  return many<Job>(
    db,
    `UPDATE jobs SET status = 'running', attempts = attempts + 1, locked_at = now(), locked_by = $1
      WHERE id IN (
        SELECT id FROM jobs WHERE status = 'ready' AND run_at <= now()
         ORDER BY run_at, id LIMIT $2 FOR UPDATE SKIP LOCKED)
      RETURNING *`,
    [workerId, limit],
  );
}

export async function completeJob(db: Db, id: number) {
  await db.query(
    `UPDATE jobs SET status = 'done', finished_at = now(), locked_at = NULL, last_error = NULL WHERE id = $1`,
    [id],
  );
}

/** 15 s, 60 s, 4 min, 16 min... capped at six hours. */
export function backoffSeconds(attempt: number): number {
  return Math.min(6 * 3600, 15 * 4 ** Math.max(0, attempt - 1));
}

export async function failJob(db: Db, job: Job, error: Error) {
  const dead = job.attempts >= job.max_attempts;
  await db.query(
    `UPDATE jobs SET status = $2, last_error = $3, locked_at = NULL, locked_by = NULL,
            run_at = now() + make_interval(secs => $4),
            finished_at = CASE WHEN $2 = 'dead' THEN now() END
      WHERE id = $1`,
    [job.id, dead ? 'dead' : 'ready', error.message.slice(0, 2000), backoffSeconds(job.attempts)],
  );
}

/** Jobs whose worker died come back. Their attempt still counts. */
export async function releaseStuckJobs(db: Db, olderThanSeconds: number): Promise<number> {
  const { rowCount } = await db.query(
    `UPDATE jobs SET status = 'ready', locked_at = NULL, locked_by = NULL, run_at = now()
      WHERE status = 'running' AND locked_at < now() - make_interval(secs => $1)`,
    [olderThanSeconds],
  );
  return rowCount ?? 0;
}

export async function cancelJobs(db: Db, kind: string, dedupeKey: string) {
  await db.query(
    `UPDATE jobs SET status = 'cancelled', finished_at = now()
      WHERE kind = $1 AND dedupe_key = $2 AND status = 'ready'`,
    [kind, dedupeKey],
  );
}

export async function queueStats(db: Db) {
  const row = await one<{
    ready: number;
    running: number;
    dead: number;
    oldest_seconds: number | null;
  }>(
    db,
    `SELECT count(*) FILTER (WHERE status = 'ready')::int AS ready,
            count(*) FILTER (WHERE status = 'running')::int AS running,
            count(*) FILTER (WHERE status = 'dead')::int AS dead,
            extract(epoch FROM now() - min(run_at) FILTER (WHERE status = 'ready' AND run_at <= now()))::int
              AS oldest_seconds
       FROM jobs`,
  );
  return row!;
}

export async function retryDeadJob(db: Db, id: number): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE jobs SET status = 'ready', attempts = 0, run_at = now(), finished_at = NULL
      WHERE id = $1 AND status = 'dead'`,
    [id],
  );
  return rowCount === 1;
}

export async function purgeFinishedJobs(db: Db, olderThanDays = 7): Promise<number> {
  const { rowCount } = await db.query(
    `DELETE FROM jobs WHERE status IN ('done', 'cancelled')
        AND finished_at < now() - make_interval(days => $1)`,
    [olderThanDays],
  );
  return rowCount ?? 0;
}

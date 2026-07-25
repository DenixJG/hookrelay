import type { Pool } from 'pg';
import { ensureHistoryPartition } from './history.js';
import type { Job } from './types.js';

/** Postgres raises check_violation when no partition accepts the row. */
const NO_PARTITION = '23514';

export interface CompleteContext {
  pool: Pool;
  schema: string;
  now: () => Date;
  onComplete: 'archive' | 'delete';
}

interface HistoryEntry {
  job: Job;
  outcome: 'completed' | 'failed';
  finishedAt: Date;
  lastError: string | null;
}

async function writeHistory(ctx: CompleteContext, entry: HistoryEntry): Promise<void> {
  if (ctx.onComplete === 'delete') {
    return;
  }

  const sql = `INSERT INTO ${ctx.schema}.steadyq_history
      (job_id, queue, outcome, attempts, enqueued_at, finished_at, last_error)
    VALUES ($1, $2, $3, $4, $5, $6, $7)`;
  const params = [
    entry.job.id,
    entry.job.queue,
    entry.outcome,
    entry.job.attempt,
    entry.job.enqueuedAt,
    entry.finishedAt,
    entry.lastError,
  ];

  try {
    await ctx.pool.query(sql, params);
  } catch (error) {
    if ((error as { code?: string }).code !== NO_PARTITION) {
      throw error;
    }
    // First finish of the day. Create the partition and write again.
    await ensureHistoryPartition(ctx.pool, ctx.schema, entry.finishedAt);
    await ctx.pool.query(sql, params);
  }
}

/**
 * Deletes the job and archives the result. Returns false when another worker
 * took the lease over, which is detected by fencing on available_at: a reclaim
 * moves that column, so the delete matches nothing and nothing is archived.
 */
export async function ack(ctx: CompleteContext, job: Job): Promise<boolean> {
  const deleted = await ctx.pool.query(
    `DELETE FROM ${ctx.schema}.steadyq_jobs
      WHERE id = $1 AND available_at = $2 AND leased_by = $3`,
    [job.id, job.availableAt, job.leasedBy],
  );
  if (deleted.rowCount === 0) {
    return false;
  }

  await writeHistory(ctx, {
    job,
    outcome: 'completed',
    finishedAt: ctx.now(),
    lastError: null,
  });
  return true;
}

export type NackOutcome = 'retried' | 'failed' | 'lease-lost';

export interface NackOptions {
  retryAt: Date;
  error?: string | undefined;
}

export interface FailOptions {
  reason?: string | undefined;
}

/**
 * Either reschedules the job or retires it when the attempts are used up. The
 * attempt counter was already incremented at claim time, so the comparison here
 * is against the value the worker is holding.
 */
export async function nack(
  ctx: CompleteContext,
  job: Job,
  opts: NackOptions,
): Promise<NackOutcome> {
  if (job.attempt >= job.maxAttempts) {
    const retired = await fail(ctx, job, { reason: opts.error });
    return retired ? 'failed' : 'lease-lost';
  }

  const updated = await ctx.pool.query(
    `UPDATE ${ctx.schema}.steadyq_jobs SET
         available_at = $1,
         leased_by    = NULL,
         leased_at    = NULL
      WHERE id = $2 AND available_at = $3 AND leased_by = $4`,
    [opts.retryAt, job.id, job.availableAt, job.leasedBy],
  );
  return updated.rowCount === 0 ? 'lease-lost' : 'retried';
}

/** Retires the job now, whatever the attempt count says. */
export async function fail(
  ctx: CompleteContext,
  job: Job,
  opts: FailOptions = {},
): Promise<boolean> {
  const deleted = await ctx.pool.query(
    `DELETE FROM ${ctx.schema}.steadyq_jobs
      WHERE id = $1 AND available_at = $2 AND leased_by = $3`,
    [job.id, job.availableAt, job.leasedBy],
  );
  if (deleted.rowCount === 0) {
    return false;
  }

  await writeHistory(ctx, {
    job,
    outcome: 'failed',
    finishedAt: ctx.now(),
    lastError: opts.reason ?? null,
  });
  return true;
}

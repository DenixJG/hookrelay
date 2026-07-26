import type { Pool } from 'pg';
import { JOB_COLUMNS, toJob, type JobRow } from './rows.ts';
import type { Job } from './types.ts';

export interface ClaimContext {
  pool: Pool;
  schema: string;
  now: () => Date;
}

export interface ClaimOptions {
  limit: number;
  leaseMs: number;
  workerId: string;
}

/**
 * One statement, one short transaction, and no network I/O anywhere near it.
 * The inner SELECT with SKIP LOCKED is what lets many workers compete without
 * blocking each other, and the outer UPDATE pushes available_at past the lease
 * so the row goes invisible to the next claimer.
 */
export async function claim(ctx: ClaimContext, queue: string, opts: ClaimOptions): Promise<Job[]> {
  if (!Number.isInteger(opts.limit) || opts.limit < 1) {
    throw new Error(`claim limit must be a positive integer, got ${String(opts.limit)}`);
  }
  if (!Number.isFinite(opts.leaseMs) || opts.leaseMs <= 0) {
    throw new Error(`claim leaseMs must be a positive number, got ${String(opts.leaseMs)}`);
  }

  const now = ctx.now();
  const deadline = new Date(now.getTime() + opts.leaseMs);

  const result = await ctx.pool.query<JobRow>(
    `UPDATE ${ctx.schema}.steadyq_jobs SET
         available_at = $1,
         attempt      = attempt + 1,
         leased_by    = $2,
         leased_at    = $3
     WHERE id IN (
         SELECT id FROM ${ctx.schema}.steadyq_jobs
         WHERE queue = $4 AND available_at <= $3
         ORDER BY available_at, id
         FOR UPDATE SKIP LOCKED
         LIMIT $5
     )
     RETURNING ${JOB_COLUMNS}`,
    [deadline, opts.workerId, now, queue, opts.limit],
  );

  return result.rows.map(toJob);
}

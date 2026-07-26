import type { Pool } from 'pg';
import { JOB_COLUMNS, toJob, type JobRow } from './rows.ts';
import type { Job } from './types.ts';

export interface LeaseContext {
  pool: Pool;
  schema: string;
  now: () => Date;
}

/**
 * For work that legitimately outlives one lease. The returned job carries the
 * new deadline, so the caller has to use it for the eventual ack. The old handle
 * stops working on purpose, since two live handles to the same job would defeat
 * the fence.
 */
export async function extendLease(ctx: LeaseContext, job: Job, ms: number): Promise<Job | null> {
  if (!Number.isFinite(ms) || ms <= 0) {
    throw new Error(`extendLease ms must be a positive number, got ${String(ms)}`);
  }
  const deadline = new Date(ctx.now().getTime() + ms);

  const updated = await ctx.pool.query<JobRow>(
    `UPDATE ${ctx.schema}.steadyq_jobs SET available_at = $1
      WHERE id = $2 AND available_at = $3 AND leased_by = $4
      RETURNING ${JOB_COLUMNS}`,
    [deadline, job.id, job.availableAt, job.leasedBy],
  );

  const row = updated.rows[0];
  return row === undefined ? null : toJob(row);
}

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
  /**
   * Never hold two jobs of the same partitionKey at once. Ordering costs
   * parallelism, so it is asked for per claim rather than imposed.
   */
  ordered?: boolean;
}

/**
 * One statement, one short transaction, and no network I/O anywhere near it.
 * The inner SELECT with SKIP LOCKED is what lets many workers compete without
 * blocking each other, and the outer UPDATE pushes available_at past the lease
 * so the row goes invisible to the next claimer.
 */
/**
 * Ordered claiming needs two statements in one transaction, and the reason is worth
 * writing down because a single statement looks like it should work and does not.
 *
 * The durable part of the guarantee is a NOT EXISTS that skips a partition already
 * holding a leased job. On its own that is not enough: under READ COMMITTED each
 * statement takes its own snapshot, so two concurrent claims both evaluate it
 * against a view from before the other committed, and both see the partition free.
 *
 * An advisory lock inside the same statement does not close that either. It is
 * released when the statement commits, so the second claimer can acquire it and
 * still be reading a stale snapshot.
 *
 * So the locks are taken in one statement and the claim runs in the next, inside the
 * same transaction. The second statement gets a fresh snapshot that sees every
 * committed claim, and the lock, which is transaction scoped, keeps anyone else from
 * being halfway through a claim on those partitions. Locks are taken in a
 * deterministic order so two workers cannot deadlock against each other.
 *
 * Within the claim itself, DISTINCT ON collapses candidates to one per partition,
 * because otherwise two rows of the same partition would both be claimed in a single
 * worker batch, breaking the order in the place nobody looks.
 *
 * The accepted consequence is that a batch can come back shorter than the limit.
 */
function lockPartitionsSql(schema: string): string {
  // The lock call goes in the select list over an already limited subquery. In a
  // WHERE clause the planner is free to reorder or short circuit around it, and a
  // condition like `... OR true` lets it skip the call entirely, which takes no
  // locks at all while looking like it does.
  return `SELECT s.partition_key,
                 pg_advisory_xact_lock(hashtext($1 || ':' || s.partition_key)) AS locked
     FROM (
       SELECT DISTINCT partition_key
         FROM ${schema}.steadyq_jobs
        WHERE queue = $1 AND available_at <= $2 AND partition_key IS NOT NULL
        ORDER BY partition_key
        LIMIT $3
     ) s`;
}

function orderedClaimSql(schema: string): string {
  return `WITH candidates AS (
    SELECT j.id, j.partition_key, j.available_at
      FROM ${schema}.steadyq_jobs j
     WHERE j.queue = $4 AND j.available_at <= $3
       AND (j.partition_key IS NULL OR j.partition_key = ANY($6::text[]))
       AND (j.partition_key IS NULL OR NOT EXISTS (
             SELECT 1 FROM ${schema}.steadyq_jobs held
              WHERE held.queue = $4
                AND held.partition_key = j.partition_key
                AND held.leased_by IS NOT NULL
                AND held.available_at > $3
           ))
     ORDER BY j.available_at, j.id
     FOR UPDATE SKIP LOCKED
     LIMIT $5
  ),
  one_per_partition AS (
    SELECT DISTINCT ON (COALESCE(partition_key, id::text)) id
      FROM candidates
     ORDER BY COALESCE(partition_key, id::text), available_at, id
  )
  UPDATE ${schema}.steadyq_jobs SET
      available_at = $1,
      attempt      = attempt + 1,
      leased_by    = $2,
      leased_at    = $3
    WHERE id IN (SELECT id FROM one_per_partition)
    RETURNING ${JOB_COLUMNS}`;
}

/**
 * Claiming with ordering held: lock the candidate partitions, then claim with a
 * snapshot that is newer than every claim anyone else has committed.
 */
async function claimOrdered(
  ctx: ClaimContext,
  queue: string,
  opts: ClaimOptions,
  now: Date,
  deadline: Date,
): Promise<Job[]> {
  const client = await ctx.pool.connect();
  try {
    await client.query('BEGIN');
    const locked = await client.query<{ partition_key: string }>(lockPartitionsSql(ctx.schema), [
      queue,
      now,
      opts.limit,
    ]);
    // Only the partitions actually locked are eligible. A partition that appeared
    // between the two statements is left for the next tick rather than claimed
    // without the lock that makes it safe.
    const result = await client.query<JobRow>(orderedClaimSql(ctx.schema), [
      deadline,
      opts.workerId,
      now,
      queue,
      opts.limit,
      locked.rows.map((row) => row.partition_key),
    ]);
    await client.query('COMMIT');
    return result.rows.map(toJob);
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function claim(ctx: ClaimContext, queue: string, opts: ClaimOptions): Promise<Job[]> {
  if (!Number.isInteger(opts.limit) || opts.limit < 1) {
    throw new Error(`claim limit must be a positive integer, got ${String(opts.limit)}`);
  }
  if (!Number.isFinite(opts.leaseMs) || opts.leaseMs <= 0) {
    throw new Error(`claim leaseMs must be a positive number, got ${String(opts.leaseMs)}`);
  }

  const now = ctx.now();
  const deadline = new Date(now.getTime() + opts.leaseMs);

  if (opts.ordered === true) {
    return claimOrdered(ctx, queue, opts, now, deadline);
  }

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

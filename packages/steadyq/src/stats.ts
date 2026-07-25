import type { Pool } from 'pg';

export interface StatsContext {
  pool: Pool;
  schema: string;
  now: () => Date;
}

export interface QueueStats {
  /** Jobs claimable right now. */
  ready: number;
  /** Jobs a worker currently holds. */
  leased: number;
  /**
   * Oldest enqueue time still in the hot table, whatever its state. The age of
   * the oldest pending job catches a stall long before depth does.
   */
  oldestEnqueuedAt: Date | null;
}

export async function stats(ctx: StatsContext, queue: string): Promise<QueueStats> {
  const now = ctx.now();
  const result = await ctx.pool.query<{
    ready: number;
    leased: number;
    oldest: Date | null;
  }>(
    `SELECT
        count(*) FILTER (WHERE available_at <= $2)::int AS ready,
        count(*) FILTER (WHERE available_at > $2 AND leased_by IS NOT NULL)::int AS leased,
        min(enqueued_at) AS oldest
      FROM ${ctx.schema}.steadyq_jobs
      WHERE queue = $1`,
    [queue, now],
  );

  const row = result.rows[0];
  return {
    ready: row?.ready ?? 0,
    leased: row?.leased ?? 0,
    oldestEnqueuedAt: row?.oldest ?? null,
  };
}

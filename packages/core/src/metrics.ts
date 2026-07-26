import type { Queryable } from 'steadyq';

/**
 * Read functions only. This module deliberately imports no telemetry library: the
 * domain should not know how it is being observed, and the processes decide whether
 * these numbers become Prometheus gauges, log lines or nothing at all.
 */

export interface SubscriptionHealth {
  subscriptionId: string;
  delivered: number;
  failed: number;
  dead: number;
  /** Delivered over total. One when there is nothing to judge yet. */
  successRate: number;
}

export async function subscriptionHealth(
  db: Queryable,
  input: { since: Date },
): Promise<SubscriptionHealth[]> {
  const found = await db.query<{
    subscription_id: string;
    delivered: number;
    failed: number;
    dead: number;
  }>(
    `SELECT subscription_id,
            count(*) FILTER (WHERE state = 'delivered')::int AS delivered,
            count(*) FILTER (WHERE state = 'failed')::int    AS failed,
            count(*) FILTER (WHERE state = 'dead')::int      AS dead
       FROM hookrelay_deliveries
      WHERE updated_at >= $1
      GROUP BY subscription_id
      ORDER BY subscription_id`,
    [input.since],
  );

  return found.rows.map((row) => {
    const total = row.delivered + row.failed + row.dead;
    return {
      subscriptionId: row.subscription_id,
      delivered: row.delivered,
      failed: row.failed,
      dead: row.dead,
      successRate: total === 0 ? 1 : row.delivered / total,
    };
  });
}

export interface LatencySummary {
  p50Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
  samples: number;
}

/**
 * Percentiles computed by Postgres over the attempts table rather than accumulated in
 * the process, so a worker restart does not reset them and every worker reports the
 * same number.
 */
export async function deliveryLatency(
  db: Queryable,
  input: { since: Date },
): Promise<LatencySummary> {
  const found = await db.query<{
    p50: number | null;
    p95: number | null;
    p99: number | null;
    samples: number;
  }>(
    `SELECT percentile_disc(0.50) WITHIN GROUP (ORDER BY duration_ms) AS p50,
            percentile_disc(0.95) WITHIN GROUP (ORDER BY duration_ms) AS p95,
            percentile_disc(0.99) WITHIN GROUP (ORDER BY duration_ms) AS p99,
            count(*)::int AS samples
       FROM hookrelay_delivery_attempts
      WHERE attempted_at >= $1`,
    [input.since],
  );

  const row = found.rows[0];
  return {
    p50Ms: row?.p50 ?? null,
    p95Ms: row?.p95 ?? null,
    p99Ms: row?.p99 ?? null,
    samples: row?.samples ?? 0,
  };
}

export interface TableHealth {
  deadTuples: number;
  liveTuples: number;
  totalBytes: number;
}

/**
 * The hypothesis of this project, made observable in production rather than only
 * measurable in a benchmark. If the hot table grows without bound or dead tuples climb
 * monotonically, that is the claim failing, and it should be visible on a dashboard
 * before it is visible as an outage.
 */
export async function tableHealth(
  db: Queryable,
  input: { table: string; schema?: string },
): Promise<TableHealth | null> {
  const found = await db.query<{ dead: number; live: number; bytes: string }>(
    `SELECT coalesce(s.n_dead_tup, 0)::int AS dead,
            coalesce(s.n_live_tup, 0)::int AS live,
            pg_total_relation_size(c.oid)::text AS bytes
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       LEFT JOIN pg_stat_user_tables s ON s.relid = c.oid
      WHERE c.relname = $1 AND n.nspname = coalesce($2, current_schema())`,
    [input.table, input.schema ?? null],
  );

  const row = found.rows[0];
  return row === undefined
    ? null
    : { deadTuples: row.dead, liveTuples: row.live, totalBytes: Number(row.bytes) };
}

export interface DeliveryBacklog {
  pending: number;
  dead: number;
  /**
   * How long the oldest delivery still waiting has been waiting, in milliseconds.
   * This is the number that catches a stall long before depth does: depth can look
   * healthy while the same job sits at the front for an hour.
   */
  oldestPendingAgeMs: number | null;
}

export async function deliveryBacklog(
  db: Queryable,
  input: { now: Date },
): Promise<DeliveryBacklog> {
  const found = await db.query<{ pending: number; dead: number; oldest: Date | null }>(
    `SELECT count(*) FILTER (WHERE state = 'pending')::int AS pending,
            count(*) FILTER (WHERE state = 'dead')::int    AS dead,
            min(created_at) FILTER (WHERE state = 'pending') AS oldest
       FROM hookrelay_deliveries`,
  );

  const row = found.rows[0];
  const oldest = row?.oldest ?? null;
  return {
    pending: row?.pending ?? 0,
    dead: row?.dead ?? 0,
    oldestPendingAgeMs: oldest === null ? null : input.now.getTime() - oldest.getTime(),
  };
}

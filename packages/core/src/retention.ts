import type { Queryable } from 'steadyq';

const DAY_MS = 24 * 60 * 60 * 1000;
const PARTITION_SUFFIX = /^hookrelay_delivery_attempts_(\d{4})_(\d{2})_(\d{2})$/;

/**
 * Drops attempt partitions that end before the cutoff, and returns what it dropped.
 *
 * Only whole partitions whose upper bound is at or before the cutoff, so a partition still
 * holding rows newer than the cutoff is left alone. That is the point of doing retention this
 * way: no row is ever examined, so there is nothing to leave behind as a dead tuple.
 *
 * Names are matched against a pattern rather than trusted, so a partition somebody attached by
 * hand under a different name survives. Retention that deletes things it does not recognise is
 * worse than retention that misses them.
 */
export async function dropAttemptPartitionsBefore(db: Queryable, cutoff: Date): Promise<string[]> {
  const children = await db.query<{ table_name: string }>(
    `SELECT c.relname AS table_name
       FROM pg_class c
       JOIN pg_inherits i ON i.inhrelid = c.oid
       JOIN pg_class p ON p.oid = i.inhparent
      WHERE p.relname = 'hookrelay_delivery_attempts'
      ORDER BY c.relname`,
  );

  const dropped: string[] = [];
  for (const { table_name: name } of children.rows) {
    const match = PARTITION_SUFFIX.exec(name);
    if (match === null) {
      continue;
    }
    const [, year, month, day] = match;
    const from = new Date(`${year!}-${month!}-${day!}T00:00:00.000Z`);
    // The partition covers a whole day, so it only goes once the day after it starts is also
    // behind the cutoff. Comparing the start instead would drop the day the cutoff falls in.
    if (from.getTime() + DAY_MS <= cutoff.getTime()) {
      await db.query(`DROP TABLE IF EXISTS ${name}`);
      dropped.push(name);
    }
  }

  return dropped;
}

/**
 * How many records one call will remove at most.
 *
 * Retention here is a DELETE and cannot be anything else, so it is bounded. An unbounded delete
 * across a table with no ceiling on its size would hold locks and a snapshot for as long as it
 * took, and holding a snapshot open is the one thing this whole design is arranged to avoid.
 */
export const IDEMPOTENCY_PURGE_BATCH = 1000;

/**
 * Removes idempotency records created before the cutoff, up to a batch at a time.
 *
 * Returns how many went, so a caller can keep calling until it gets back less than the batch
 * size. That is deliberately the caller's loop rather than this function's: each call is one
 * short transaction, and a loop inside here would turn it into one long one.
 *
 * Unlike every other retention path in this codebase, this leaves dead tuples behind. It has to.
 * Partitioning the table by `created_at` would force `created_at` into the primary key, and a
 * primary key of (tenant_id, key, created_at) permits the same key twice in different
 * partitions, which is exactly the guarantee the table exists to provide. Postgres rejects the
 * alternative outright:
 *
 *     ERROR: unique constraint on partitioned table must include all partitioning columns
 *
 * So the cost is accepted and stated. The table is small if this runs regularly, and autovacuum
 * reclaims what the delete leaves as long as nothing is holding the horizon.
 *
 * `in_flight` records are purged too. One older than the cutoff belongs to a request that died,
 * and the ingest path already takes those over on its own timescale.
 */
export async function purgeIdempotencyBefore(
  db: Queryable,
  cutoff: Date,
  limit: number = IDEMPOTENCY_PURGE_BATCH,
): Promise<number> {
  const result = await db.query(
    `DELETE FROM hookrelay_idempotency
      WHERE (tenant_id, key) IN (
        SELECT tenant_id, key
          FROM hookrelay_idempotency
         WHERE created_at < $1
         ORDER BY created_at
         LIMIT $2
      )`,
    [cutoff, limit],
  );
  return result.rowCount ?? 0;
}

import type { Pool } from 'pg';
import type { EnqueueOptions, EnqueueResult, ExecutorOption, Queryable } from './types.js';

export interface EnqueueContext {
  pool: Pool;
  schema: string;
  now: () => Date;
}

export const DEFAULT_MAX_ATTEMPTS = 14;

/**
 * How many times to re-run the insert when the deduplication winner vanishes
 * between the insert and the read. Two consecutive races are already
 * far-fetched, so a low bound beats unbounded recursion.
 */
const DEDUPE_RETRIES = 3;

export async function enqueue(
  ctx: EnqueueContext,
  queue: string,
  payload: unknown,
  opts: EnqueueOptions & ExecutorOption = {},
): Promise<EnqueueResult> {
  const db: Queryable = opts.executor ?? ctx.pool;
  const dedupeKey = opts.dedupeKey ?? null;

  for (let attempt = 0; attempt < DEDUPE_RETRIES; attempt += 1) {
    const now = ctx.now();

    // DO NOTHING rather than DO UPDATE on purpose. A no-op update would still
    // write a new tuple version on every duplicate, and keeping dead tuples out
    // of the hot table is the point of this design. The cost is a second read
    // on the duplicate path, which is the rare one.
    const inserted = await db.query<{ id: string }>(
      `INSERT INTO ${ctx.schema}.steadyq_jobs
         (queue, payload, max_attempts, available_at, partition_key, dedupe_key, enqueued_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (queue, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
       RETURNING id`,
      [
        queue,
        JSON.stringify(payload),
        opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
        opts.availableAt ?? now,
        opts.partitionKey ?? null,
        dedupeKey,
        now,
      ],
    );

    const row = inserted.rows[0];
    if (row !== undefined) {
      return { id: row.id, deduped: false };
    }

    const existing = await db.query<{ id: string }>(
      `SELECT id FROM ${ctx.schema}.steadyq_jobs WHERE queue = $1 AND dedupe_key = $2`,
      [queue, dedupeKey],
    );
    const found = existing.rows[0];
    if (found !== undefined) {
      return { id: found.id, deduped: true };
    }
    // The winner finished and was archived between the two statements, so the
    // work is no longer queued and inserting again is the correct answer.
  }

  throw new Error(
    `steadyq: could not enqueue on ${queue} after ${String(DEDUPE_RETRIES)} attempts, the job with dedupeKey ${String(dedupeKey)} kept disappearing`,
  );
}

export interface BatchItem extends EnqueueOptions {
  payload: unknown;
}

export interface BatchResult {
  /** Ids of the jobs this call created, in ascending id order. */
  ids: string[];
  /** How many items were dropped because their dedupeKey was already queued. */
  deduped: number;
}

/**
 * One statement for the whole batch.
 *
 * The result deliberately does not pair ids with input positions. SQL gives no
 * guarantee about the order of RETURNING rows, so pairing by position would rest
 * on undocumented behaviour. Callers that need to know the fate of one specific
 * item should enqueue it on its own.
 */
export async function enqueueBatch(
  ctx: EnqueueContext,
  queue: string,
  items: readonly BatchItem[],
  opts: ExecutorOption = {},
): Promise<BatchResult> {
  if (items.length === 0) {
    return { ids: [], deduped: 0 };
  }

  const db: Queryable = opts.executor ?? ctx.pool;

  const now = ctx.now();
  const values: unknown[] = [queue];
  const tuples = items.map((item) => {
    const base = values.length;
    values.push(
      JSON.stringify(item.payload),
      item.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
      item.availableAt ?? now,
      item.partitionKey ?? null,
      item.dedupeKey ?? null,
      now,
    );
    return (
      `($${String(base + 1)}::jsonb, $${String(base + 2)}::int, $${String(base + 3)}::timestamptz, ` +
      `$${String(base + 4)}::text, $${String(base + 5)}::text, $${String(base + 6)}::timestamptz)`
    );
  });

  const inserted = await db.query<{ id: string }>(
    `INSERT INTO ${ctx.schema}.steadyq_jobs
       (queue, payload, max_attempts, available_at, partition_key, dedupe_key, enqueued_at)
     SELECT $1, payload, max_attempts, available_at, partition_key, dedupe_key, enqueued_at
       FROM (VALUES ${tuples.join(', ')})
         AS t (payload, max_attempts, available_at, partition_key, dedupe_key, enqueued_at)
     ON CONFLICT (queue, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
     RETURNING id`,
    values,
  );

  const ids = inserted.rows.map((row) => row.id).sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1));
  return { ids, deduped: items.length - ids.length };
}

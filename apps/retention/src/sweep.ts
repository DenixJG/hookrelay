import {
  dropAttemptPartitionsBefore,
  IDEMPOTENCY_PURGE_BATCH,
  purgeIdempotencyBefore,
} from '@hookrelay/core';
import { dropHistoryBefore } from 'steadyq';
import type { Pool } from 'pg';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/**
 * How many purge batches one sweep will take before leaving the rest for the next one.
 *
 * A backlog of a million records should not turn a sweep into a job that runs for an hour. It
 * gets what it can and comes round again, which keeps every transaction short and means a
 * long-neglected database catches up over several sweeps instead of in one long one.
 */
const MAX_PURGE_BATCHES = 100;

export interface SweepOptions {
  schema: string;
  historyRetentionDays: number;
  attemptRetentionDays: number;
  idempotencyRetentionHours: number;
}

export interface SweepResult {
  historyPartitions: string[];
  attemptPartitions: string[];
  idempotencyRecords: number;
  idempotencyTruncated: boolean;
}

/**
 * One pass of retention: two partition drops and a bounded delete.
 *
 * Nothing here is transactional across the three. They are independent, and wrapping them
 * together would hold a snapshot open for the length of all of it, which is the failure this
 * codebase is arranged around.
 */
export async function sweep(pool: Pool, now: Date, opts: SweepOptions): Promise<SweepResult> {
  const historyPartitions = await dropHistoryBefore(
    pool,
    opts.schema,
    new Date(now.getTime() - opts.historyRetentionDays * DAY_MS),
  );

  const attemptPartitions = await dropAttemptPartitionsBefore(
    pool,
    new Date(now.getTime() - opts.attemptRetentionDays * DAY_MS),
  );

  const cutoff = new Date(now.getTime() - opts.idempotencyRetentionHours * HOUR_MS);
  let idempotencyRecords = 0;
  let batches = 0;
  for (;;) {
    const removed = await purgeIdempotencyBefore(pool, cutoff);
    idempotencyRecords += removed;
    batches += 1;
    if (removed < IDEMPOTENCY_PURGE_BATCH) {
      return {
        historyPartitions,
        attemptPartitions,
        idempotencyRecords,
        idempotencyTruncated: false,
      };
    }
    if (batches >= MAX_PURGE_BATCHES) {
      return {
        historyPartitions,
        attemptPartitions,
        idempotencyRecords,
        // Said out loud rather than left to be inferred from a suspiciously round number.
        idempotencyTruncated: true,
      };
    }
  }
}

/**
 * Advisory lock so two instances do not sweep at once.
 *
 * None of the work is unsafe to repeat: the drops are `IF EXISTS` and the delete is bounded by a
 * cutoff. Running it twice is just waste, and a lock is cheaper than the waste. Session scoped
 * rather than transaction scoped, because a sweep is deliberately not one transaction.
 *
 * The key is an arbitrary constant. It only has to be the same in every instance and unlikely to
 * collide with anything else using advisory locks on the same database.
 */
export const SWEEP_LOCK_KEY = 0x686f_6f6b;

export async function withSweepLock<T>(pool: Pool, fn: () => Promise<T>): Promise<T | 'busy'> {
  const client = await pool.connect();
  try {
    const { rows } = await client.query<{ locked: boolean }>(
      'SELECT pg_try_advisory_lock($1) AS locked',
      [SWEEP_LOCK_KEY],
    );
    if (rows[0]?.locked !== true) {
      return 'busy';
    }
    try {
      return await fn();
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [SWEEP_LOCK_KEY]);
    }
  } finally {
    client.release();
  }
}

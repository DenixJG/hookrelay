import type { Job } from './types.js';

export interface JobRow {
  id: string;
  queue: string;
  payload: unknown;
  attempt: number;
  max_attempts: number;
  available_at: Date;
  partition_key: string | null;
  dedupe_key: string | null;
  leased_by: string | null;
  leased_at: Date | null;
  enqueued_at: Date;
}

export const JOB_COLUMNS =
  'id, queue, payload, attempt, max_attempts, available_at, partition_key, dedupe_key, leased_by, leased_at, enqueued_at';

/** The only place that knows how column names map to the public shape. */
export function toJob(row: JobRow): Job {
  return {
    id: row.id,
    queue: row.queue,
    payload: row.payload,
    attempt: row.attempt,
    maxAttempts: row.max_attempts,
    availableAt: row.available_at,
    partitionKey: row.partition_key,
    dedupeKey: row.dedupe_key,
    leasedBy: row.leased_by,
    leasedAt: row.leased_at,
    enqueuedAt: row.enqueued_at,
  };
}

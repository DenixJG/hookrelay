import type { Pool } from 'pg';

export interface Job {
  /** Postgres bigint. Kept as a string so it never loses precision. */
  id: string;
  queue: string;
  payload: unknown;
  attempt: number;
  maxAttempts: number;
  /**
   * When the job becomes claimable again. While a worker holds the job this is
   * the lease deadline, and it doubles as the fencing token that ack, nack and
   * extendLease check before touching the row.
   */
  availableAt: Date;
  partitionKey: string | null;
  dedupeKey: string | null;
  leasedBy: string | null;
  leasedAt: Date | null;
  enqueuedAt: Date;
}

export interface QueueOptions {
  pool: Pool;
  /** Defaults to 'public'. */
  schema?: string;
  /** Injected clock. Defaults to () => new Date(). */
  now?: () => Date;
  /** Defaults to 'archive'. 'delete' skips the history write. */
  onComplete?: 'archive' | 'delete';
}

export interface EnqueueOptions {
  availableAt?: Date;
  dedupeKey?: string;
  partitionKey?: string;
  maxAttempts?: number;
}

export interface EnqueueResult {
  id: string;
  /** True when a job with the same dedupeKey was already queued. */
  deduped: boolean;
}

/**
 * The minimum steadyq needs in order to write: something that can run a query.
 * A pg Pool satisfies it, and so does a PoolClient, which is what lets a caller
 * enqueue inside a transaction it already owns.
 */
export type Queryable = Pick<Pool, 'query'>;

export interface ExecutorOption {
  /**
   * Runs the statements here instead of on the pool. Pass a PoolClient inside a
   * transaction to make the enqueue part of it.
   */
  executor?: Queryable;
}

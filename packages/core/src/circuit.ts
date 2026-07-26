import type { Queryable } from 'steadyq';

export interface CircuitConfig {
  /** Consecutive failures before the circuit opens for the first time. */
  threshold: number;
  baseWaitMs: number;
  maxWaitMs: number;
}

/**
 * Ten is high on purpose. One isolated 500 must not cut anybody's circuit, and a
 * receiver that fails ten deliveries in a row is not having a bad moment.
 */
export const DEFAULT_CIRCUIT: CircuitConfig = {
  threshold: 10,
  baseWaitMs: 5 * 60 * 1000,
  maxWaitMs: 60 * 60 * 1000,
};

export type CircuitAction = { kind: 'closed' } | { kind: 'open'; until: Date; level: number };

/** Clears the counter and the escalation, so the next outage starts from scratch. */
export async function recordCircuitSuccess(
  db: Queryable,
  input: { subscriptionId: string; now: Date },
): Promise<void> {
  await db.query(
    `UPDATE hookrelay_subscriptions
        SET consecutive_failures = 0, quarantine_level = 0, quarantined_until = NULL
      WHERE id = $1`,
    [input.subscriptionId],
  );
}

/**
 * Counts a failure and decides whether the circuit opens.
 *
 * Once the circuit has opened at least once, a single failure re-opens it with a
 * longer wait. Requiring the full threshold again after a failed probe would mean
 * hammering the receiver ten more times to learn what one attempt already showed.
 *
 * The escalation level is stored rather than derived, because otherwise every probe
 * would restart the wait at five minutes and a receiver down for a day would be
 * poked hundreds of times.
 */
export async function recordCircuitFailure(
  db: Queryable,
  input: { subscriptionId: string; now: Date; config?: CircuitConfig },
): Promise<CircuitAction> {
  const config = input.config ?? DEFAULT_CIRCUIT;

  const current = await db.query<{ consecutive_failures: number; quarantine_level: number }>(
    `UPDATE hookrelay_subscriptions
        SET consecutive_failures = consecutive_failures + 1
      WHERE id = $1
      RETURNING consecutive_failures, quarantine_level`,
    [input.subscriptionId],
  );
  const row = current.rows[0];
  if (row === undefined) {
    return { kind: 'closed' };
  }

  const halfOpen = row.quarantine_level > 0;
  if (!halfOpen && row.consecutive_failures < config.threshold) {
    return { kind: 'closed' };
  }

  const wait = Math.min(config.maxWaitMs, config.baseWaitMs * 2 ** row.quarantine_level);
  const until = new Date(input.now.getTime() + wait);
  const level = row.quarantine_level + 1;

  await db.query(
    `UPDATE hookrelay_subscriptions
        SET consecutive_failures = 0, quarantine_level = $2, quarantined_until = $3
      WHERE id = $1`,
    [input.subscriptionId, level, until],
  );

  return { kind: 'open', until, level };
}

/**
 * Pushes every queued job of one subscription past the quarantine, in one statement.
 *
 * The partition key already is the subscription id, so this is a single indexed
 * update rather than a walk over the queue. greatest() is what keeps it from pulling
 * a job that was scheduled even further out back towards us.
 *
 * Returns how many jobs were deferred.
 */
export async function deferSubscriptionJobs(
  db: Queryable,
  input: { schema?: string; queue: string; subscriptionId: string; until: Date },
): Promise<number> {
  const table = input.schema === undefined ? 'steadyq_jobs' : `${input.schema}.steadyq_jobs`;
  const updated = await db.query(
    `UPDATE ${table}
        SET available_at = greatest(available_at, $3)
      WHERE queue = $1 AND partition_key = $2`,
    [input.queue, input.subscriptionId, input.until],
  );
  return updated.rowCount ?? 0;
}

export interface CircuitState {
  consecutiveFailures: number;
  quarantineLevel: number;
  quarantinedUntil: Date | null;
}

export async function circuitState(
  db: Queryable,
  subscriptionId: string,
): Promise<CircuitState | null> {
  const found = await db.query<{
    consecutive_failures: number;
    quarantine_level: number;
    quarantined_until: Date | null;
  }>(
    `SELECT consecutive_failures, quarantine_level, quarantined_until
       FROM hookrelay_subscriptions WHERE id = $1`,
    [subscriptionId],
  );
  const row = found.rows[0];
  return row === undefined
    ? null
    : {
        consecutiveFailures: row.consecutive_failures,
        quarantineLevel: row.quarantine_level,
        quarantinedUntil: row.quarantined_until,
      };
}

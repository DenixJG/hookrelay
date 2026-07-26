import {
  backoffMs,
  buildEnvelope,
  DEFAULT_BACKOFF,
  deferSubscriptionJobs,
  DELIVERY_QUEUE,
  ensureAttemptPartition,
  markDead,
  markDelivered,
  markFailed,
  recordAttempt,
  recordCircuitFailure,
  recordCircuitSuccess,
  scheduleNext,
  sign,
  withTransaction,
  type Deliverer,
  type DeliveryJobPayload,
} from '@hookrelay/core';
import { withRemoteParent, type TracingHandle } from '@hookrelay/telemetry';
import type { Pool } from 'pg';
import type { Job, Queue } from 'steadyq';

export interface DeliveryLogEvent {
  deliveryId: string;
  eventId: string | null;
  subscriptionId: string | null;
  attempt: number;
  action: 'delivered' | 'retried' | 'failed';
  status: number | null;
  reason: string | null;
  durationMs: number;
}

export interface WorkerDeps {
  pool: Pool;
  queue: Queue;
  deliver: Deliverer;
  now: () => Date;
  random?: () => number;
  /**
   * Called once per job with what happened. Without this a worker that keeps
   * retrying is impossible to debug from the outside.
   */
  log?: (event: DeliveryLogEvent) => void;
  /** When present, each delivery runs in a span hanging off the ingest trace. */
  tracing?: TracingHandle;
}

export interface TickSummary {
  claimed: number;
  delivered: number;
  retried: number;
  failed: number;
}

interface TargetRow {
  event_id: string;
  subscription_id: string;
  event_type: string;
  event_data: unknown;
  event_created_at: Date;
  url: string;
  secret: string;
}

/** How many deliveries run at once inside one tick. */
const CONCURRENCY = 4;

async function loadTarget(pool: Pool, payload: DeliveryJobPayload): Promise<TargetRow | null> {
  const found = await pool.query<TargetRow>(
    `SELECT e.id AS event_id, e.type AS event_type, e.data AS event_data,
            e.created_at AS event_created_at, s.id AS subscription_id, s.url, s.secret
       FROM hookrelay_deliveries d
       JOIN hookrelay_events e ON e.id = d.event_id
       JOIN hookrelay_subscriptions s ON s.id = d.subscription_id
      WHERE d.id = $1 AND s.status = 'active'`,
    [payload.deliveryId],
  );
  return found.rows[0] ?? null;
}

/**
 * One pass over the queue. Claim in a short transaction, deliver outside any
 * transaction, then finish in another short one. Nothing here holds a transaction
 * open across the network.
 */
export async function runOnce(
  deps: WorkerDeps,
  opts: { limit: number; leaseMs: number; workerId: string },
): Promise<TickSummary> {
  const jobs = await deps.queue.claim(DELIVERY_QUEUE, opts);
  const summary: TickSummary = { claimed: jobs.length, delivered: 0, retried: 0, failed: 0 };
  if (jobs.length === 0) {
    return summary;
  }

  // Once per tick, outside any transaction. See recordAttempt for why this cannot
  // be done by reacting to a missing partition.
  await ensureAttemptPartition(deps.pool, deps.now());

  const random = deps.random ?? Math.random;
  const log = deps.log ?? ((): void => undefined);
  const pending = [...jobs];

  async function handle(job: Job): Promise<void> {
    const payload = job.payload as DeliveryJobPayload;
    const target = await loadTarget(deps.pool, payload);

    if (target === null) {
      // The subscription is gone or no longer active, and retrying cannot fix it.
      await deps.queue.fail(job, { reason: 'subscription is gone or inactive' });
      summary.failed += 1;
      log({
        deliveryId: payload.deliveryId,
        eventId: null,
        subscriptionId: null,
        attempt: job.attempt,
        action: 'failed',
        status: null,
        reason: 'subscription is gone or inactive',
        durationMs: 0,
      });
      return;
    }

    // Serialised once. This exact string is what gets signed and what gets sent,
    // because the receiver verifies over the bytes it received.
    const body = buildEnvelope({
      type: target.event_type,
      occurredAt: target.event_created_at,
      data: target.event_data,
    });
    const headers = sign({
      id: target.event_id,
      timestamp: deps.now(),
      payload: body,
      secrets: [target.secret],
    });

    const outcome =
      deps.tracing === undefined
        ? await deps.deliver({ url: target.url, headers, body })
        : await withRemoteParent(
            deps.tracing.tracer,
            payload.traceparent,
            'hookrelay.deliver',
            async (span) => {
              span.setAttribute('hookrelay.delivery_id', payload.deliveryId);
              span.setAttribute('hookrelay.subscription_id', target.subscription_id);
              return deps.deliver({ url: target.url, headers, body });
            },
          );
    const reason = outcome.reason ?? `status ${String(outcome.status)}`;
    const attemptedAt = deps.now();

    // Retry-After only wins when it asks for more patience than our own backoff.
    // A receiver asking for less does not know how much load we are carrying
    // towards every other destination.
    const backoff = backoffMs(job.attempt, { ...DEFAULT_BACKOFF, random });
    const wait = Math.max(backoff, outcome.retryAfterMs ?? 0);
    const nextAttemptAt = new Date(attemptedAt.getTime() + wait);
    const exhausted = job.attempt >= job.maxAttempts;

    // The delivery record is written before the queue operation, on purpose. Dying
    // between the two leaves a duplicate delivery, which is already the documented
    // at-least-once contract. The other order would leave a delivery stuck in
    // pending with no job behind it, which nothing would ever resolve.
    const transitionInput = {
      id: payload.deliveryId,
      attempts: job.attempt,
      status: outcome.status,
      error: outcome.reason,
      now: attemptedAt,
    };
    await withTransaction(deps.pool, async (client) => {
      await recordAttempt(client, {
        deliveryId: payload.deliveryId,
        attempt: job.attempt,
        status: outcome.status,
        error: outcome.reason,
        responseSnippet: outcome.responseSnippet,
        durationMs: outcome.durationMs,
        attemptedAt,
      });

      if (outcome.classification === 'success') {
        await markDelivered(client, transitionInput);
        await recordCircuitSuccess(client, {
          subscriptionId: target.subscription_id,
          now: attemptedAt,
        });
      } else {
        // Both a permanent rejection and a retryable failure count against the
        // circuit. An endpoint answering 404 to everything is as dead as one timing
        // out, and hammering it for hours is the thing this prevents.
        const circuit = await recordCircuitFailure(client, {
          subscriptionId: target.subscription_id,
          now: attemptedAt,
        });
        if (circuit.kind === 'open') {
          // One statement over an indexed column, because the partition key already
          // is the subscription id.
          await deferSubscriptionJobs(client, {
            queue: DELIVERY_QUEUE,
            subscriptionId: target.subscription_id,
            until: circuit.until,
          });
        }
      }

      if (outcome.classification === 'permanent') {
        await markFailed(client, transitionInput);
      } else if (outcome.classification === 'retryable' && exhausted) {
        await markDead(client, transitionInput);
      } else if (outcome.classification === 'retryable') {
        await scheduleNext(client, { ...transitionInput, nextAttemptAt });
      }
    });

    const record = (action: DeliveryLogEvent['action']): void => {
      log({
        deliveryId: payload.deliveryId,
        eventId: target.event_id,
        subscriptionId: target.subscription_id,
        attempt: job.attempt,
        action,
        status: outcome.status,
        reason: outcome.reason,
        durationMs: outcome.durationMs,
      });
    };

    if (outcome.classification === 'success') {
      await deps.queue.ack(job);
      summary.delivered += 1;
      record('delivered');
      return;
    }
    if (outcome.classification === 'permanent') {
      await deps.queue.fail(job, { reason });
      summary.failed += 1;
      record('failed');
      return;
    }

    const result = await deps.queue.nack(job, { retryAt: nextAttemptAt, error: reason });
    if (result === 'failed') {
      summary.failed += 1;
      record('failed');
    } else if (result === 'retried') {
      summary.retried += 1;
      record('retried');
    }
  }

  async function worker(): Promise<void> {
    for (;;) {
      const job = pending.shift();
      if (job === undefined) {
        return;
      }
      await handle(job);
    }
  }

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, jobs.length) }, () => worker()));
  return summary;
}

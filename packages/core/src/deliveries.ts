import { randomUUID } from 'node:crypto';
import type { Queryable } from 'steadyq';

export type DeliveryState = 'pending' | 'delivered' | 'failed' | 'dead';

export interface Delivery {
  id: string;
  tenantId: string;
  eventId: string;
  subscriptionId: string;
  state: DeliveryState;
  attempts: number;
  lastStatus: number | null;
  lastError: string | null;
  nextAttemptAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface DeliveryRow {
  id: string;
  tenant_id: string;
  event_id: string;
  subscription_id: string;
  state: DeliveryState;
  attempts: number;
  last_status: number | null;
  last_error: string | null;
  next_attempt_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export const DELIVERY_COLUMNS =
  'id, tenant_id, event_id, subscription_id, state, attempts, last_status, last_error, next_attempt_at, created_at, updated_at';

export function toDelivery(row: DeliveryRow): Delivery {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    eventId: row.event_id,
    subscriptionId: row.subscription_id,
    state: row.state,
    attempts: row.attempts,
    lastStatus: row.last_status,
    lastError: row.last_error,
    nextAttemptAt: row.next_attempt_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * One row per subscription, in the caller transaction. The ids are generated here
 * rather than by the database so they can be used as the queue dedupe key without
 * a round trip to read them back.
 */
export async function createDeliveries(
  db: Queryable,
  input: {
    tenantId: string;
    eventId: string;
    subscriptionIds: readonly string[];
    now: Date;
  },
): Promise<Delivery[]> {
  if (input.subscriptionIds.length === 0) {
    return [];
  }
  const ids = input.subscriptionIds.map(() => randomUUID());

  const inserted = await db.query<DeliveryRow>(
    `INSERT INTO hookrelay_deliveries
       (id, tenant_id, event_id, subscription_id, state, attempts, created_at, updated_at)
     SELECT pair.id, $2, $3, pair.subscription_id, 'pending', 0, $4, $4
       FROM unnest($1::uuid[], $5::uuid[]) AS pair(id, subscription_id)
     RETURNING ${DELIVERY_COLUMNS}`,
    [ids, input.tenantId, input.eventId, input.now, [...input.subscriptionIds]],
  );
  return inserted.rows.map(toDelivery);
}

const SNIPPET_LIMIT = 512;

function startOfUtcDay(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

export function attemptPartitionNameFor(date: Date): string {
  const day = startOfUtcDay(date).toISOString().slice(0, 10).replace(/-/g, '_');
  return `hookrelay_delivery_attempts_${day}`;
}

/**
 * Created on demand, like the queue history, so nothing has to be scheduled
 * alongside this service.
 */
export async function ensureAttemptPartition(db: Queryable, date: Date): Promise<void> {
  const from = startOfUtcDay(date);
  const to = new Date(from.getTime() + 24 * 60 * 60 * 1000);
  await db.query(
    `CREATE TABLE IF NOT EXISTS ${attemptPartitionNameFor(from)}
       PARTITION OF hookrelay_delivery_attempts
       FOR VALUES FROM ('${from.toISOString()}') TO ('${to.toISOString()}')`,
  );
}

export interface AttemptInput {
  deliveryId: string;
  attempt: number;
  status: number | null;
  error: string | null;
  responseSnippet: string | null;
  durationMs: number;
  attemptedAt: Date;
}

/**
 * Append only, and written before deciding what to do with the job. If the process
 * dies right after, there is still a record that the try happened, which is exactly
 * what is needed to investigate later.
 *
 * The caller has to have created the partition already. Creating it on demand by
 * catching the error, the way the queue history does, cannot work here: this runs
 * inside the caller transaction, and a failed statement aborts the whole thing, so
 * every statement after it is ignored. Ensuring the partition once per tick is both
 * cheaper and simpler than a savepoint.
 */
export async function recordAttempt(db: Queryable, input: AttemptInput): Promise<void> {
  await db.query(
    `INSERT INTO hookrelay_delivery_attempts
       (delivery_id, attempt, status, error, response_snippet, duration_ms, attempted_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      input.deliveryId,
      input.attempt,
      input.status,
      input.error,
      input.responseSnippet === null ? null : input.responseSnippet.slice(0, SNIPPET_LIMIT),
      input.durationMs,
      input.attemptedAt,
    ],
  );
}

export interface TransitionInput {
  id: string;
  attempts: number;
  status: number | null;
  error: string | null;
  now: Date;
}

async function transition(
  db: Queryable,
  state: DeliveryState,
  input: TransitionInput & { nextAttemptAt?: Date | null },
): Promise<void> {
  await db.query(
    `UPDATE hookrelay_deliveries SET
         state = $2, attempts = $3, last_status = $4, last_error = $5,
         next_attempt_at = $6, updated_at = $7
      WHERE id = $1`,
    [
      input.id,
      state,
      input.attempts,
      input.status,
      input.error,
      input.nextAttemptAt ?? null,
      input.now,
    ],
  );
}

export function markDelivered(db: Queryable, input: TransitionInput): Promise<void> {
  return transition(db, 'delivered', input);
}

/** The receiver rejected the message. Retrying changes nothing until someone acts. */
export function markFailed(db: Queryable, input: TransitionInput): Promise<void> {
  return transition(db, 'failed', input);
}

/** Attempts ran out. This is the only state the dead letter queue reads. */
export function markDead(db: Queryable, input: TransitionInput): Promise<void> {
  return transition(db, 'dead', input);
}

export function scheduleNext(
  db: Queryable,
  input: TransitionInput & { nextAttemptAt: Date },
): Promise<void> {
  return transition(db, 'pending', input);
}

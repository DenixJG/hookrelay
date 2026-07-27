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

const DAY_MS = 24 * 60 * 60 * 1000;

export function attemptPartitionNameFor(date: Date): string {
  const day = startOfUtcDay(date).toISOString().slice(0, 10).replace(/-/g, '_');
  return `hookrelay_delivery_attempts_${day}`;
}

/**
 * Created on demand, like the queue history, so nothing has to be scheduled
 * alongside this service.
 */
async function createAttemptPartition(db: Queryable, day: Date): Promise<void> {
  const from = startOfUtcDay(day);
  const to = new Date(from.getTime() + DAY_MS);
  await db.query(
    `CREATE TABLE IF NOT EXISTS ${attemptPartitionNameFor(from)}
       PARTITION OF hookrelay_delivery_attempts
       FOR VALUES FROM ('${from.toISOString()}') TO ('${to.toISOString()}')`,
  );
}

/**
 * Creates the partition for this day and the next one.
 *
 * The next one is not lookahead for its own sake. A caller does this once before a batch, and the
 * timestamp it eventually writes is read after each delivery comes back, so a batch that starts
 * before midnight writes rows dated after it. That insert used to hit a partition nobody had
 * created, which aborted the whole confirmation transaction: the delivery had already gone out, the
 * ack never landed, the lease expired, and the receiver got it a second time. Once a night.
 *
 * Covering tomorrow costs one extra statement per batch and removes the boundary entirely, however
 * long the batch runs.
 */
export async function ensureAttemptPartition(db: Queryable, date: Date): Promise<void> {
  await createAttemptPartition(db, date);
  await createAttemptPartition(db, new Date(startOfUtcDay(date).getTime() + DAY_MS));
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

export interface Attempt {
  attempt: number;
  status: number | null;
  error: string | null;
  responseSnippet: string | null;
  durationMs: number;
  attemptedAt: Date;
}

export interface DeliveryPage {
  deliveries: Delivery[];
  /** Opaque. Pass it back to get the next page, or null when there is no more. */
  nextCursor: string | null;
}

/**
 * The cursor carries the sort key of the last row seen. Paging by offset would
 * make every page slower than the last on a table that only grows, and it skips
 * or repeats rows when new ones arrive while someone is paging.
 */
function encodeCursor(delivery: Delivery): string {
  return Buffer.from(`${delivery.createdAt.toISOString()}|${delivery.id}`, 'utf8').toString(
    'base64url',
  );
}

function decodeCursor(cursor: string): { createdAt: Date; id: string } | null {
  const [at, id] = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
  if (at === undefined || id === undefined) {
    return null;
  }
  const createdAt = new Date(at);
  return Number.isNaN(createdAt.getTime()) ? null : { createdAt, id };
}

export class InvalidCursorError extends Error {
  constructor() {
    super('cursor is not one this api handed out');
    this.name = 'InvalidCursorError';
  }
}

export async function listDeliveries(
  db: Queryable,
  input: {
    tenantId: string;
    state?: DeliveryState;
    subscriptionId?: string;
    limit: number;
    cursor?: string;
  },
): Promise<DeliveryPage> {
  const after = input.cursor === undefined ? null : decodeCursor(input.cursor);
  if (input.cursor !== undefined && after === null) {
    throw new InvalidCursorError();
  }

  // One more than asked for, so the presence of a next page is known without a
  // second count query.
  const found = await db.query<DeliveryRow>(
    `SELECT ${DELIVERY_COLUMNS}
       FROM hookrelay_deliveries
      WHERE tenant_id = $1
        AND ($2::text IS NULL OR state = $2)
        AND ($3::uuid IS NULL OR subscription_id = $3)
        AND ($4::timestamptz IS NULL OR (created_at, id) < ($4, $5::uuid))
      ORDER BY created_at DESC, id DESC
      LIMIT $6`,
    [
      input.tenantId,
      input.state ?? null,
      input.subscriptionId ?? null,
      after?.createdAt ?? null,
      after?.id ?? null,
      input.limit + 1,
    ],
  );

  const page = found.rows.slice(0, input.limit).map(toDelivery);
  const hasMore = found.rows.length > input.limit;
  return {
    deliveries: page,
    nextCursor: hasMore && page.length > 0 ? encodeCursor(page[page.length - 1]!) : null,
  };
}

/**
 * Scoped by tenant, and a delivery belonging to someone else is reported as absent
 * rather than forbidden, so the answer does not confirm that the id exists.
 */
export async function getDelivery(
  db: Queryable,
  tenantId: string,
  id: string,
): Promise<{ delivery: Delivery; attempts: Attempt[] } | null> {
  const found = await db.query<DeliveryRow>(
    `SELECT ${DELIVERY_COLUMNS} FROM hookrelay_deliveries WHERE tenant_id = $1 AND id = $2`,
    [tenantId, id],
  );
  const row = found.rows[0];
  if (row === undefined) {
    return null;
  }

  const attempts = await db.query<{
    attempt: number;
    status: number | null;
    error: string | null;
    response_snippet: string | null;
    duration_ms: number;
    attempted_at: Date;
  }>(
    `SELECT attempt, status, error, response_snippet, duration_ms, attempted_at
       FROM hookrelay_delivery_attempts WHERE delivery_id = $1 ORDER BY attempt`,
    [id],
  );

  return {
    delivery: toDelivery(row),
    attempts: attempts.rows.map((a) => ({
      attempt: a.attempt,
      status: a.status,
      error: a.error,
      responseSnippet: a.response_snippet,
      durationMs: a.duration_ms,
      attemptedAt: a.attempted_at,
    })),
  };
}

export type RetryOutcome =
  { kind: 'queued'; delivery: Delivery } | { kind: 'not-found' } | { kind: 'already-pending' };

/**
 * Only a delivery that has stopped moving can be retried. One that is still
 * pending already has a retry scheduled, and queueing a second job would double
 * the load on a receiver that may still be unwell.
 *
 * Stripe answers differently: a manual resend there does not cancel the automatic
 * retry, so two deliveries end up in flight. That is confusing and it is not what
 * this does.
 *
 * The attempt counter goes back to zero and the previous attempts stay in the
 * record. The history is never erased.
 */
export async function retryDelivery(
  db: Queryable,
  enqueue: (delivery: Delivery) => Promise<void>,
  input: { tenantId: string; id: string; now: Date },
): Promise<RetryOutcome> {
  const found = await db.query<DeliveryRow>(
    `SELECT ${DELIVERY_COLUMNS} FROM hookrelay_deliveries
      WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
    [input.tenantId, input.id],
  );
  const row = found.rows[0];
  if (row === undefined) {
    return { kind: 'not-found' };
  }
  if (row.state === 'pending' || row.state === 'delivered') {
    return { kind: 'already-pending' };
  }

  const updated = await db.query<DeliveryRow>(
    `UPDATE hookrelay_deliveries
        SET state = 'pending', attempts = 0, next_attempt_at = $2, updated_at = $2
      WHERE id = $1
      RETURNING ${DELIVERY_COLUMNS}`,
    [input.id, input.now],
  );
  const delivery = toDelivery(updated.rows[0]!);
  await enqueue(delivery);
  return { kind: 'queued', delivery };
}

/**
 * For recovering from an outage. Capped per call and reporting how many it queued,
 * so recovering thousands of events is a paged operation rather than one query that
 * takes the database down with it.
 */
export async function retryDeliveries(
  db: Queryable,
  enqueue: (delivery: Delivery) => Promise<void>,
  input: {
    tenantId: string;
    subscriptionId?: string;
    since?: Date;
    limit: number;
    now: Date;
  },
): Promise<{ retried: number }> {
  const updated = await db.query<DeliveryRow>(
    `UPDATE hookrelay_deliveries
        SET state = 'pending', attempts = 0, next_attempt_at = $5, updated_at = $5
      WHERE id IN (
        SELECT id FROM hookrelay_deliveries
         WHERE tenant_id = $1
           AND state IN ('dead', 'failed')
           AND ($2::uuid IS NULL OR subscription_id = $2)
           AND ($3::timestamptz IS NULL OR created_at >= $3)
         ORDER BY created_at
         LIMIT $4
         FOR UPDATE
      )
      RETURNING ${DELIVERY_COLUMNS}`,
    [input.tenantId, input.subscriptionId ?? null, input.since ?? null, input.limit, input.now],
  );

  for (const row of updated.rows) {
    await enqueue(toDelivery(row));
  }
  return { retried: updated.rows.length };
}

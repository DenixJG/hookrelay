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

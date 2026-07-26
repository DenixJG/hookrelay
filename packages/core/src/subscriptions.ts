import { randomUUID } from 'node:crypto';
import type { Queryable } from 'steadyq';
import { assertDeliverableUrl } from './net/deliver.ts';
import { generateSecret } from './signing.ts';

export interface Subscription {
  id: string;
  tenantId: string;
  url: string;
  eventTypes: string[];
  status: 'active' | 'paused' | 'quarantined';
  createdAt: Date;
}

export interface CreatedSubscription extends Subscription {
  /** Shown once, at creation. A listing never returns it. */
  secret: string;
}

export interface DeliveryTarget {
  id: string;
  url: string;
  secret: string;
}

interface Row {
  id: string;
  tenant_id: string;
  url: string;
  event_types: string[];
  status: 'active' | 'paused' | 'quarantined';
  created_at: Date;
}

function toSubscription(row: Row): Subscription {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    url: row.url,
    eventTypes: row.event_types,
    status: row.status,
    createdAt: row.created_at,
  };
}

export async function createSubscription(
  db: Queryable,
  input: {
    tenantId: string;
    url: string;
    eventTypes: readonly string[];
    now: Date;
    allowHttp?: boolean;
  },
): Promise<CreatedSubscription> {
  // Checked at creation, not only at delivery time. A subscription that can never
  // be delivered to should not be storable. It is checked again before every
  // request, because the address it resolves to can change.
  assertDeliverableUrl(input.url, { allowHttp: input.allowHttp ?? false });

  const secret = generateSecret();
  const inserted = await db.query<Row>(
    `INSERT INTO hookrelay_subscriptions
       (id, tenant_id, url, secret, event_types, status, created_at)
     VALUES ($1, $2, $3, $4, $5, 'active', $6)
     RETURNING id, tenant_id, url, event_types, status, created_at`,
    [randomUUID(), input.tenantId, input.url, secret, [...input.eventTypes], input.now],
  );

  const row = inserted.rows[0];
  if (row === undefined) {
    throw new Error('hookrelay: subscription insert returned no row');
  }
  return { ...toSubscription(row), secret };
}

export async function listSubscriptions(db: Queryable, tenantId: string): Promise<Subscription[]> {
  const found = await db.query<Row>(
    `SELECT id, tenant_id, url, event_types, status, created_at
       FROM hookrelay_subscriptions WHERE tenant_id = $1 ORDER BY created_at, id`,
    [tenantId],
  );
  return found.rows.map(toSubscription);
}

/**
 * The worker needs the secret in order to sign, so this is the only read that
 * returns it. An empty event_types array means every type, and the comparison is
 * exact, so invoice.paid does not capture invoice.paid.late.
 */
export async function subscriptionsForEvent(
  db: Queryable,
  tenantId: string,
  eventType: string,
): Promise<DeliveryTarget[]> {
  const found = await db.query<DeliveryTarget>(
    `SELECT id, url, secret
       FROM hookrelay_subscriptions
      WHERE tenant_id = $1
        AND status = 'active'
        AND (cardinality(event_types) = 0 OR $2 = ANY (event_types))
      ORDER BY created_at, id`,
    [tenantId, eventType],
  );
  return found.rows;
}

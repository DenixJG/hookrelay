import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import type { Queue } from 'steadyq';
import { withTransaction } from './db.ts';
import { createDeliveries } from './deliveries.ts';
import { subscriptionsForEvent } from './subscriptions.ts';

export const DELIVERY_QUEUE = 'deliveries';

export interface DeliveryJobPayload {
  deliveryId: string;
  tenantId: string;
  /**
   * W3C traceparent, carried across the queue so the delivery span can hang off the
   * ingest span. Opaque here on purpose: core never interprets it, which is what
   * keeps the domain free of any telemetry dependency.
   */
  traceparent?: string;
}

export interface IngestDeps {
  pool: Pool;
  queue: Queue;
}

export async function ingestEvent(
  deps: IngestDeps,
  input: { tenantId: string; type: string; data: unknown; now: Date; traceparent?: string },
): Promise<{ eventId: string; enqueued: number }> {
  const eventId = randomUUID();

  return withTransaction(deps.pool, async (client) => {
    await client.query(
      `INSERT INTO hookrelay_events (id, tenant_id, type, data, created_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [eventId, input.tenantId, input.type, JSON.stringify(input.data), input.now],
    );

    const targets = await subscriptionsForEvent(client, input.tenantId, input.type);
    if (targets.length === 0) {
      return { eventId, enqueued: 0 };
    }

    const deliveries = await createDeliveries(client, {
      tenantId: input.tenantId,
      eventId,
      subscriptionIds: targets.map((target) => target.id),
      now: input.now,
    });

    // The executor is what makes this the outbox pattern rather than a hopeful
    // sequence of writes. Event, delivery records and jobs land together or none
    // of them does.
    const enqueued = await deps.queue.enqueueBatch(
      DELIVERY_QUEUE,
      deliveries.map((delivery) => ({
        payload: {
          deliveryId: delivery.id,
          tenantId: input.tenantId,
          ...(input.traceparent === undefined ? {} : { traceparent: input.traceparent }),
        } satisfies DeliveryJobPayload,
        // The delivery id is already unique per event and subscription, so it is
        // the dedupe key with nothing to concatenate.
        dedupeKey: delivery.id,
        // Unused for now. Per subscription ordering in a later phase reads this.
        partitionKey: delivery.subscriptionId,
      })),
      { executor: client },
    );

    return { eventId, enqueued: enqueued.ids.length };
  });
}

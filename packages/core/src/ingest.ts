import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import type { Queue } from 'steadyq';
import { withTransaction } from './db.ts';
import { subscriptionsForEvent } from './subscriptions.ts';

export const DELIVERY_QUEUE = 'deliveries';

export interface DeliveryJobPayload {
  eventId: string;
  subscriptionId: string;
  tenantId: string;
}

export interface IngestDeps {
  pool: Pool;
  queue: Queue;
}

export async function ingestEvent(
  deps: IngestDeps,
  input: { tenantId: string; type: string; data: unknown; now: Date },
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

    // The executor is what makes this the outbox pattern rather than a hopeful
    // sequence of two writes. Event and jobs land together or neither does.
    const enqueued = await deps.queue.enqueueBatch(
      DELIVERY_QUEUE,
      targets.map((target) => ({
        payload: {
          eventId,
          subscriptionId: target.id,
          tenantId: input.tenantId,
        } satisfies DeliveryJobPayload,
        // Makes a retried ingest idempotent at the queue level too.
        dedupeKey: `${eventId}:${target.id}`,
        // Unused for now. Per subscription ordering in a later phase reads this.
        partitionKey: target.id,
      })),
      { executor: client },
    );

    return { eventId, enqueued: enqueued.ids.length };
  });
}

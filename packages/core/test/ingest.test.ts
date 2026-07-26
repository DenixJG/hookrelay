import { beforeAll, describe, expect, it } from 'vitest';
import { createQueue, type Queue } from 'steadyq';
import { DELIVERY_QUEUE, ingestEvent } from '../src/ingest.ts';
import { createSubscription } from '../src/subscriptions.ts';
import { setupDatabase } from './helpers/db.ts';

describe('ingestEvent', () => {
  const db = setupDatabase();
  const now = new Date('2026-07-26T10:00:00.000Z');

  beforeAll(async () => {
    await db.pool.query(
      `INSERT INTO hookrelay_tenants (id, name, created_at) VALUES ('t1', 'One', $1)`,
      [now],
    );
    await createSubscription(db.pool, {
      tenantId: 't1',
      url: 'https://a.example.com/hook',
      eventTypes: ['invoice.paid'],
      now,
    });
    await createSubscription(db.pool, {
      tenantId: 't1',
      url: 'https://b.example.com/hook',
      eventTypes: [],
      now,
    });
  });

  function deps() {
    // steadyq interpolates the schema into its SQL, while the queries in core are
    // unqualified and follow search_path. They only agree when both are told the
    // same schema, which in production is what the app wires up.
    return {
      pool: db.pool,
      queue: createQueue({ pool: db.pool, schema: db.schema, now: () => now }),
    };
  }

  it('stores the event and enqueues one job per matching subscription', async () => {
    const result = await ingestEvent(deps(), {
      tenantId: 't1',
      type: 'invoice.paid',
      data: { total: 100 },
      now,
    });

    expect(result.enqueued).toBe(2);

    const event = await db.pool.query<{ type: string; data: { total: number } }>(
      `SELECT type, data FROM hookrelay_events WHERE id = $1`,
      [result.eventId],
    );
    expect(event.rows[0]).toEqual({ type: 'invoice.paid', data: { total: 100 } });

    const jobs = await db.pool.query<{ payload: { eventId: string; subscriptionId: string } }>(
      `SELECT payload FROM steadyq_jobs WHERE queue = $1 AND payload->>'eventId' = $2`,
      [DELIVERY_QUEUE, result.eventId],
    );
    expect(jobs.rows).toHaveLength(2);
    expect(new Set(jobs.rows.map((r) => r.payload.subscriptionId)).size).toBe(2);
  });

  it('stores the event even when nothing is subscribed to it', async () => {
    // The catch all subscription matches every type, so use a tenant with none.
    await db.pool.query(
      `INSERT INTO hookrelay_tenants (id, name, created_at) VALUES ('t-quiet', 'Quiet', $1)`,
      [now],
    );
    const result = await ingestEvent(deps(), {
      tenantId: 't-quiet',
      type: 'nobody.listens',
      data: {},
      now,
    });
    expect(result.enqueued).toBe(0);

    const stored = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM hookrelay_events WHERE type = 'nobody.listens'`,
    );
    expect(stored.rows[0]?.n).toBe(1);
  });

  it('rolls the event back when enqueuing fails, which is the whole point', async () => {
    // If the event survived a failed enqueue there would be a window where the
    // event exists and nothing will ever deliver it. Removing that window is what
    // the outbox pattern is for.
    const exploding = {
      pool: db.pool,
      queue: { enqueueBatch: () => Promise.reject(new Error('queue is down')) } as unknown as Queue,
    };

    await expect(
      ingestEvent(exploding, { tenantId: 't1', type: 'will.rollback', data: {}, now }),
    ).rejects.toThrow(/queue is down/);

    const stored = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM hookrelay_events WHERE type = 'will.rollback'`,
    );
    expect(stored.rows[0]?.n).toBe(0);
  });

  it('gives each job a dedupe key so a retried ingest cannot double deliver', async () => {
    const result = await ingestEvent(deps(), {
      tenantId: 't1',
      type: 'invoice.paid',
      data: {},
      now,
    });
    const jobs = await db.pool.query<{ dedupe_key: string }>(
      `SELECT dedupe_key FROM steadyq_jobs WHERE payload->>'eventId' = $1`,
      [result.eventId],
    );
    expect(jobs.rows).toHaveLength(2);
    expect(jobs.rows.every((r) => r.dedupe_key.startsWith(result.eventId))).toBe(true);
  });

  it('sets the partition key to the subscription, ready for ordered delivery later', async () => {
    const result = await ingestEvent(deps(), {
      tenantId: 't1',
      type: 'invoice.paid',
      data: {},
      now,
    });
    const jobs = await db.pool.query<{
      partition_key: string;
      payload: { subscriptionId: string };
    }>(`SELECT partition_key, payload FROM steadyq_jobs WHERE payload->>'eventId' = $1`, [
      result.eventId,
    ]);
    expect(jobs.rows.every((r) => r.partition_key === r.payload.subscriptionId)).toBe(true);
  });

  it('carries the tenant in the job, so the worker never has to guess it', async () => {
    const result = await ingestEvent(deps(), {
      tenantId: 't1',
      type: 'invoice.paid',
      data: {},
      now,
    });
    const jobs = await db.pool.query<{ payload: { tenantId: string } }>(
      `SELECT payload FROM steadyq_jobs WHERE payload->>'eventId' = $1`,
      [result.eventId],
    );
    expect(jobs.rows.every((r) => r.payload.tenantId === 't1')).toBe(true);
  });
});

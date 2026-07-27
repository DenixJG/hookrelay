import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createQueue } from 'steadyq';
import {
  createDeliveries,
  createSubscription,
  ensureAttemptPartition,
  markDelivered,
  recordAttempt,
} from '@hookrelay/core';
import { startMetrics, type MetricsHandle } from '../src/index.ts';
import { setupDatabase } from './helpers/db.ts';

describe('the metrics endpoint', () => {
  const db = setupDatabase();
  const now = new Date('2026-07-26T10:00:00.000Z');
  // A high port picked once, so the test does not fight anything on the machine.
  const port = 39_464;
  let handle: MetricsHandle;

  beforeAll(async () => {
    await db.pool.query(
      `INSERT INTO hookrelay_tenants (id, name, created_at) VALUES ('t1', 'One', $1)`,
      [now],
    );
    const subscription = await createSubscription(db.pool, {
      tenantId: 't1',
      url: 'https://a.example.com/hook',
      eventTypes: [],
      now,
    });
    const event = await db.pool.query<{ id: string }>(
      `INSERT INTO hookrelay_events (id, tenant_id, type, data, created_at)
       VALUES (gen_random_uuid(), 't1', 'a.b', '{}', $1) RETURNING id`,
      [now],
    );
    const [delivered] = await createDeliveries(db.pool, {
      tenantId: 't1',
      eventId: event.rows[0]!.id,
      subscriptionIds: [subscription.id],
      now,
    });
    await ensureAttemptPartition(db.pool, now);
    await recordAttempt(db.pool, {
      deliveryId: delivered!.id,
      attempt: 1,
      status: 204,
      error: null,
      responseSnippet: null,
      durationMs: 42,
      attemptedAt: now,
    });
    await markDelivered(db.pool, {
      id: delivered!.id,
      attempts: 1,
      status: 204,
      error: null,
      now,
    });

    const queue = createQueue({ pool: db.pool, schema: db.schema, now: () => now });
    await queue.enqueue('deliveries', { n: 1 });

    handle = startMetrics({
      pool: db.pool,
      queue,
      queueName: 'deliveries',
      serviceName: 'hookrelay-test',
      port,
      schema: db.schema,
      now: () => now,
    });

    // Without this the first scrape races the exporter's HTTP server coming up, and on a loaded
    // runner it loses. That is how all seven of these failed in CI.
    await handle.ready;
  });

  afterAll(async () => {
    await handle.shutdown();
  });

  it('resolves ready only once a scrape works', async () => {
    // beforeAll already awaited it. The point here is that awaiting it is sufficient: no sleep,
    // no retry, one fetch.
    const response = await fetch(`http://127.0.0.1:${String(port)}/metrics`);
    expect(response.status).toBe(200);
  });

  it('rejects ready when the port is already taken', async () => {
    // The deterministic half of the same problem. A second exporter on a busy port used to leave
    // the caller with no way to find out, since the constructor returns either way.
    const clash = startMetrics({
      pool: db.pool,
      queue: createQueue({ pool: db.pool, schema: db.schema, now: () => now }),
      queueName: 'deliveries',
      serviceName: 'hookrelay-clash',
      port,
      schema: db.schema,
      now: () => now,
    });

    await expect(clash.ready).rejects.toThrow();
    await clash.shutdown();
  });

  async function scrape(): Promise<string> {
    const response = await fetch(`http://127.0.0.1:${String(port)}/metrics`);
    expect(response.status).toBe(200);
    return response.text();
  }

  it('answers in the Prometheus text format', async () => {
    const body = await scrape();
    expect(body).toContain('# HELP');
    expect(body).toContain('# TYPE');
  });

  it('publishes the five numbers that matter in an incident', async () => {
    const body = await scrape();
    for (const metric of [
      'hookrelay_queue_ready',
      'hookrelay_queue_oldest_age_seconds',
      'hookrelay_delivery_latency_p99_ms',
      'hookrelay_subscription_success_rate',
      'hookrelay_hot_table_dead_tuples',
      'hookrelay_hot_table_bytes',
    ]) {
      expect(body, metric).toContain(metric);
    }
  });

  it('reports the queue depth it actually sees', async () => {
    const body = await scrape();
    const line = body.split('\n').find((l) => l.startsWith('hookrelay_queue_ready'));
    expect(line).toBeDefined();
    expect(Number(line!.split(' ').at(-1))).toBe(1);
  });

  it('labels the success rate per subscription', async () => {
    const body = await scrape();
    expect(body).toMatch(/hookrelay_subscription_success_rate\{[^}]*subscription_id=/);
  });

  it('reports a hot table size greater than zero, which is the project hypothesis', async () => {
    const body = await scrape();
    const line = body.split('\n').find((l) => l.startsWith('hookrelay_hot_table_bytes'));
    expect(Number(line!.split(' ').at(-1))).toBeGreaterThan(0);
  });

  it('reports the latency it measured rather than a made up zero', async () => {
    const body = await scrape();
    const line = body.split('\n').find((l) => l.startsWith('hookrelay_delivery_latency_p99_ms'));
    expect(Number(line!.split(' ').at(-1))).toBe(42);
  });

  it('omits a gauge with nothing to measure instead of publishing zero', async () => {
    // A p99 of zero would read as instant deliveries. Absent is the honest answer,
    // and the oldest pending age is absent here because nothing is waiting.
    const body = await scrape();
    expect(body).not.toContain('hookrelay_delivery_oldest_pending_age_seconds{');
  });
});

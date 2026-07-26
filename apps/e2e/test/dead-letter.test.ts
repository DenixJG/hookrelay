import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createQueue } from 'steadyq';
import { createApiKey, createDeliverer, createSubscription, loadConfig } from '@hookrelay/core';
import { startTestReceiver, type TestReceiver } from '@hookrelay/core/test/receiver';
import { buildServer } from '@hookrelay/api/server';
import { runOnce, type WorkerDeps } from '@hookrelay/worker/loop';
import type { FastifyInstance } from 'fastify';
import { setupDatabase } from './helpers/db.ts';

/**
 * What an operator actually lives through. The receiver is broken, the delivery runs
 * out of attempts and lands in the dead letter queue, they find it through the api,
 * fix the receiver, retry by hand, and the delivery goes through with every earlier
 * attempt still on the record.
 */
describe('the dead letter path, end to end', () => {
  const db = setupDatabase();
  const clock = new Date('2026-07-26T10:00:00.000Z');
  const tick = { limit: 10, leaseMs: 30_000, workerId: 'dlq' };
  let receiver: TestReceiver;
  let app: FastifyInstance;
  let token = '';

  beforeAll(async () => {
    receiver = await startTestReceiver();
    await db.pool.query(
      `INSERT INTO hookrelay_tenants (id, name, created_at) VALUES ('t1', 'One', $1)`,
      [clock],
    );
    ({ token } = await createApiKey(db.pool, { tenantId: 't1', label: 'dlq', now: clock }));
    await createSubscription(db.pool, {
      tenantId: 't1',
      url: receiver.url,
      eventTypes: [],
      now: clock,
      allowHttp: true,
    });

    app = await buildServer({
      config: loadConfig({ DATABASE_URL: 'postgres://unused', LOG_LEVEL: 'fatal' }),
      pool: db.pool,
      queue: createQueue({ pool: db.pool, schema: db.schema, now: () => clock }),
      now: () => clock,
    });
  });

  afterAll(async () => {
    await app.close();
    await receiver.close();
  });

  function workerDeps(): WorkerDeps {
    return {
      pool: db.pool,
      queue: createQueue({ pool: db.pool, schema: db.schema, now: () => clock }),
      deliver: createDeliverer({
        allowHttp: true,
        timeoutMs: 1_000,
        connector: { assertAddress: () => undefined },
      }),
      now: () => clock,
      // Zero backoff, so every retry is immediately claimable and fourteen
      // attempts can be walked through without waiting. This is the reason the
      // clock and the jitter are injected.
      random: () => 0,
    };
  }

  it('walks a delivery from broken receiver to dead, then back to delivered', async () => {
    receiver.setMode('error500');

    const accepted = await app.inject({
      method: 'POST',
      url: '/v1/events',
      headers: { authorization: `Bearer ${token}`, 'idempotency-key': 'dlq-1' },
      payload: { type: 'invoice.paid', data: { total: 7 } },
    });
    expect(accepted.statusCode).toBe(202);

    // Three attempts is enough to show the shape without walking all fourteen.
    await db.pool.query(`UPDATE steadyq_jobs SET max_attempts = 3`);

    for (let i = 0; i < 3; i += 1) {
      await runOnce(workerDeps(), tick);
    }

    // The queue is empty and the delivery is dead, not merely failed.
    const jobs = await db.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM steadyq_jobs`);
    expect(jobs.rows[0]?.n).toBe(0);

    const dlq = await app.inject({
      method: 'GET',
      url: '/v1/deliveries?state=dead',
      headers: { authorization: `Bearer ${token}` },
    });
    const listed = dlq.json<{ deliveries: Array<{ id: string; attempts: number }> }>();
    expect(listed.deliveries).toHaveLength(1);
    const deliveryId = listed.deliveries[0]!.id;
    expect(listed.deliveries[0]?.attempts).toBe(3);

    // Every attempt is on the record, with what the receiver said.
    const before = await app.inject({
      method: 'GET',
      url: `/v1/deliveries/${deliveryId}`,
      headers: { authorization: `Bearer ${token}` },
    });
    const detail = before.json<{
      delivery: { state: string };
      attempts: Array<{ attempt: number; status: number; responseSnippet: string }>;
    }>();
    expect(detail.delivery.state).toBe('dead');
    expect(detail.attempts.map((a) => a.attempt)).toEqual([1, 2, 3]);
    expect(detail.attempts.every((a) => a.status === 500)).toBe(true);
    expect(detail.attempts[0]?.responseSnippet).toBe('boom');

    // The operator fixes the receiver and retries by hand.
    receiver.setMode('ok');
    const retried = await app.inject({
      method: 'POST',
      url: `/v1/deliveries/${deliveryId}/retry`,
      headers: { authorization: `Bearer ${token}` },
      payload: {},
    });
    expect(retried.statusCode).toBe(202);

    expect((await runOnce(workerDeps(), tick)).delivered).toBe(1);

    const after = await app.inject({
      method: 'GET',
      url: `/v1/deliveries/${deliveryId}`,
      headers: { authorization: `Bearer ${token}` },
    });
    const resolved = after.json<{
      delivery: { state: string };
      attempts: Array<{ attempt: number; status: number }>;
    }>();
    expect(resolved.delivery.state).toBe('delivered');
    // The three failures are still there, plus the one that worked. History is
    // never erased by a retry.
    expect(resolved.attempts).toHaveLength(4);
    expect(resolved.attempts.filter((a) => a.status === 500)).toHaveLength(3);
    expect(resolved.attempts.some((a) => a.status === 204)).toBe(true);

    // And the dead letter queue is empty again.
    const emptied = await app.inject({
      method: 'GET',
      url: '/v1/deliveries?state=dead',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(emptied.json<{ deliveries: unknown[] }>().deliveries).toEqual([]);
  });
});

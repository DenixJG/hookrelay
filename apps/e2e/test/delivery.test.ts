import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Webhook } from 'standardwebhooks';
import { createQueue } from 'steadyq';
import { createApiKey, createDeliverer, createSubscription, loadConfig } from '@hookrelay/core';
import { startTestReceiver, type TestReceiver } from '@hookrelay/core/test/receiver';
import { buildServer } from '@hookrelay/api/server';
import { runOnce, type WorkerDeps } from '@hookrelay/worker/loop';
import type { FastifyInstance } from 'fastify';
import { setupDatabase } from './helpers/db.ts';

describe('an event goes in and a signed webhook comes out', () => {
  const db = setupDatabase();
  const now = new Date('2026-07-26T10:00:00.000Z');
  const tick = { limit: 10, leaseMs: 30_000, workerId: 'e2e' };
  let receiver: TestReceiver;
  let app: FastifyInstance;
  let token = '';
  let secret = '';

  beforeAll(async () => {
    receiver = await startTestReceiver();
    await db.pool.query(
      `INSERT INTO hookrelay_tenants (id, name, created_at) VALUES ('t1', 'One', $1)`,
      [now],
    );
    ({ token } = await createApiKey(db.pool, { tenantId: 't1', label: 'e2e', now }));

    const created = await createSubscription(db.pool, {
      tenantId: 't1',
      url: receiver.url,
      eventTypes: [],
      now,
      // The receiver is plain http on loopback, which production would refuse.
      allowHttp: true,
    });
    secret = created.secret;

    app = await buildServer({
      config: loadConfig({ DATABASE_URL: 'postgres://unused', LOG_LEVEL: 'fatal' }),
      pool: db.pool,
      queue: createQueue({ pool: db.pool, schema: db.schema, now: () => now }),
      now: () => now,
    });
  });

  afterAll(async () => {
    await app.close();
    await receiver.close();
  });

  /**
   * The address check is replaced here rather than switching on the config flag,
   * so no environment variable can open loopback delivery in production.
   */
  function workerDeps(strictAddresses = false): WorkerDeps {
    return {
      pool: db.pool,
      queue: createQueue({ pool: db.pool, schema: db.schema, now: () => new Date() }),
      deliver: createDeliverer({
        allowHttp: true,
        timeoutMs: 1_000,
        connector: strictAddresses ? {} : { assertAddress: () => undefined },
      }),
      now: () => new Date(),
      random: () => 0.5,
    };
  }

  async function postEvent(key: string, type = 'invoice.paid'): Promise<number> {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/events',
      headers: { authorization: `Bearer ${token}`, 'idempotency-key': key },
      payload: { type, data: { total: 42 } },
    });
    return response.statusCode;
  }

  it('delivers a webhook the official library accepts', async () => {
    receiver.setMode('ok');
    expect(await postEvent('e2e-1')).toBe(202);

    expect((await runOnce(workerDeps(), tick)).delivered).toBe(1);

    const request = receiver.received.at(-1);
    expect(request).toBeDefined();

    // The independent check. Not our verifier, theirs.
    const official = new Webhook(secret);
    expect(() =>
      official.verify(request!.body, {
        'webhook-id': String(request!.headers['webhook-id']),
        'webhook-timestamp': String(request!.headers['webhook-timestamp']),
        'webhook-signature': String(request!.headers['webhook-signature']),
      }),
    ).not.toThrow();

    const envelope = JSON.parse(request!.body) as {
      type: string;
      timestamp: string;
      data: unknown;
    };
    expect(envelope.type).toBe('invoice.paid');
    expect(envelope.data).toEqual({ total: 42 });
    expect(envelope.timestamp).toBe(now.toISOString());

    const left = await db.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM steadyq_jobs`);
    expect(left.rows[0]?.n).toBe(0);
  });

  it('reschedules on 500', async () => {
    receiver.setMode('error500');
    await postEvent('e2e-500');
    expect((await runOnce(workerDeps(), tick)).retried).toBe(1);
    await db.pool.query(`DELETE FROM steadyq_jobs`);
  });

  it('retires on 404, because the receiver is rejecting the message', async () => {
    receiver.setMode('notFound');
    await postEvent('e2e-404');
    expect((await runOnce(workerDeps(), tick)).failed).toBe(1);
  });

  it('reschedules on 429', async () => {
    receiver.setMode('tooManyRequests');
    await postEvent('e2e-429');
    expect((await runOnce(workerDeps(), tick)).retried).toBe(1);
    await db.pool.query(`DELETE FROM steadyq_jobs`);
  });

  it('reschedules against a receiver that never answers', async () => {
    receiver.setMode('neverAnswers');
    await postEvent('e2e-timeout');
    expect((await runOnce(workerDeps(), tick)).retried).toBe(1);
    await db.pool.query(`DELETE FROM steadyq_jobs`);
  });

  it('reschedules when the receiver closes the connection mid answer', async () => {
    receiver.setMode('abruptClose');
    await postEvent('e2e-abrupt');
    expect((await runOnce(workerDeps(), tick)).retried).toBe(1);
    await db.pool.query(`DELETE FROM steadyq_jobs`);
  });

  it('never follows a redirect towards the metadata endpoint', async () => {
    receiver.setMode('redirectToPrivate');
    await postEvent('e2e-redirect');
    expect((await runOnce(workerDeps(), tick)).failed).toBe(1);

    // Every request went to the receiver. None went where it pointed us.
    expect(receiver.received.every((r) => String(r.headers.host).startsWith('127.0.0.1'))).toBe(
      true,
    );
  });

  it('succeeds against a receiver answering with a gigantic body', async () => {
    receiver.setMode('hugeBody');
    await postEvent('e2e-huge');
    expect((await runOnce(workerDeps(), tick)).delivered).toBe(1);
  });

  it('refuses a subscription pointing at a private address, with the real check', async () => {
    receiver.setMode('ok');
    await db.pool.query(`UPDATE hookrelay_subscriptions SET url = $1`, [
      'http://169.254.169.254/latest/meta-data/',
    ]);
    await postEvent('e2e-blocked');
    expect((await runOnce(workerDeps(true), tick)).failed).toBe(1);
  });
});

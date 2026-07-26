import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createQueue } from 'steadyq';
import {
  createApiKey,
  createDeliveries,
  createSubscription,
  ensureAttemptPartition,
  loadConfig,
  markDead,
  markDelivered,
  recordAttempt,
} from '@hookrelay/core';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { buildServer } from '../src/server.ts';
import { setupDatabase } from './helpers/db.ts';

describe('admin routes', () => {
  const db = setupDatabase();
  const now = new Date('2026-07-26T10:00:00.000Z');
  let token = '';
  let otherToken = '';
  let subscriptionId = '';
  let app: FastifyInstance;

  async function makeDelivery(type: string, at = now): Promise<string> {
    const event = await db.pool.query<{ id: string }>(
      `INSERT INTO hookrelay_events (id, tenant_id, type, data, created_at)
       VALUES (gen_random_uuid(), 't1', $1, '{}', $2) RETURNING id`,
      [type, at],
    );
    const created = await createDeliveries(db.pool, {
      tenantId: 't1',
      eventId: event.rows[0]!.id,
      subscriptionIds: [subscriptionId],
      now: at,
    });
    return created[0]!.id;
  }

  function get(url: string, bearer = token): Promise<LightMyRequestResponse> {
    return app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${bearer}` } });
  }

  function post(url: string, body: object = {}, bearer = token): Promise<LightMyRequestResponse> {
    return app.inject({
      method: 'POST',
      url,
      headers: { authorization: `Bearer ${bearer}` },
      payload: body,
    });
  }

  beforeAll(async () => {
    await db.pool.query(
      `INSERT INTO hookrelay_tenants (id, name, created_at)
       VALUES ('t1', 'One', $1), ('t2', 'Two', $1)`,
      [now],
    );
    ({ token } = await createApiKey(db.pool, { tenantId: 't1', label: 'one', now }));
    ({ token: otherToken } = await createApiKey(db.pool, { tenantId: 't2', label: 'two', now }));
    subscriptionId = (
      await createSubscription(db.pool, {
        tenantId: 't1',
        url: 'https://a.example.com/hook',
        eventTypes: [],
        now,
      })
    ).id;
    await ensureAttemptPartition(db.pool, now);

    app = await buildServer({
      config: loadConfig({ DATABASE_URL: 'postgres://unused', LOG_LEVEL: 'fatal' }),
      pool: db.pool,
      queue: createQueue({ pool: db.pool, schema: db.schema, now: () => now }),
      now: () => now,
    });
  });

  afterAll(async () => {
    await app.close();
  });

  it('lists deliveries filtered by state', async () => {
    const dead = await makeDelivery('admin.dead');
    await markDead(db.pool, { id: dead, attempts: 14, status: 500, error: 'boom', now });
    await makeDelivery('admin.pending');

    const response = await get('/v1/deliveries?state=dead');
    expect(response.statusCode).toBe(200);
    const body = response.json<{ deliveries: Array<{ id: string; state: string }> }>();
    expect(body.deliveries.every((d) => d.state === 'dead')).toBe(true);
    expect(body.deliveries.some((d) => d.id === dead)).toBe(true);
  });

  it('pages with the cursor it handed out', async () => {
    for (let i = 0; i < 4; i += 1) {
      await makeDelivery(`admin.page.${String(i)}`, new Date(now.getTime() + i * 1000));
    }
    const first = get('/v1/deliveries?limit=2');
    const page = (await first).json<{ deliveries: unknown[]; nextCursor: string | null }>();
    expect(page.deliveries).toHaveLength(2);
    expect(page.nextCursor).not.toBeNull();

    const second = await get(
      `/v1/deliveries?limit=2&cursor=${encodeURIComponent(page.nextCursor!)}`,
    );
    expect(second.statusCode).toBe(200);
    expect(second.json<{ deliveries: unknown[] }>().deliveries).toHaveLength(2);
  });

  it('rejects a cursor it did not hand out', async () => {
    const response = await get('/v1/deliveries?cursor=nonsense');
    expect(response.statusCode).toBe(400);
    expect(response.headers['content-type']).toContain('application/problem+json');
  });

  it('rejects a bad query, including a limit that is not a number', async () => {
    for (const query of [
      '?state=whatever',
      '?limit=abc',
      '?limit=0',
      '?nope=1',
      '?subscriptionId=x',
    ]) {
      const response = await get(`/v1/deliveries${query}`);
      expect(response.statusCode, query).toBe(400);
    }
  });

  it('returns a delivery with its attempts', async () => {
    const id = await makeDelivery('admin.detail');
    await recordAttempt(db.pool, {
      deliveryId: id,
      attempt: 1,
      status: 500,
      error: 'boom',
      responseSnippet: 'server exploded',
      durationMs: 12,
      attemptedAt: now,
    });

    const response = await get(`/v1/deliveries/${id}`);
    expect(response.statusCode).toBe(200);
    const body = response.json<{
      delivery: { id: string };
      attempts: Array<{ attempt: number; responseSnippet: string }>;
    }>();
    expect(body.delivery.id).toBe(id);
    expect(body.attempts[0]).toMatchObject({ attempt: 1, responseSnippet: 'server exploded' });
  });

  it('answers 404 for a delivery of another tenant, not 403', async () => {
    const id = await makeDelivery('admin.leak');
    const response = await get(`/v1/deliveries/${id}`, otherToken);
    expect(response.statusCode).toBe(404);
  });

  it('retries a dead delivery and queues a job for it', async () => {
    const id = await makeDelivery('admin.retry');
    await markDead(db.pool, { id, attempts: 14, status: 500, error: 'boom', now });

    const response = await post(`/v1/deliveries/${id}/retry`);
    expect(response.statusCode).toBe(202);
    expect(response.json<{ state: string; attempts: number }>()).toMatchObject({
      state: 'pending',
      attempts: 0,
    });

    const jobs = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM steadyq_jobs WHERE payload->>'deliveryId' = $1`,
      [id],
    );
    expect(jobs.rows[0]?.n).toBe(1);
  });

  it('answers 409 when the delivery is not waiting for anyone', async () => {
    const pending = await makeDelivery('admin.stillpending');
    expect((await post(`/v1/deliveries/${pending}/retry`)).statusCode).toBe(409);

    const done = await makeDelivery('admin.done');
    await markDelivered(db.pool, { id: done, attempts: 1, status: 204, error: null, now });
    const response = await post(`/v1/deliveries/${done}/retry`);
    expect(response.statusCode).toBe(409);
    expect(response.json<{ detail: string }>().detail).toMatch(/already has a retry|no retry/i);
  });

  it('answers 404 when retrying a delivery of another tenant', async () => {
    const id = await makeDelivery('admin.retryleak');
    await markDead(db.pool, { id, attempts: 14, status: 500, error: 'x', now });
    expect((await post(`/v1/deliveries/${id}/retry`, {}, otherToken)).statusCode).toBe(404);
  });

  it('retries in bulk up to the limit and reports the count', async () => {
    for (let i = 0; i < 4; i += 1) {
      const id = await makeDelivery(`admin.bulk.${String(i)}`);
      await markDead(db.pool, { id, attempts: 14, status: 500, error: 'outage', now });
    }

    const response = await post('/v1/deliveries/retry', { limit: 3 });
    expect(response.statusCode).toBe(200);
    expect(response.json<{ retried: number }>().retried).toBe(3);
  });

  it('rejects a bulk retry over the cap or with unknown fields', async () => {
    expect((await post('/v1/deliveries/retry', { limit: 100_000 })).statusCode).toBe(400);
    expect((await post('/v1/deliveries/retry', { nope: true })).statusCode).toBe(400);
  });

  it('requires an api key on every admin route', async () => {
    for (const [method, url] of [
      ['GET', '/v1/deliveries'],
      ['GET', '/v1/deliveries/00000000-0000-0000-0000-000000000000'],
      ['POST', '/v1/deliveries/00000000-0000-0000-0000-000000000000/retry'],
      ['POST', '/v1/deliveries/retry'],
    ] as const) {
      const response = await app.inject({ method, url, payload: {} });
      expect(response.statusCode, `${method} ${url}`).toBe(401);
    }
  });
});

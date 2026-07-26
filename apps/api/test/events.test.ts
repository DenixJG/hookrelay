import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createQueue } from 'steadyq';
import { createApiKey, createSubscription, loadConfig } from '@hookrelay/core';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { buildServer } from '../src/server.ts';
import { setupDatabase } from './helpers/db.ts';

describe('POST /v1/events', () => {
  const db = setupDatabase();
  const now = new Date('2026-07-26T10:00:00.000Z');
  let token = '';
  let app: FastifyInstance;

  beforeAll(async () => {
    await db.pool.query(
      `INSERT INTO hookrelay_tenants (id, name, created_at) VALUES ('t1', 'One', $1)`,
      [now],
    );
    ({ token } = await createApiKey(db.pool, { tenantId: 't1', label: 'test', now }));
    await createSubscription(db.pool, {
      tenantId: 't1',
      url: 'https://a.example.com/hook',
      eventTypes: [],
      now,
    });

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

  function post(
    body: object | string,
    headers: Record<string, string> = {},
  ): Promise<LightMyRequestResponse> {
    return app.inject({
      method: 'POST',
      url: '/v1/events',
      headers: { authorization: `Bearer ${token}`, 'idempotency-key': 'k1', ...headers },
      payload: body,
    });
  }

  it('accepts an event and reports how many deliveries it queued', async () => {
    const response = await post({ type: 'invoice.paid', data: { total: 1 } });
    expect(response.statusCode).toBe(202);
    expect(response.json()).toMatchObject({ enqueued: 1 });
    expect(response.json<{ eventId: string }>().eventId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('replays the original response for a repeated key', async () => {
    const first = await post(
      { type: 'invoice.paid', data: { total: 2 } },
      { 'idempotency-key': 'k-replay' },
    );
    const second = await post(
      { type: 'invoice.paid', data: { total: 2 } },
      { 'idempotency-key': 'k-replay' },
    );
    expect(second.statusCode).toBe(first.statusCode);
    expect(second.json()).toEqual(first.json());

    const events = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM hookrelay_events WHERE data->>'total' = '2'`,
    );
    expect(events.rows[0]?.n).toBe(1);
  });

  it('answers 422 when the same key arrives with a different body', async () => {
    await post({ type: 'a.b', data: { v: 1 } }, { 'idempotency-key': 'k-422' });
    const response = await post({ type: 'a.b', data: { v: 2 } }, { 'idempotency-key': 'k-422' });
    expect(response.statusCode).toBe(422);
    expect(response.headers['content-type']).toContain('application/problem+json');
    expect(response.json()).toMatchObject({ status: 422, type: 'about:blank' });
  });

  it('requires an idempotency key', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/events',
      headers: { authorization: `Bearer ${token}` },
      payload: { type: 'a.b', data: {} },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ status: 400 });
  });

  it('rejects a missing or unknown api key', async () => {
    for (const headers of [
      {},
      { authorization: 'Bearer hrk_nope' },
      { authorization: 'Basic x' },
    ]) {
      const response = await app.inject({
        method: 'POST',
        url: '/v1/events',
        headers: { 'idempotency-key': 'k-auth', ...headers },
        payload: { type: 'a.b', data: {} },
      });
      expect(response.statusCode, JSON.stringify(headers)).toBe(401);
      expect(response.headers['content-type']).toContain('application/problem+json');
    }
  });

  it('rejects a body that does not match the schema', async () => {
    const bodies = [
      {},
      { type: 'a.b' },
      { data: {} },
      { type: 42, data: {} },
      { type: '', data: {} },
      { type: 'Not.Lowercase', data: {} },
      { type: 'a.b', data: {}, extra: true },
    ];
    for (const [index, body] of bodies.entries()) {
      const response = await post(body, { 'idempotency-key': `k-schema-${String(index)}` });
      expect(response.statusCode, JSON.stringify(body)).toBe(400);
    }
  });

  it('rejects a body over the configured size', async () => {
    const response = await post(
      { type: 'a.b', data: { blob: 'x'.repeat(300_000) } },
      { 'idempotency-key': 'k-big' },
    );
    expect(response.statusCode).toBe(413);
    expect(response.headers['content-type']).toContain('application/problem+json');
  });

  it('answers a malformed json body with a problem document', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/events',
      headers: {
        authorization: `Bearer ${token}`,
        'idempotency-key': 'k-json',
        'content-type': 'application/json',
      },
      payload: '{not json',
    });
    expect(response.statusCode).toBe(400);
    expect(response.headers['content-type']).toContain('application/problem+json');
  });

  it('answers healthz without authentication', async () => {
    const response = await app.inject({ method: 'GET', url: '/healthz' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok' });
  });

  it('answers an unknown route with a problem document', async () => {
    const response = await app.inject({ method: 'GET', url: '/nope' });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ status: 404, title: 'Not Found' });
  });
});

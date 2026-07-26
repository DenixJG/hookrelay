import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createQueue } from 'steadyq';
import { createApiKey, loadConfig } from '@hookrelay/core';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { buildServer } from '../src/server.ts';
import { setupDatabase } from './helpers/db.ts';

describe('subscription routes', () => {
  const db = setupDatabase();
  const now = new Date('2026-07-26T10:00:00.000Z');
  let token = '';
  let otherToken = '';
  let app: FastifyInstance;

  beforeAll(async () => {
    await db.pool.query(
      `INSERT INTO hookrelay_tenants (id, name, created_at)
       VALUES ('t1', 'One', $1), ('t2', 'Two', $1)`,
      [now],
    );
    ({ token } = await createApiKey(db.pool, { tenantId: 't1', label: 'one', now }));
    ({ token: otherToken } = await createApiKey(db.pool, { tenantId: 't2', label: 'two', now }));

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

  function create(body: object | string, bearer = token): Promise<LightMyRequestResponse> {
    return app.inject({
      method: 'POST',
      url: '/v1/subscriptions',
      headers: { authorization: `Bearer ${bearer}` },
      payload: body,
    });
  }

  it('creates a subscription and returns the secret once', async () => {
    const response = await create({ url: 'https://a.example.com/hook', eventTypes: ['a.b'] });
    expect(response.statusCode).toBe(201);
    const body = response.json<{ id: string; secret: string; eventTypes: string[] }>();
    expect(body.secret.startsWith('whsec_')).toBe(true);
    expect(body.eventTypes).toEqual(['a.b']);
  });

  it('defaults to catching every event type', async () => {
    const response = await create({ url: 'https://b.example.com/hook' });
    expect(response.statusCode).toBe(201);
    expect(response.json<{ eventTypes: string[] }>().eventTypes).toEqual([]);
  });

  it('refuses a url that could never be delivered to', async () => {
    for (const url of ['http://a.example.com/x', 'file:///etc/passwd', 'nonsense', '']) {
      const response = await create({ url });
      expect(response.statusCode, url).toBeGreaterThanOrEqual(400);
      expect(response.headers['content-type']).toContain('application/problem+json');
    }
  });

  it('refuses unknown properties instead of dropping them', async () => {
    const response = await create({ url: 'https://c.example.com/hook', secret: 'whsec_mine' });
    expect(response.statusCode).toBe(400);
  });

  it('lists only the subscriptions of the calling tenant, without secrets', async () => {
    await create({ url: 'https://other.example.com/hook' }, otherToken);

    const mine = await app.inject({
      method: 'GET',
      url: '/v1/subscriptions',
      headers: { authorization: `Bearer ${token}` },
    });
    const body = mine.json<{ subscriptions: Array<{ url: string; secret?: string }> }>();
    expect(body.subscriptions.length).toBeGreaterThan(0);
    expect(body.subscriptions.every((s) => s.secret === undefined)).toBe(true);
    expect(body.subscriptions.every((s) => !s.url.includes('other'))).toBe(true);
  });

  it('requires an api key to list', async () => {
    const response = await app.inject({ method: 'GET', url: '/v1/subscriptions' });
    expect(response.statusCode).toBe(401);
  });
});

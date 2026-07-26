import { beforeAll, describe, expect, it } from 'vitest';
import {
  createSubscription,
  listSubscriptions,
  subscriptionsForEvent,
} from '../src/subscriptions.js';
import { setupDatabase } from './helpers/db.js';

describe('subscriptions', () => {
  const db = setupDatabase();
  const now = new Date('2026-07-26T10:00:00.000Z');

  beforeAll(async () => {
    await db.pool.query(
      `INSERT INTO hookrelay_tenants (id, name, created_at)
       VALUES ('t1', 'One', $1), ('t2', 'Two', $1)`,
      [now],
    );
  });

  it('creates a subscription with a generated secret and returns it once', async () => {
    const created = await createSubscription(db.pool, {
      tenantId: 't1',
      url: 'https://hooks.example.com/a',
      eventTypes: ['contact.created'],
      now,
    });

    expect(created.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(created.secret.startsWith('whsec_')).toBe(true);
    expect(created.status).toBe('active');
    expect(created.eventTypes).toEqual(['contact.created']);
  });

  it('refuses a url that could never be delivered to', async () => {
    for (const url of ['http://hooks.example.com/a', 'file:///etc/passwd', 'nonsense']) {
      await expect(
        createSubscription(db.pool, { tenantId: 't1', url, eventTypes: [], now }),
        url,
      ).rejects.toThrow();
    }
  });

  it('allows plain http only when the caller asks for it', async () => {
    const created = await createSubscription(db.pool, {
      tenantId: 't1',
      url: 'http://127.0.0.1:9999/hook',
      eventTypes: [],
      now,
      allowHttp: true,
    });
    expect(created.url).toBe('http://127.0.0.1:9999/hook');
  });

  it('never returns secrets when listing', async () => {
    const listed = await listSubscriptions(db.pool, 't1');
    expect(listed.length).toBeGreaterThan(0);
    for (const subscription of listed) {
      expect(subscription).not.toHaveProperty('secret');
    }
  });

  it('scopes listing to one tenant', async () => {
    await createSubscription(db.pool, {
      tenantId: 't2',
      url: 'https://hooks.example.com/other',
      eventTypes: [],
      now,
    });
    expect((await listSubscriptions(db.pool, 't1')).every((s) => s.tenantId === 't1')).toBe(true);
    expect((await listSubscriptions(db.pool, 't2')).every((s) => s.tenantId === 't2')).toBe(true);
  });

  it('matches an empty type filter against every event type', async () => {
    await createSubscription(db.pool, {
      tenantId: 't1',
      url: 'https://hooks.example.com/all',
      eventTypes: [],
      now,
    });
    const matched = await subscriptionsForEvent(db.pool, 't1', 'anything.at.all');
    expect(matched.some((s) => s.url === 'https://hooks.example.com/all')).toBe(true);
  });

  it('matches a type filter exactly, and not by prefix', async () => {
    await createSubscription(db.pool, {
      tenantId: 't1',
      url: 'https://hooks.example.com/exact',
      eventTypes: ['invoice.paid'],
      now,
    });
    const paid = await subscriptionsForEvent(db.pool, 't1', 'invoice.paid');
    const longer = await subscriptionsForEvent(db.pool, 't1', 'invoice.paid.late');
    expect(paid.some((s) => s.url === 'https://hooks.example.com/exact')).toBe(true);
    expect(longer.some((s) => s.url === 'https://hooks.example.com/exact')).toBe(false);
  });

  it('leaves out subscriptions that are not active', async () => {
    const paused = await createSubscription(db.pool, {
      tenantId: 't1',
      url: 'https://hooks.example.com/paused',
      eventTypes: [],
      now,
    });
    await db.pool.query(`UPDATE hookrelay_subscriptions SET status = 'paused' WHERE id = $1`, [
      paused.id,
    ]);
    const matched = await subscriptionsForEvent(db.pool, 't1', 'whatever');
    expect(matched.some((s) => s.id === paused.id)).toBe(false);
  });

  it('returns the secret to the worker, because it needs it to sign', async () => {
    const matched = await subscriptionsForEvent(db.pool, 't1', 'contact.created');
    expect(matched.length).toBeGreaterThan(0);
    expect(matched.every((s) => s.secret.startsWith('whsec_'))).toBe(true);
  });

  it('never leaks one tenant subscriptions into another tenant delivery list', async () => {
    const matched = await subscriptionsForEvent(db.pool, 't2', 'anything');
    expect(matched.every((s) => s.url.includes('other'))).toBe(true);
  });
});

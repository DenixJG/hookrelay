import { beforeAll, describe, expect, it } from 'vitest';
import {
  createDeliveries,
  ensureAttemptPartition,
  markDead,
  markDelivered,
  markFailed,
  recordAttempt,
} from '../src/deliveries.ts';
import {
  deliveryBacklog,
  deliveryLatency,
  subscriptionHealth,
  tableHealth,
} from '../src/metrics.ts';
import { createSubscription } from '../src/subscriptions.ts';
import { setupDatabase } from './helpers/db.ts';

describe('metrics', () => {
  const db = setupDatabase();
  const now = new Date('2026-07-26T10:00:00.000Z');
  const since = new Date(now.getTime() - 60 * 60 * 1000);
  let subscriptionId = '';

  async function makeDelivery(at = now): Promise<string> {
    const event = await db.pool.query<{ id: string }>(
      `INSERT INTO hookrelay_events (id, tenant_id, type, data, created_at)
       VALUES (gen_random_uuid(), 't1', 'a.b', '{}', $1) RETURNING id`,
      [at],
    );
    const created = await createDeliveries(db.pool, {
      tenantId: 't1',
      eventId: event.rows[0]!.id,
      subscriptionIds: [subscriptionId],
      now: at,
    });
    return created[0]!.id;
  }

  beforeAll(async () => {
    await db.pool.query(
      `INSERT INTO hookrelay_tenants (id, name, created_at) VALUES ('t1', 'One', $1)`,
      [now],
    );
    subscriptionId = (
      await createSubscription(db.pool, {
        tenantId: 't1',
        url: 'https://a.example.com/hook',
        eventTypes: [],
        now,
      })
    ).id;
    await ensureAttemptPartition(db.pool, now);
  });

  describe('subscriptionHealth', () => {
    it('reports the success rate over the window', async () => {
      for (let i = 0; i < 3; i += 1) {
        const id = await makeDelivery();
        await markDelivered(db.pool, { id, attempts: 1, status: 204, error: null, now });
      }
      const failed = await makeDelivery();
      await markFailed(db.pool, { id: failed, attempts: 1, status: 404, error: 'gone', now });

      const health = await subscriptionHealth(db.pool, { since });
      const mine = health.find((h) => h.subscriptionId === subscriptionId);
      expect(mine).toMatchObject({ delivered: 3, failed: 1, dead: 0 });
      expect(mine?.successRate).toBeCloseTo(0.75);
    });

    it('counts a dead delivery against the rate', async () => {
      const id = await makeDelivery();
      await markDead(db.pool, { id, attempts: 14, status: 500, error: 'boom', now });

      const health = await subscriptionHealth(db.pool, { since });
      expect(health.find((h) => h.subscriptionId === subscriptionId)?.dead).toBe(1);
    });

    it('leaves out anything older than the window', async () => {
      const health = await subscriptionHealth(db.pool, {
        since: new Date(now.getTime() + 60 * 1000),
      });
      expect(health).toEqual([]);
    });
  });

  describe('deliveryLatency', () => {
    it('reports percentiles computed by the database', async () => {
      const id = await makeDelivery();
      for (const [index, duration] of [5, 10, 20, 40, 900].entries()) {
        await recordAttempt(db.pool, {
          deliveryId: id,
          attempt: index + 1,
          status: 500,
          error: null,
          responseSnippet: null,
          durationMs: duration,
          attemptedAt: now,
        });
      }

      const latency = await deliveryLatency(db.pool, { since });
      expect(latency.samples).toBe(5);
      expect(latency.p50Ms).toBe(20);
      expect(latency.p99Ms).toBe(900);
    });

    it('reports nulls rather than zeroes when there is nothing to measure', async () => {
      const latency = await deliveryLatency(db.pool, {
        since: new Date(now.getTime() + 60 * 1000),
      });
      expect(latency).toEqual({ p50Ms: null, p95Ms: null, p99Ms: null, samples: 0 });
    });
  });

  describe('deliveryBacklog', () => {
    it('reports the age of the oldest delivery still waiting', async () => {
      const old = new Date(now.getTime() - 90 * 60 * 1000);
      await makeDelivery(old);

      const backlog = await deliveryBacklog(db.pool, { now });
      expect(backlog.pending).toBeGreaterThan(0);
      expect(backlog.oldestPendingAgeMs).toBe(90 * 60 * 1000);
    });

    it('reports a null age when nothing is waiting', async () => {
      await db.pool.query(`UPDATE hookrelay_deliveries SET state = 'delivered'`);
      const backlog = await deliveryBacklog(db.pool, { now });
      expect(backlog.pending).toBe(0);
      expect(backlog.oldestPendingAgeMs).toBeNull();
    });
  });

  describe('tableHealth', () => {
    it('reports dead tuples and the size of the hot table', async () => {
      const health = await tableHealth(db.pool, { table: 'steadyq_jobs', schema: db.schema });
      expect(health).not.toBeNull();
      expect(health!.totalBytes).toBeGreaterThan(0);
      expect(health!.deadTuples).toBeGreaterThanOrEqual(0);
    });

    it('returns null for a table that is not there', async () => {
      expect(await tableHealth(db.pool, { table: 'nope', schema: db.schema })).toBeNull();
    });
  });
});

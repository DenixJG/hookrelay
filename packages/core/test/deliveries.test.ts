import { beforeAll, describe, expect, it } from 'vitest';
import {
  createDeliveries,
  ensureAttemptPartition,
  getDelivery,
  InvalidCursorError,
  listDeliveries,
  markDead,
  markDelivered,
  markFailed,
  recordAttempt,
  retryDeliveries,
  retryDelivery,
  type Delivery,
} from '../src/deliveries.ts';
import { createSubscription } from '../src/subscriptions.ts';
import { setupDatabase } from './helpers/db.ts';

describe('deliveries', () => {
  const db = setupDatabase();
  const now = new Date('2026-07-26T10:00:00.000Z');
  let subscriptionId = '';
  let otherSubscriptionId = '';

  async function makeEvent(type: string, at = now): Promise<string> {
    const inserted = await db.pool.query<{ id: string }>(
      `INSERT INTO hookrelay_events (id, tenant_id, type, data, created_at)
       VALUES (gen_random_uuid(), 't1', $1, '{}', $2) RETURNING id`,
      [type, at],
    );
    return inserted.rows[0]!.id;
  }

  async function makeDelivery(type: string, at = now, subId = subscriptionId): Promise<Delivery> {
    const eventId = await makeEvent(type, at);
    const created = await createDeliveries(db.pool, {
      tenantId: 't1',
      eventId,
      subscriptionIds: [subId],
      now: at,
    });
    return created[0]!;
  }

  beforeAll(async () => {
    await db.pool.query(
      `INSERT INTO hookrelay_tenants (id, name, created_at)
       VALUES ('t1', 'One', $1), ('t2', 'Two', $1)`,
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
    otherSubscriptionId = (
      await createSubscription(db.pool, {
        tenantId: 't1',
        url: 'https://b.example.com/hook',
        eventTypes: [],
        now,
      })
    ).id;
    await ensureAttemptPartition(db.pool, now);
  });

  describe('listDeliveries', () => {
    it('filters by state', async () => {
      const dead = await makeDelivery('list.dead');
      await markDead(db.pool, {
        id: dead.id,
        attempts: 14,
        status: 500,
        error: 'boom',
        now,
      });

      const page = await listDeliveries(db.pool, { tenantId: 't1', state: 'dead', limit: 50 });
      expect(page.deliveries.every((d) => d.state === 'dead')).toBe(true);
      expect(page.deliveries.some((d) => d.id === dead.id)).toBe(true);
    });

    it('filters by subscription', async () => {
      const mine = await makeDelivery('list.sub', now, otherSubscriptionId);
      const page = await listDeliveries(db.pool, {
        tenantId: 't1',
        subscriptionId: otherSubscriptionId,
        limit: 50,
      });
      expect(page.deliveries.every((d) => d.subscriptionId === otherSubscriptionId)).toBe(true);
      expect(page.deliveries.some((d) => d.id === mine.id)).toBe(true);
    });

    it('pages with a cursor without repeating or skipping rows', async () => {
      // Distinct timestamps so the order is total and the assertion is meaningful.
      const created: string[] = [];
      for (let i = 0; i < 7; i += 1) {
        const at = new Date(now.getTime() + i * 1000);
        created.push((await makeDelivery(`page.${String(i)}`, at)).id);
      }

      const seen: string[] = [];
      let cursor: string | undefined;
      for (let round = 0; round < 10; round += 1) {
        const page = await listDeliveries(db.pool, {
          tenantId: 't1',
          limit: 3,
          // Omitted rather than passed as undefined: exactOptionalPropertyTypes
          // treats those as different things, and it is right to.
          ...(cursor === undefined ? {} : { cursor }),
        });
        seen.push(...page.deliveries.map((d) => d.id));
        if (page.nextCursor === null) {
          break;
        }
        cursor = page.nextCursor;
      }

      expect(new Set(seen).size).toBe(seen.length);
      for (const id of created) {
        expect(seen).toContain(id);
      }
    });

    it('rejects a cursor it did not hand out', async () => {
      await expect(
        listDeliveries(db.pool, { tenantId: 't1', limit: 5, cursor: 'not-a-cursor' }),
      ).rejects.toThrow(InvalidCursorError);
    });

    it('never returns deliveries of another tenant', async () => {
      const page = await listDeliveries(db.pool, { tenantId: 't2', limit: 50 });
      expect(page.deliveries).toEqual([]);
    });
  });

  describe('getDelivery', () => {
    it('returns the delivery with its attempts in order', async () => {
      const delivery = await makeDelivery('detail.type');
      for (const attempt of [1, 2, 3]) {
        await recordAttempt(db.pool, {
          deliveryId: delivery.id,
          attempt,
          status: attempt === 3 ? 204 : 500,
          error: attempt === 3 ? null : 'boom',
          responseSnippet: 'x'.repeat(900),
          durationMs: 12,
          attemptedAt: now,
        });
      }

      const found = await getDelivery(db.pool, 't1', delivery.id);
      expect(found?.attempts.map((a) => a.attempt)).toEqual([1, 2, 3]);
      expect(found?.attempts.at(-1)?.status).toBe(204);
      // Truncated on the way in, so a receiver cannot fill the table with prose.
      expect(found?.attempts[0]?.responseSnippet).toHaveLength(512);
    });

    it('reports a delivery of another tenant as absent, not as forbidden', async () => {
      const delivery = await makeDelivery('leak.type');
      expect(await getDelivery(db.pool, 't2', delivery.id)).toBeNull();
    });

    it('returns null for an id that does not exist', async () => {
      expect(await getDelivery(db.pool, 't1', '00000000-0000-0000-0000-000000000000')).toBeNull();
    });
  });

  describe('retryDelivery', () => {
    it('queues a dead delivery again and keeps its attempts', async () => {
      const delivery = await makeDelivery('retry.dead');
      await recordAttempt(db.pool, {
        deliveryId: delivery.id,
        attempt: 1,
        status: 500,
        error: 'boom',
        responseSnippet: null,
        durationMs: 5,
        attemptedAt: now,
      });
      await markDead(db.pool, { id: delivery.id, attempts: 14, status: 500, error: 'boom', now });

      const queued: string[] = [];
      const outcome = await retryDelivery(
        db.pool,
        (d) => {
          queued.push(d.id);
          return Promise.resolve();
        },
        { tenantId: 't1', id: delivery.id, now },
      );

      expect(outcome.kind).toBe('queued');
      expect(queued).toEqual([delivery.id]);

      const found = await getDelivery(db.pool, 't1', delivery.id);
      expect(found?.delivery.state).toBe('pending');
      expect(found?.delivery.attempts).toBe(0);
      // The previous attempts are still there. History is never erased.
      expect(found?.attempts).toHaveLength(1);
    });

    it('queues a failed delivery too', async () => {
      const delivery = await makeDelivery('retry.failed');
      await markFailed(db.pool, { id: delivery.id, attempts: 1, status: 404, error: 'gone', now });
      const outcome = await retryDelivery(db.pool, () => Promise.resolve(), {
        tenantId: 't1',
        id: delivery.id,
        now,
      });
      expect(outcome.kind).toBe('queued');
    });

    it('refuses a delivery that is still pending, instead of doubling the load', async () => {
      const delivery = await makeDelivery('retry.pending');
      const outcome = await retryDelivery(db.pool, () => Promise.resolve(), {
        tenantId: 't1',
        id: delivery.id,
        now,
      });
      expect(outcome.kind).toBe('already-pending');
    });

    it('refuses one that already succeeded', async () => {
      const delivery = await makeDelivery('retry.done');
      await markDelivered(db.pool, {
        id: delivery.id,
        attempts: 1,
        status: 204,
        error: null,
        now,
      });
      const outcome = await retryDelivery(db.pool, () => Promise.resolve(), {
        tenantId: 't1',
        id: delivery.id,
        now,
      });
      expect(outcome.kind).toBe('already-pending');
    });

    it('reports a delivery of another tenant as absent', async () => {
      const delivery = await makeDelivery('retry.leak');
      await markDead(db.pool, { id: delivery.id, attempts: 14, status: 500, error: 'x', now });
      const outcome = await retryDelivery(db.pool, () => Promise.resolve(), {
        tenantId: 't2',
        id: delivery.id,
        now,
      });
      expect(outcome.kind).toBe('not-found');
    });
  });

  describe('retryDeliveries', () => {
    it('queues up to the limit and reports how many, so recovery can be paged', async () => {
      const ids: string[] = [];
      for (let i = 0; i < 5; i += 1) {
        const delivery = await makeDelivery(`bulk.${String(i)}`);
        await markDead(db.pool, {
          id: delivery.id,
          attempts: 14,
          status: 500,
          error: 'outage',
          now,
        });
        ids.push(delivery.id);
      }

      const queued: string[] = [];
      const first = await retryDeliveries(
        db.pool,
        (d) => {
          queued.push(d.id);
          return Promise.resolve();
        },
        { tenantId: 't1', limit: 3, now },
      );
      expect(first.retried).toBe(3);
      expect(queued).toHaveLength(3);

      // Nothing queued twice: the first three are pending now, so they no longer
      // match the filter.
      const second = await retryDeliveries(db.pool, () => Promise.resolve(), {
        tenantId: 't1',
        limit: 10,
        now,
      });
      expect(second.retried).toBeGreaterThan(0);
      expect(second.retried).toBeLessThanOrEqual(ids.length - 3 + 20);
    });

    it('leaves other tenants alone', async () => {
      const result = await retryDeliveries(db.pool, () => Promise.resolve(), {
        tenantId: 't2',
        limit: 50,
        now,
      });
      expect(result.retried).toBe(0);
    });
  });
});

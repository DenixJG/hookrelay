import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { claimIdempotency, fingerprintOf } from '../src/idempotency.ts';
import { createSubscription } from '../src/subscriptions.ts';
import { createDeliveries, ensureAttemptPartition, recordAttempt } from '../src/deliveries.ts';
import {
  dropAttemptPartitionsBefore,
  IDEMPOTENCY_PURGE_BATCH,
  purgeIdempotencyBefore,
} from '../src/retention.ts';
import { setupDatabase } from './helpers/db.ts';

describe('retention', () => {
  const db = setupDatabase();

  beforeAll(async () => {
    await db.pool.query(
      `INSERT INTO hookrelay_tenants (id, name, created_at) VALUES ('tr', 'Retention', now())`,
    );
  });

  async function partitionNames(): Promise<string[]> {
    const { rows } = await db.pool.query<{ relname: string }>(
      `SELECT c.relname
         FROM pg_class c
         JOIN pg_inherits i ON i.inhrelid = c.oid
         JOIN pg_class p ON p.oid = i.inhparent
        WHERE p.relname = 'hookrelay_delivery_attempts'
        ORDER BY c.relname`,
    );
    return rows.map((r) => r.relname);
  }

  /** An attempt on a real delivery, since the table has a foreign key to honour. */
  async function attemptOn(day: Date): Promise<void> {
    const subscription = await createSubscription(db.pool, {
      tenantId: 'tr',
      url: `https://x.example.com/${day.toISOString()}`,
      eventTypes: ['r.type'],
      now: day,
    });
    const eventId = randomUUID();
    await db.pool.query(
      `INSERT INTO hookrelay_events (id, tenant_id, type, data, created_at)
       VALUES ($1, 'tr', 'r.type', '{}'::jsonb, $2)`,
      [eventId, day],
    );
    const [delivery] = await createDeliveries(db.pool, {
      tenantId: 'tr',
      eventId,
      subscriptionIds: [subscription.id],
      now: day,
    });

    await ensureAttemptPartition(db.pool, day);
    await recordAttempt(db.pool, {
      deliveryId: delivery!.id,
      attempt: 1,
      status: 200,
      error: null,
      responseSnippet: null,
      durationMs: 1,
      attemptedAt: day,
    });
  }

  describe('attempt partitions', () => {
    it('drops days that are wholly behind the cutoff', async () => {
      await attemptOn(new Date('2026-03-01T12:00:00.000Z'));
      await attemptOn(new Date('2026-03-02T12:00:00.000Z'));
      expect(await partitionNames()).toEqual(
        expect.arrayContaining([
          'hookrelay_delivery_attempts_2026_03_01',
          'hookrelay_delivery_attempts_2026_03_02',
        ]),
      );

      const dropped = await dropAttemptPartitionsBefore(db.pool, new Date('2026-03-02T00:00:00Z'));
      expect(dropped).toContain('hookrelay_delivery_attempts_2026_03_01');
      expect(dropped).not.toContain('hookrelay_delivery_attempts_2026_03_02');
    });

    it('keeps the day the cutoff falls inside', async () => {
      // The dangerous mistake. Comparing the partition's start against the cutoff would drop a
      // partition still holding rows on the near side of it.
      await attemptOn(new Date('2026-04-10T01:00:00.000Z'));

      const dropped = await dropAttemptPartitionsBefore(db.pool, new Date('2026-04-10T23:00:00Z'));
      expect(dropped).not.toContain('hookrelay_delivery_attempts_2026_04_10');
      expect(await partitionNames()).toContain('hookrelay_delivery_attempts_2026_04_10');
    });

    it('leaves a partition it did not name alone', async () => {
      await db.pool.query(
        `CREATE TABLE hookrelay_delivery_attempts_manual
           PARTITION OF hookrelay_delivery_attempts
           FOR VALUES FROM ('2020-01-01T00:00:00Z') TO ('2020-01-02T00:00:00Z')`,
      );

      const dropped = await dropAttemptPartitionsBefore(db.pool, new Date('2030-01-01T00:00:00Z'));
      expect(dropped).not.toContain('hookrelay_delivery_attempts_manual');
      expect(await partitionNames()).toContain('hookrelay_delivery_attempts_manual');
    });

    it('reports nothing when there is nothing old enough', async () => {
      const dropped = await dropAttemptPartitionsBefore(db.pool, new Date('2000-01-01T00:00:00Z'));
      expect(dropped).toEqual([]);
    });
  });

  describe('idempotency records', () => {
    async function keyAt(key: string, at: Date): Promise<void> {
      await claimIdempotency(db.pool, {
        tenantId: 'tr',
        key,
        fingerprint: fingerprintOf('{}'),
        now: at,
        takeoverAfterMs: 60_000,
      });
    }

    async function remaining(): Promise<string[]> {
      const { rows } = await db.pool.query<{ key: string }>(
        `SELECT key FROM hookrelay_idempotency WHERE tenant_id = 'tr' ORDER BY key`,
      );
      return rows.map((r) => r.key);
    }

    it('removes records older than the cutoff and keeps the rest', async () => {
      await keyAt('old-1', new Date('2026-01-01T00:00:00Z'));
      await keyAt('old-2', new Date('2026-01-02T00:00:00Z'));
      await keyAt('fresh', new Date('2026-06-01T00:00:00Z'));

      const purged = await purgeIdempotencyBefore(db.pool, new Date('2026-02-01T00:00:00Z'));
      expect(purged).toBe(2);
      expect(await remaining()).toEqual(['fresh']);
    });

    it('stops at the batch size so the caller owns the loop', async () => {
      for (let i = 0; i < 5; i += 1) {
        await keyAt(`batch-${String(i)}`, new Date('2025-01-01T00:00:00Z'));
      }

      // One short transaction per call is the point. A loop inside the function would be one
      // long transaction, which is the thing this design refuses to do anywhere.
      expect(await purgeIdempotencyBefore(db.pool, new Date('2025-06-01T00:00:00Z'), 2)).toBe(2);
      expect(await purgeIdempotencyBefore(db.pool, new Date('2025-06-01T00:00:00Z'), 2)).toBe(2);
      expect(await purgeIdempotencyBefore(db.pool, new Date('2025-06-01T00:00:00Z'), 2)).toBe(1);
      expect(await purgeIdempotencyBefore(db.pool, new Date('2025-06-01T00:00:00Z'), 2)).toBe(0);
    });

    it('purges an orphaned in-flight record too', async () => {
      // A request that died leaves one of these. The ingest path takes them over on a much
      // shorter timescale, so anything this old is debris.
      await keyAt('orphan', new Date('2024-01-01T00:00:00Z'));
      const { rows } = await db.pool.query<{ state: string }>(
        `SELECT state FROM hookrelay_idempotency WHERE tenant_id = 'tr' AND key = 'orphan'`,
      );
      expect(rows[0]?.state).toBe('in_flight');

      expect(await purgeIdempotencyBefore(db.pool, new Date('2024-06-01T00:00:00Z'))).toBe(1);
    });

    it('defaults to a bounded batch rather than everything', () => {
      expect(IDEMPOTENCY_PURGE_BATCH).toBeGreaterThan(0);
      expect(IDEMPOTENCY_PURGE_BATCH).toBeLessThanOrEqual(10_000);
    });
  });
});

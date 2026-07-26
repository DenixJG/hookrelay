import { describe, expect, it } from 'vitest';
import { createQueue } from '../src/index.ts';
import { setupDatabase } from './helpers/db.ts';

describe('ack', () => {
  const db = setupDatabase();
  const clock = new Date('2026-07-25T10:00:00.000Z');

  function queue(onComplete: 'archive' | 'delete' = 'archive') {
    return createQueue({ pool: db.pool, schema: db.schema, now: () => clock, onComplete });
  }

  it('removes the job from the hot table and archives the outcome', async () => {
    const q = queue();
    await q.enqueue('acks', { n: 1 });
    const batch = await q.claim('acks', { limit: 1, leaseMs: 30_000, workerId: 'a' });
    const job = batch[0];
    expect(job).toBeDefined();

    expect(await q.ack(job!)).toBe(true);

    const left = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ${db.schema}.steadyq_jobs WHERE queue = 'acks'`,
    );
    expect(left.rows[0]?.n).toBe(0);

    const history = await db.pool.query(
      `SELECT job_id, queue, outcome, attempts, finished_at, last_error
       FROM ${db.schema}.steadyq_history WHERE queue = 'acks'`,
    );
    expect(history.rows[0]).toEqual({
      job_id: job!.id,
      queue: 'acks',
      outcome: 'completed',
      attempts: 1,
      finished_at: clock,
      last_error: null,
    });
  });

  it('creates the day partition on the first finish, with nothing scheduled', async () => {
    // The partition for this day was created by the test above, so use a
    // different day to prove the lazy creation path on its own.
    const otherDay = new Date('2026-08-14T09:00:00.000Z');
    const q = createQueue({ pool: db.pool, schema: db.schema, now: () => otherDay });

    const before = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM information_schema.tables
       WHERE table_schema = $1 AND table_name = 'steadyq_history_2026_08_14'`,
      [db.schema],
    );
    expect(before.rows[0]?.n).toBe(0);

    await q.enqueue('lazy', {});
    const batch = await q.claim('lazy', { limit: 1, leaseMs: 30_000, workerId: 'a' });
    expect(await q.ack(batch[0]!)).toBe(true);

    const after = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM information_schema.tables
       WHERE table_schema = $1 AND table_name = 'steadyq_history_2026_08_14'`,
      [db.schema],
    );
    expect(after.rows[0]?.n).toBe(1);
  });

  it('skips the history write when onComplete is delete', async () => {
    const q = queue('delete');
    await q.enqueue('nohistory', {});
    const batch = await q.claim('nohistory', { limit: 1, leaseMs: 30_000, workerId: 'a' });
    expect(await q.ack(batch[0]!)).toBe(true);

    const history = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ${db.schema}.steadyq_history WHERE queue = 'nohistory'`,
    );
    expect(history.rows[0]?.n).toBe(0);

    const left = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ${db.schema}.steadyq_jobs WHERE queue = 'nohistory'`,
    );
    expect(left.rows[0]?.n).toBe(0);
  });

  it('refuses to ack once the lease has been taken over, and leaves the job alone', async () => {
    // The fence. Worker a stalls past its lease, b reclaims, then a wakes up
    // and tries to ack work that is no longer its own.
    let moving = new Date('2026-07-25T10:00:00.000Z');
    const q = createQueue({ pool: db.pool, schema: db.schema, now: () => moving });
    await q.enqueue('fenced', {});

    const staleBatch = await q.claim('fenced', { limit: 1, leaseMs: 1000, workerId: 'a' });
    moving = new Date('2026-07-25T10:00:02.000Z');
    const freshBatch = await q.claim('fenced', { limit: 1, leaseMs: 30_000, workerId: 'b' });
    expect(freshBatch[0]?.id).toBe(staleBatch[0]?.id);

    expect(await q.ack(staleBatch[0]!)).toBe(false);

    // b still owns a live job, so a's late ack must not have deleted it.
    const left = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ${db.schema}.steadyq_jobs WHERE queue = 'fenced'`,
    );
    expect(left.rows[0]?.n).toBe(1);

    // And nothing was archived for the lost ack.
    const history = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ${db.schema}.steadyq_history WHERE queue = 'fenced'`,
    );
    expect(history.rows[0]?.n).toBe(0);

    expect(await q.ack(freshBatch[0]!)).toBe(true);
  });
});

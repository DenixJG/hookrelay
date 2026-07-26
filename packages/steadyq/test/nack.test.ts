import { describe, expect, it } from 'vitest';
import { createQueue } from '../src/index.ts';
import { setupDatabase } from './helpers/db.ts';

describe('nack and fail', () => {
  const db = setupDatabase();

  function queue(now: () => Date) {
    return createQueue({ pool: db.pool, schema: db.schema, now });
  }

  it('reschedules the job for retryAt and clears the lease', async () => {
    const clock = new Date('2026-07-25T10:00:00.000Z');
    const q = queue(() => clock);
    await q.enqueue('retries', {});
    const batch = await q.claim('retries', { limit: 1, leaseMs: 30_000, workerId: 'a' });

    const retryAt = new Date('2026-07-25T10:05:00.000Z');
    expect(await q.nack(batch[0]!, { retryAt, error: 'connect ETIMEDOUT' })).toBe('retried');

    const row = await db.pool.query<{
      available_at: Date;
      leased_by: string | null;
      leased_at: Date | null;
      attempt: number;
    }>(
      `SELECT available_at, leased_by, leased_at, attempt
       FROM ${db.schema}.steadyq_jobs WHERE id = $1`,
      [batch[0]!.id],
    );
    expect(row.rows[0]).toEqual({
      available_at: retryAt,
      leased_by: null,
      leased_at: null,
      attempt: 1,
    });
  });

  it('makes the rescheduled job claimable again once retryAt passes', async () => {
    let clock = new Date('2026-07-25T10:00:00.000Z');
    const q = queue(() => clock);
    await q.enqueue('again', {});
    const first = await q.claim('again', { limit: 1, leaseMs: 30_000, workerId: 'a' });
    await q.nack(first[0]!, { retryAt: new Date('2026-07-25T10:05:00.000Z') });

    clock = new Date('2026-07-25T10:04:59.000Z');
    expect(await q.claim('again', { limit: 1, leaseMs: 30_000, workerId: 'b' })).toHaveLength(0);

    clock = new Date('2026-07-25T10:05:01.000Z');
    const second = await q.claim('again', { limit: 1, leaseMs: 30_000, workerId: 'b' });
    expect(second).toHaveLength(1);
    expect(second[0]?.attempt).toBe(2);
  });

  it('sends the job to history as failed once attempts run out', async () => {
    const clock = new Date('2026-07-25T10:00:00.000Z');
    const q = queue(() => clock);
    await q.enqueue('exhausted', {}, { maxAttempts: 1 });
    const batch = await q.claim('exhausted', { limit: 1, leaseMs: 30_000, workerId: 'a' });
    expect(batch[0]?.attempt).toBe(1);

    expect(
      await q.nack(batch[0]!, { retryAt: new Date('2026-07-25T10:05:00.000Z'), error: 'boom' }),
    ).toBe('failed');

    const left = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ${db.schema}.steadyq_jobs WHERE queue = 'exhausted'`,
    );
    expect(left.rows[0]?.n).toBe(0);

    const history = await db.pool.query<{ outcome: string; last_error: string; attempts: number }>(
      `SELECT outcome, last_error, attempts FROM ${db.schema}.steadyq_history
       WHERE queue = 'exhausted'`,
    );
    expect(history.rows[0]).toEqual({ outcome: 'failed', last_error: 'boom', attempts: 1 });
  });

  it('reports lease-lost instead of rescheduling a job owned by someone else', async () => {
    let moving = new Date('2026-07-25T10:00:00.000Z');
    const q = queue(() => moving);
    await q.enqueue('stolen', {});
    const stale = await q.claim('stolen', { limit: 1, leaseMs: 1000, workerId: 'a' });

    moving = new Date('2026-07-25T10:00:02.000Z');
    await q.claim('stolen', { limit: 1, leaseMs: 30_000, workerId: 'b' });

    expect(await q.nack(stale[0]!, { retryAt: new Date('2026-07-25T11:00:00.000Z') })).toBe(
      'lease-lost',
    );

    // b's lease is intact.
    const row = await db.pool.query<{ leased_by: string; available_at: Date }>(
      `SELECT leased_by, available_at FROM ${db.schema}.steadyq_jobs WHERE id = $1`,
      [stale[0]!.id],
    );
    expect(row.rows[0]?.leased_by).toBe('b');
    expect(row.rows[0]?.available_at).toEqual(new Date('2026-07-25T10:00:32.000Z'));
  });

  it('fail retires the job immediately whatever the attempt count says', async () => {
    const clock = new Date('2026-07-25T10:00:00.000Z');
    const q = queue(() => clock);
    await q.enqueue('permanent', {}, { maxAttempts: 14 });
    const batch = await q.claim('permanent', { limit: 1, leaseMs: 30_000, workerId: 'a' });

    expect(await q.fail(batch[0]!, { reason: 'HTTP 404' })).toBe(true);

    const history = await db.pool.query<{ outcome: string; last_error: string; attempts: number }>(
      `SELECT outcome, last_error, attempts FROM ${db.schema}.steadyq_history
       WHERE queue = 'permanent'`,
    );
    expect(history.rows[0]).toEqual({ outcome: 'failed', last_error: 'HTTP 404', attempts: 1 });
  });

  it('fail records no reason when none is given, and refuses a lost lease', async () => {
    let moving = new Date('2026-07-25T10:00:00.000Z');
    const q = queue(() => moving);

    await q.enqueue('noreason', {});
    const plain = await q.claim('noreason', { limit: 1, leaseMs: 30_000, workerId: 'a' });
    expect(await q.fail(plain[0]!)).toBe(true);
    const history = await db.pool.query<{ last_error: string | null }>(
      `SELECT last_error FROM ${db.schema}.steadyq_history WHERE queue = 'noreason'`,
    );
    expect(history.rows[0]?.last_error).toBeNull();

    await q.enqueue('lostfail', {});
    const stale = await q.claim('lostfail', { limit: 1, leaseMs: 1000, workerId: 'a' });
    moving = new Date('2026-07-25T10:00:02.000Z');
    await q.claim('lostfail', { limit: 1, leaseMs: 30_000, workerId: 'b' });
    expect(await q.fail(stale[0]!, { reason: 'too late' })).toBe(false);
  });
});

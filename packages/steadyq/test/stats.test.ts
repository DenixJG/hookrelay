import { describe, expect, it } from 'vitest';
import { createQueue } from '../src/index.ts';
import { setupDatabase } from './helpers/db.ts';

describe('stats', () => {
  const db = setupDatabase();

  it('separates ready from leased and reports the oldest enqueue time', async () => {
    let clock = new Date('2026-07-25T10:00:00.000Z');
    const q = createQueue({ pool: db.pool, schema: db.schema, now: () => clock });

    await q.enqueue('metrics', { n: 1 });
    clock = new Date('2026-07-25T10:00:05.000Z');
    await q.enqueue('metrics', { n: 2 });
    await q.enqueue('metrics', { n: 3 }, { availableAt: new Date('2026-07-25T12:00:00.000Z') });

    expect(await q.stats('metrics')).toEqual({
      ready: 2,
      leased: 0,
      oldestEnqueuedAt: new Date('2026-07-25T10:00:00.000Z'),
    });

    await q.claim('metrics', { limit: 1, leaseMs: 30_000, workerId: 'a' });
    const afterClaim = await q.stats('metrics');
    expect(afterClaim.ready).toBe(1);
    expect(afterClaim.leased).toBe(1);
  });

  it('counts a job scheduled for the future as neither ready nor leased', async () => {
    const clock = new Date('2026-07-25T10:00:00.000Z');
    const q = createQueue({ pool: db.pool, schema: db.schema, now: () => clock });
    await q.enqueue('future', {}, { availableAt: new Date('2026-07-25T12:00:00.000Z') });

    expect(await q.stats('future')).toEqual({
      ready: 0,
      leased: 0,
      oldestEnqueuedAt: clock,
    });
  });

  it('shows the job as ready again after the lease expires', async () => {
    let clock = new Date('2026-07-25T10:00:00.000Z');
    const q = createQueue({ pool: db.pool, schema: db.schema, now: () => clock });
    await q.enqueue('expiring', {});
    await q.claim('expiring', { limit: 1, leaseMs: 30_000, workerId: 'a' });

    clock = new Date('2026-07-25T10:00:31.000Z');
    const seen = await q.stats('expiring');
    expect(seen.ready).toBe(1);
    expect(seen.leased).toBe(0);
  });

  it('reports zeroes and a null timestamp for an empty queue', async () => {
    const q = createQueue({ pool: db.pool, schema: db.schema, now: () => new Date() });
    expect(await q.stats('nothing-here')).toEqual({
      ready: 0,
      leased: 0,
      oldestEnqueuedAt: null,
    });
  });

  it('only counts the requested queue', async () => {
    const clock = new Date('2026-07-25T10:00:00.000Z');
    const q = createQueue({ pool: db.pool, schema: db.schema, now: () => clock });
    await q.enqueue('mine', {});
    await q.enqueue('yours', {});
    await q.enqueue('yours', {});

    expect((await q.stats('mine')).ready).toBe(1);
    expect((await q.stats('yours')).ready).toBe(2);
  });
});

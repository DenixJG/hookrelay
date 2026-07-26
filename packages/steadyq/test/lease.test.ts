import { describe, expect, it } from 'vitest';
import { createQueue } from '../src/index.ts';
import { setupDatabase } from './helpers/db.ts';

describe('extendLease', () => {
  const db = setupDatabase();

  it('pushes the deadline out and returns a job whose fence still works', async () => {
    let clock = new Date('2026-07-25T10:00:00.000Z');
    const q = createQueue({ pool: db.pool, schema: db.schema, now: () => clock });
    await q.enqueue('slow', {});
    const batch = await q.claim('slow', { limit: 1, leaseMs: 30_000, workerId: 'a' });

    clock = new Date('2026-07-25T10:00:20.000Z');
    const extended = await q.extendLease(batch[0]!, 60_000);
    expect(extended?.availableAt).toEqual(new Date('2026-07-25T10:01:20.000Z'));
    expect(extended?.id).toBe(batch[0]!.id);
    expect(extended?.attempt).toBe(1);

    // The old handle is stale now, the new one still owns the job.
    expect(await q.ack(batch[0]!)).toBe(false);
    expect(await q.ack(extended!)).toBe(true);
  });

  it('keeps the job unclaimable through the extended window', async () => {
    let clock = new Date('2026-07-25T10:00:00.000Z');
    const q = createQueue({ pool: db.pool, schema: db.schema, now: () => clock });
    await q.enqueue('window', {});
    const batch = await q.claim('window', { limit: 1, leaseMs: 10_000, workerId: 'a' });

    clock = new Date('2026-07-25T10:00:05.000Z');
    await q.extendLease(batch[0]!, 60_000);

    // Past the original 10 s lease, still inside the extended one.
    clock = new Date('2026-07-25T10:00:30.000Z');
    expect(await q.claim('window', { limit: 1, leaseMs: 10_000, workerId: 'b' })).toHaveLength(0);

    clock = new Date('2026-07-25T10:01:06.000Z');
    expect(await q.claim('window', { limit: 1, leaseMs: 10_000, workerId: 'b' })).toHaveLength(1);
  });

  it('returns null when the lease is already gone', async () => {
    let clock = new Date('2026-07-25T10:00:00.000Z');
    const q = createQueue({ pool: db.pool, schema: db.schema, now: () => clock });
    await q.enqueue('lost', {});
    const stale = await q.claim('lost', { limit: 1, leaseMs: 1000, workerId: 'a' });

    clock = new Date('2026-07-25T10:00:02.000Z');
    await q.claim('lost', { limit: 1, leaseMs: 30_000, workerId: 'b' });

    expect(await q.extendLease(stale[0]!, 60_000)).toBeNull();
  });

  it('rejects an extension that is not a positive duration', async () => {
    const clock = new Date('2026-07-25T10:00:00.000Z');
    const q = createQueue({ pool: db.pool, schema: db.schema, now: () => clock });
    await q.enqueue('bad', {});
    const batch = await q.claim('bad', { limit: 1, leaseMs: 30_000, workerId: 'a' });

    await expect(q.extendLease(batch[0]!, 0)).rejects.toThrow(/positive/i);
    await expect(q.extendLease(batch[0]!, -5)).rejects.toThrow(/positive/i);
  });
});

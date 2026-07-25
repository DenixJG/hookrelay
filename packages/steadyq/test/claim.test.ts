import { describe, expect, it } from 'vitest';
import { createQueue } from '../src/index.js';
import type { Job } from '../src/index.js';
import { setupDatabase } from './helpers/db.js';

describe('claim', () => {
  const db = setupDatabase();

  function queue(now: () => Date) {
    return createQueue({ pool: db.pool, schema: db.schema, now });
  }

  it('never hands the same job to two workers', async () => {
    // The headline guarantee. 8 concurrent workers draining 200 jobs in
    // overlapping batches must produce 200 distinct ids and nothing else.
    const q = queue(() => new Date());
    const total = 200;
    const workers = 8;

    for (let i = 0; i < total; i += 1) {
      await q.enqueue('exclusive', { i });
    }

    const claimed: string[] = [];
    await Promise.all(
      Array.from({ length: workers }, async (_unused, w) => {
        for (;;) {
          const batch = await q.claim('exclusive', {
            limit: 7,
            leaseMs: 60_000,
            workerId: `w${String(w)}`,
          });
          if (batch.length === 0) {
            return;
          }
          claimed.push(...batch.map((job) => job.id));
        }
      }),
    );

    expect(claimed).toHaveLength(total);
    expect(new Set(claimed).size).toBe(total);
  });

  it('leaves a claimed job alone until its lease expires', async () => {
    let clock = new Date('2026-07-25T10:00:00.000Z');
    const q = queue(() => clock);
    await q.enqueue('leases', {});

    const first = await q.claim('leases', { limit: 10, leaseMs: 30_000, workerId: 'a' });
    expect(first).toHaveLength(1);

    // Still inside the lease.
    clock = new Date('2026-07-25T10:00:29.000Z');
    expect(await q.claim('leases', { limit: 10, leaseMs: 30_000, workerId: 'b' })).toHaveLength(0);

    // Lease gone. No reaper process was involved.
    clock = new Date('2026-07-25T10:00:31.000Z');
    const second = await q.claim('leases', { limit: 10, leaseMs: 30_000, workerId: 'b' });
    expect(second).toHaveLength(1);
    expect(second[0]?.id).toBe(first[0]?.id);
  });

  it('increments attempt on every claim and stamps the worker', async () => {
    let clock = new Date('2026-07-25T10:00:00.000Z');
    const q = queue(() => clock);
    await q.enqueue('attempts', {});

    const first = await q.claim('attempts', { limit: 1, leaseMs: 1000, workerId: 'a' });
    expect(first[0]?.attempt).toBe(1);
    expect(first[0]?.leasedBy).toBe('a');
    expect(first[0]?.leasedAt).toEqual(clock);

    clock = new Date('2026-07-25T10:00:02.000Z');
    const second = await q.claim('attempts', { limit: 1, leaseMs: 1000, workerId: 'b' });
    expect(second[0]?.attempt).toBe(2);
  });

  it('sets availableAt to the lease deadline so it can act as a fence', async () => {
    const clock = new Date('2026-07-25T10:00:00.000Z');
    const q = queue(() => clock);
    await q.enqueue('fence', {});

    const batch = await q.claim('fence', { limit: 1, leaseMs: 30_000, workerId: 'a' });
    expect(batch[0]?.availableAt).toEqual(new Date('2026-07-25T10:00:30.000Z'));
  });

  it('does not claim jobs scheduled for the future, and returns oldest first', async () => {
    const clock = new Date('2026-07-25T10:00:00.000Z');
    const q = queue(() => clock);
    const soon = await q.enqueue('ordering', { when: 'now' });
    await q.enqueue(
      'ordering',
      { when: 'later' },
      { availableAt: new Date('2026-07-25T11:00:00.000Z') },
    );

    const batch: Job[] = await q.claim('ordering', { limit: 10, leaseMs: 1000, workerId: 'a' });
    expect(batch.map((job) => job.id)).toEqual([soon.id]);
  });

  it('only claims from the requested queue', async () => {
    const clock = new Date('2026-07-25T10:00:00.000Z');
    const q = queue(() => clock);
    await q.enqueue('one', {});
    await q.enqueue('two', {});

    const batch = await q.claim('one', { limit: 10, leaseMs: 1000, workerId: 'a' });
    expect(batch).toHaveLength(1);
    expect(batch[0]?.queue).toBe('one');
  });

  it('rejects a limit or a lease that makes no sense', async () => {
    const q = queue(() => new Date());
    await expect(q.claim('bad', { limit: 0, leaseMs: 1000, workerId: 'a' })).rejects.toThrow(
      /limit/i,
    );
    await expect(q.claim('bad', { limit: 1, leaseMs: 0, workerId: 'a' })).rejects.toThrow(
      /leaseMs/i,
    );
  });
});

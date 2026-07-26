import { describe, expect, it } from 'vitest';
import { createQueue } from '../src/index.ts';
import { setupDatabase } from './helpers/db.ts';

describe('ordered claiming', () => {
  const db = setupDatabase();

  function queue() {
    return createQueue({ pool: db.pool, schema: db.schema, now: () => new Date() });
  }

  it('never has two jobs of the same partition in flight at once', async () => {
    // The guarantee, checked where it lives. Instrumenting the workers and reading
    // the order of their log lines does not work: the in flight window ends when
    // the ack commits, so another worker can legitimately start before the first
    // one gets to write its own end line. That produces start, start in the log
    // with no overlap in the database.
    //
    // So after every claim this asks Postgres directly whether any partition holds
    // more than one leased job. That is the invariant, stated in the only place
    // that can answer it.
    const q = queue();
    const partitions = ['p0', 'p1', 'p2', 'p3'];
    const perPartition = 5;
    const total = partitions.length * perPartition;
    const enqueued: Record<string, string[]> = {};

    for (const partition of partitions) {
      enqueued[partition] = [];
      for (let i = 0; i < perPartition; i += 1) {
        const { id } = await q.enqueue('ordered', { partition, i }, { partitionKey: partition });
        enqueued[partition].push(id);
      }
    }

    async function violations(): Promise<Array<{ partition_key: string; n: number }>> {
      const found = await db.pool.query<{ partition_key: string; n: number }>(
        `SELECT partition_key, count(*)::int AS n
           FROM ${db.schema}.steadyq_jobs
          WHERE queue = 'ordered' AND leased_by IS NOT NULL AND available_at > now()
          GROUP BY partition_key HAVING count(*) > 1`,
      );
      return found.rows;
    }

    const overlaps: Array<{ partition_key: string; n: number }> = [];
    const claimedOrder: Record<string, string[]> = { p0: [], p1: [], p2: [], p3: [] };
    let done = 0;
    let spins = 0;

    await Promise.all(
      Array.from({ length: 6 }, async (_unused, w) => {
        while (done < total) {
          spins += 1;
          if (spins > 5000) {
            throw new Error('workers span without draining the queue');
          }
          const batch = await q.claim('ordered', {
            limit: 3,
            leaseMs: 60_000,
            workerId: `w${String(w)}`,
            ordered: true,
          });
          if (batch.length === 0) {
            await new Promise((resolve) => setImmediate(resolve));
            continue;
          }

          overlaps.push(...(await violations()));

          for (const job of batch) {
            claimedOrder[job.partitionKey!]!.push(job.id);
            // Hold the job across a turn of the event loop, so any window where
            // the invariant could break is actually open for a while.
            await new Promise((resolve) => setImmediate(resolve));
            await q.ack(job);
            done += 1;
          }
        }
      }),
    );

    expect(done).toBe(total);
    expect(overlaps).toEqual([]);

    for (const partition of partitions) {
      // Claims of one partition are serialised by the guarantee, so the order they
      // were handed out in has to be the order they were queued in.
      expect(claimedOrder[partition], partition).toEqual(enqueued[partition]);
    }
  });

  it('returns at most one job per partition, so a batch can be shorter than the limit', async () => {
    const q = queue();
    for (const partition of ['a', 'b', 'c']) {
      for (let i = 0; i < 4; i += 1) {
        await q.enqueue('short', { i }, { partitionKey: partition });
      }
    }

    const batch = await q.claim('short', {
      limit: 10,
      leaseMs: 60_000,
      workerId: 'w',
      ordered: true,
    });
    expect(batch).toHaveLength(3);
    expect(new Set(batch.map((job) => job.partitionKey)).size).toBe(3);
  });

  it('skips a partition that already has a job in flight, even across claims', async () => {
    // The advisory lock is released when the claim statement commits, so the
    // durable part of the guarantee has to be a condition on the data.
    const q = queue();
    await q.enqueue('inflight', { n: 1 }, { partitionKey: 'solo' });
    await q.enqueue('inflight', { n: 2 }, { partitionKey: 'solo' });

    const first = await q.claim('inflight', {
      limit: 10,
      leaseMs: 60_000,
      workerId: 'a',
      ordered: true,
    });
    expect(first).toHaveLength(1);

    const second = await q.claim('inflight', {
      limit: 10,
      leaseMs: 60_000,
      workerId: 'b',
      ordered: true,
    });
    expect(second).toHaveLength(0);

    await q.ack(first[0]!);
    const third = await q.claim('inflight', {
      limit: 10,
      leaseMs: 60_000,
      workerId: 'b',
      ordered: true,
    });
    expect(third).toHaveLength(1);
  });

  it('does not group jobs that carry no partition key', async () => {
    const q = queue();
    for (let i = 0; i < 5; i += 1) {
      await q.enqueue('nopartition', { i });
    }
    const batch = await q.claim('nopartition', {
      limit: 10,
      leaseMs: 60_000,
      workerId: 'w',
      ordered: true,
    });
    expect(batch).toHaveLength(5);
  });

  it('leaves unordered claiming exactly as it was', async () => {
    const q = queue();
    for (let i = 0; i < 4; i += 1) {
      await q.enqueue('unordered', { i }, { partitionKey: 'same' });
    }
    const batch = await q.claim('unordered', { limit: 10, leaseMs: 60_000, workerId: 'w' });
    expect(batch).toHaveLength(4);
  });

  it('mixes partitioned and unpartitioned jobs in one ordered batch', async () => {
    const q = queue();
    await q.enqueue('mixed', { n: 1 }, { partitionKey: 'x' });
    await q.enqueue('mixed', { n: 2 }, { partitionKey: 'x' });
    await q.enqueue('mixed', { n: 3 });
    await q.enqueue('mixed', { n: 4 });

    const batch = await q.claim('mixed', {
      limit: 10,
      leaseMs: 60_000,
      workerId: 'w',
      ordered: true,
    });
    // One from partition x, plus both of the unpartitioned ones.
    expect(batch).toHaveLength(3);
    expect(batch.filter((job) => job.partitionKey === 'x')).toHaveLength(1);
  });
});

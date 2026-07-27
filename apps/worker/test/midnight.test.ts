import { createSubscription, ingestEvent, type Deliverer } from '@hookrelay/core';
import { createQueue } from 'steadyq';
import { beforeAll, describe, expect, it } from 'vitest';
import { runOnce, type WorkerDeps } from '../src/loop.ts';
import { setupDatabase } from './helpers/db.ts';

/**
 * A tick that starts before midnight and finishes after it.
 *
 * `runOnce` creates the day's attempt partition once, from the clock as it reads at the top of
 * the tick. The timestamp that actually gets inserted is read per job, after the delivery has
 * come back. With a batch of 20, a concurrency of 4 and a ten second timeout, a tick can span
 * the best part of a minute, so any tick starting in the last minute of a day can insert into a
 * partition nobody created.
 *
 * The delivery has already happened by then. Losing the confirmation transaction means the lease
 * expires and the receiver gets it again, so the symptom is duplicate deliveries once a night.
 */
describe('a tick that crosses midnight', () => {
  const db = setupDatabase();
  const beforeMidnight = new Date('2026-08-01T23:59:55.000Z');
  const afterMidnight = new Date('2026-08-02T00:00:05.000Z');
  const tick = { limit: 10, leaseMs: 30_000, workerId: 'w-midnight' };

  beforeAll(async () => {
    await db.pool.query(
      `INSERT INTO hookrelay_tenants (id, name, created_at) VALUES ('tm', 'Midnight', $1)`,
      [beforeMidnight],
    );
  });

  function queue() {
    // The queue's own clock stays put. Only the worker's view of the time moves, which is what
    // happens in reality: the tick takes time, the queue does not care.
    return createQueue({ pool: db.pool, schema: db.schema, now: () => beforeMidnight });
  }

  /** Reads the pre-midnight time once, then the post-midnight one, like a slow tick does. */
  function steppingClock(): () => Date {
    let calls = 0;
    return () => {
      calls += 1;
      return calls === 1 ? beforeMidnight : afterMidnight;
    };
  }

  function deps(now: () => Date): WorkerDeps {
    const deliver: Deliverer = () =>
      Promise.resolve({
        classification: 'success',
        status: 200,
        reason: null,
        durationMs: 1,
        retryAfterMs: null,
        responseSnippet: null,
      });
    return { pool: db.pool, queue: queue(), deliver, now, random: () => 0.5 };
  }

  async function seed(type: string): Promise<void> {
    await createSubscription(db.pool, {
      tenantId: 'tm',
      url: `https://x.example.com/${type}`,
      eventTypes: [type],
      now: beforeMidnight,
    });
    const result = await ingestEvent(
      { pool: db.pool, queue: queue() },
      { tenantId: 'tm', type, data: {}, now: beforeMidnight },
    );
    expect(result.enqueued).toBe(1);
  }

  it('records the attempt instead of losing the confirmation', async () => {
    await seed('midnight.type');

    const summary = await runOnce(deps(steppingClock()), tick);
    expect(summary).toMatchObject({ claimed: 1, delivered: 1 });

    const attempts = await db.pool.query<{ attempted_at: Date }>(
      `SELECT attempted_at FROM hookrelay_delivery_attempts ORDER BY attempted_at DESC LIMIT 1`,
    );
    expect(attempts.rows[0]?.attempted_at.toISOString()).toBe(afterMidnight.toISOString());
  });

  it('leaves nothing behind for the lease to redeliver', async () => {
    await seed('midnight.second');

    await runOnce(deps(steppingClock()), tick);

    // The whole point. A failed confirmation leaves the job in the hot table with a lease that
    // will expire, and the receiver gets a delivery it has already had.
    const left = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM steadyq_jobs WHERE queue = 'deliveries'`,
    );
    expect(left.rows[0]?.n).toBe(0);
  });

  it('has a partition for the day the attempt lands in, not the day the tick started', async () => {
    await seed('midnight.third');
    await runOnce(deps(steppingClock()), tick);

    const partitions = await db.pool.query<{ relname: string }>(
      `SELECT c.relname
         FROM pg_class c
         JOIN pg_inherits i ON i.inhrelid = c.oid
         JOIN pg_class p ON p.oid = i.inhparent
        WHERE p.relname = 'hookrelay_delivery_attempts'
        ORDER BY c.relname`,
    );
    const names = partitions.rows.map((r) => r.relname);
    expect(names).toContain('hookrelay_delivery_attempts_2026_08_02');
  });
});

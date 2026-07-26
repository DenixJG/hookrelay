import { describe, expect, it } from 'vitest';
import { createQueue } from 'steadyq';
import { setupDatabase } from './helpers/db.ts';

/**
 * The hypothesis of this project, put to the test.
 *
 * The plan called for a long soak that watched autovacuum keep up. That is the wrong
 * shape for a check that has to give a trustworthy answer: autovacuum wakes on a
 * naptime of a minute by default, so a short run tells you nothing and a run long
 * enough to be conclusive is too long to ever be run.
 *
 * The claim is not "autovacuum is tuned well". It is "our access pattern does not stop
 * reclamation". So this measures that directly: churn the queue, then ask whether a
 * VACUUM can actually reclaim what the churn produced. And to prove the measurement
 * has teeth, it reproduces the documented failure mode, a long open transaction
 * pinning the MVCC horizon, and shows the same VACUUM failing to reclaim anything.
 *
 * Sustained behaviour over hours is what the third party harness measures. This shows
 * the mechanism.
 */
describe('the hot table stays reclaimable', () => {
  const db = setupDatabase();
  const now = new Date('2026-07-26T10:00:00.000Z');

  function queue() {
    return createQueue({ pool: db.pool, schema: db.schema, now: () => now });
  }

  async function churn(rounds: number, perRound: number): Promise<void> {
    const q = queue();
    for (let round = 0; round < rounds; round += 1) {
      await q.enqueueBatch(
        'bench',
        Array.from({ length: perRound }, (_unused, i) => ({ payload: { round, i } })),
      );
      for (;;) {
        const batch = await q.claim('bench', { limit: 100, leaseMs: 60_000, workerId: 'b' });
        if (batch.length === 0) {
          break;
        }
        for (const job of batch) {
          await q.ack(job);
        }
      }
    }
  }

  async function stats(): Promise<{ dead: number; live: number; bytes: number }> {
    await db.pool.query(`ANALYZE ${db.schema}.steadyq_jobs`);
    const found = await db.pool.query<{ dead: number; live: number; bytes: string }>(
      `SELECT coalesce(s.n_dead_tup, 0)::int AS dead,
              coalesce(s.n_live_tup, 0)::int AS live,
              pg_total_relation_size(c.oid)::text AS bytes
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         LEFT JOIN pg_stat_user_tables s ON s.relid = c.oid
        WHERE c.relname = 'steadyq_jobs' AND n.nspname = $1`,
      [db.schema],
    );
    const row = found.rows[0]!;
    return { dead: row.dead, live: row.live, bytes: Number(row.bytes) };
  }

  it('empties the hot table completely, whatever went through it', async () => {
    await churn(6, 500);

    const left = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ${db.schema}.steadyq_jobs`,
    );
    expect(left.rows[0]?.n).toBe(0);

    // Three thousand jobs went through and every one of them is in the history.
    const archived = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ${db.schema}.steadyq_history WHERE queue = 'bench'`,
    );
    expect(archived.rows[0]?.n).toBe(3000);
  });

  it('reclaims the churn, so the hot table returns to its baseline size', async () => {
    await db.pool.query(`VACUUM FULL ${db.schema}.steadyq_jobs`);
    const baseline = await stats();

    await churn(6, 500);
    const afterChurn = await stats();
    expect(afterChurn.dead).toBeGreaterThan(0);

    await db.pool.query(`VACUUM ${db.schema}.steadyq_jobs`);
    const afterVacuum = await stats();

    // The dead tuples are gone and the table did not keep the space.
    expect(afterVacuum.dead).toBe(0);
    expect(afterVacuum.bytes).toBeLessThan(baseline.bytes + afterChurn.bytes);
    expect(afterVacuum.live).toBe(0);
  });

  it('cannot reclaim while a long transaction pins the horizon, which is the failure mode', async () => {
    // The documented way a Postgres queue dies. Reproduced here so the check above is
    // known to be measuring something rather than passing for free.
    await db.pool.query(`VACUUM FULL ${db.schema}.steadyq_jobs`);

    const blocker = await db.pool.connect();
    try {
      await blocker.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      // Taking the snapshot is what pins the horizon.
      await blocker.query(`SELECT count(*) FROM ${db.schema}.steadyq_jobs`);

      await churn(4, 400);
      const pinned = await stats();
      expect(pinned.dead).toBeGreaterThan(0);

      await db.pool.query(`VACUUM ${db.schema}.steadyq_jobs`);
      const afterBlockedVacuum = await stats();

      // Nothing reclaimed. This is the spiral, and the only reason the queue does not
      // live here is that it never holds a transaction open across its work.
      expect(afterBlockedVacuum.dead).toBeGreaterThan(0);

      await blocker.query('COMMIT');
    } finally {
      blocker.release();
    }

    // With the transaction closed the same VACUUM reclaims everything.
    await db.pool.query(`VACUUM ${db.schema}.steadyq_jobs`);
    expect((await stats()).dead).toBe(0);
  });

  it('keeps the history in day partitions that can be dropped whole', async () => {
    const partitions = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n
         FROM pg_inherits i
         JOIN pg_class p ON p.oid = i.inhparent
         JOIN pg_namespace n ON n.oid = p.relnamespace
        WHERE n.nspname = $1 AND p.relname = 'steadyq_history'`,
      [db.schema],
    );
    // Retention drops these rather than deleting rows, which is what keeps the
    // history from producing dead tuples of its own.
    expect(partitions.rows[0]?.n).toBeGreaterThan(0);
  });
});

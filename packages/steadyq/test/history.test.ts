import { describe, expect, it } from 'vitest';
import { dropHistoryBefore, ensureHistoryPartition, partitionNameFor } from '../src/history.ts';
import { setupDatabase } from './helpers/db.ts';

describe('history partitions', () => {
  const db = setupDatabase();

  it('names partitions by day', () => {
    expect(partitionNameFor(new Date('2026-07-25T23:59:59.999Z'))).toBe(
      'steadyq_history_2026_07_25',
    );
    expect(partitionNameFor(new Date('2026-01-02T00:00:00.000Z'))).toBe(
      'steadyq_history_2026_01_02',
    );
  });

  it('creates the partition for a day and is safe to call twice', async () => {
    const day = new Date('2026-07-25T10:00:00.000Z');
    await ensureHistoryPartition(db.pool, db.schema, day);
    await ensureHistoryPartition(db.pool, db.schema, day);

    const found = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM information_schema.tables
       WHERE table_schema = $1 AND table_name = $2`,
      [db.schema, 'steadyq_history_2026_07_25'],
    );
    expect(found.rows[0]?.n).toBe(1);
  });

  it('accepts rows only inside the partition range', async () => {
    await ensureHistoryPartition(db.pool, db.schema, new Date('2026-07-25T00:00:00.000Z'));
    await db.pool.query(
      `INSERT INTO ${db.schema}.steadyq_history
         (job_id, queue, outcome, attempts, enqueued_at, finished_at)
       VALUES (1, 'q', 'completed', 1, $1, $1)`,
      [new Date('2026-07-25T12:00:00.000Z')],
    );
    await expect(
      db.pool.query(
        `INSERT INTO ${db.schema}.steadyq_history
           (job_id, queue, outcome, attempts, enqueued_at, finished_at)
         VALUES (2, 'q', 'completed', 1, $1, $1)`,
        [new Date('2026-07-27T12:00:00.000Z')],
      ),
    ).rejects.toThrow(/no partition/i);
  });

  it('rejects an outcome outside the allowed set', async () => {
    await ensureHistoryPartition(db.pool, db.schema, new Date('2026-07-25T00:00:00.000Z'));
    await expect(
      db.pool.query(
        `INSERT INTO ${db.schema}.steadyq_history
           (job_id, queue, outcome, attempts, enqueued_at, finished_at)
         VALUES (3, 'q', 'whatever', 1, $1, $1)`,
        [new Date('2026-07-25T12:00:00.000Z')],
      ),
    ).rejects.toThrow(/outcome/i);
  });

  it('drops whole partitions older than the cutoff and leaves newer ones', async () => {
    for (const day of ['2026-07-20', '2026-07-21', '2026-07-25']) {
      await ensureHistoryPartition(db.pool, db.schema, new Date(`${day}T00:00:00.000Z`));
    }

    const dropped = await dropHistoryBefore(
      db.pool,
      db.schema,
      new Date('2026-07-22T00:00:00.000Z'),
    );
    expect(dropped.sort()).toEqual(['steadyq_history_2026_07_20', 'steadyq_history_2026_07_21']);

    const left = await db.pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = $1 AND table_name LIKE 'steadyq_history_%' ORDER BY table_name`,
      [db.schema],
    );
    expect(left.rows.map((r) => r.table_name)).toEqual(['steadyq_history_2026_07_25']);
  });

  it('drops nothing when every partition is newer than the cutoff', async () => {
    const dropped = await dropHistoryBefore(
      db.pool,
      db.schema,
      new Date('2020-01-01T00:00:00.000Z'),
    );
    expect(dropped).toEqual([]);
  });

  it('refuses a schema name that is not a plain identifier', async () => {
    // Both of these are exported, so the schema reaches them from outside and
    // lands in an identifier position where no parameter is possible.
    const evil = 'public; drop table steadyq_jobs';
    await expect(ensureHistoryPartition(db.pool, evil, new Date())).rejects.toThrow(/schema name/i);
    await expect(dropHistoryBefore(db.pool, evil, new Date())).rejects.toThrow(/schema name/i);
  });

  it('survives many sessions creating the same partition at once', async () => {
    // IF NOT EXISTS is not atomic against a concurrent create, and several workers
    // finishing their first job of the day at the same moment is exactly that. This
    // failed in CI on three of six matrix cells and passed locally on timing alone.
    const day = new Date('2026-09-09T10:00:00.000Z');
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, () => ensureHistoryPartition(db.pool, db.schema, day)),
    );
    expect(results.filter((r) => r.status === 'rejected')).toEqual([]);

    const found = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM information_schema.tables
        WHERE table_schema = $1 AND table_name = 'steadyq_history_2026_09_09'`,
      [db.schema],
    );
    expect(found.rows[0]?.n).toBe(1);
  });
});

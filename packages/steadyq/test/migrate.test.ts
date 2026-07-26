import { describe, expect, it } from 'vitest';
import { migrate } from '../src/migrate.ts';
import { setupDatabase } from './helpers/db.ts';

describe('migrate', () => {
  const db = setupDatabase();

  it('creates the jobs table, the history table and both indexes', async () => {
    const tables = await db.pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = $1 ORDER BY table_name`,
      [db.schema],
    );
    expect(tables.rows.map((r) => r.table_name)).toEqual([
      'steadyq_history',
      'steadyq_jobs',
      'steadyq_migrations',
    ]);

    const indexes = await db.pool.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes
       WHERE schemaname = $1 AND tablename = 'steadyq_jobs' ORDER BY indexname`,
      [db.schema],
    );
    expect(indexes.rows.map((r) => r.indexname)).toEqual([
      'steadyq_jobs_claim',
      'steadyq_jobs_dedupe',
      // Ordered claiming asks whether a partition is busy, and that question needs
      // its own partial index or it scans the table on every claim.
      'steadyq_jobs_partition',
      'steadyq_jobs_pkey',
    ]);
  });

  it('records the applied version', async () => {
    const applied = await db.pool.query<{ version: number }>(
      `SELECT version FROM ${db.schema}.steadyq_migrations ORDER BY version`,
    );
    expect(applied.rows.map((r) => r.version)).toEqual([1, 2]);
  });

  it('is idempotent, so running it twice changes nothing', async () => {
    const version = await migrate(db.pool, { schema: db.schema });
    expect(version).toBe(2);
    const applied = await db.pool.query(
      `SELECT count(*)::int AS n FROM ${db.schema}.steadyq_migrations`,
    );
    expect(applied.rows[0]).toEqual({ n: 2 });
  });

  it('refuses a schema name that is not a plain identifier', async () => {
    await expect(migrate(db.pool, { schema: 'a; drop table x' })).rejects.toThrow(/schema name/i);
  });
});

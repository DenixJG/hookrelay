import type { Pool } from 'pg';
import { assertSchemaName } from './identifiers.js';
import { MIGRATIONS } from './schema.js';

export interface MigrateOptions {
  schema?: string;
}

/**
 * Applies every pending migration inside one transaction and returns the
 * highest applied version. Safe to call from several processes at once: the
 * advisory lock serialises them, and the second caller finds nothing to do.
 */
export async function migrate(pool: Pool, opts: MigrateOptions = {}): Promise<number> {
  const schema = opts.schema ?? 'public';
  assertSchemaName(schema);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`steadyq:migrate:${schema}`]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS ${schema}.steadyq_migrations (
          version    int PRIMARY KEY,
          applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    const done = await client.query<{ version: number }>(
      `SELECT version FROM ${schema}.steadyq_migrations`,
    );
    const applied = new Set(done.rows.map((r) => r.version));

    let highest = 0;
    for (const migration of MIGRATIONS) {
      if (!applied.has(migration.version)) {
        await client.query(migration.sql(schema));
        await client.query(`INSERT INTO ${schema}.steadyq_migrations (version) VALUES ($1)`, [
          migration.version,
        ]);
      }
      highest = Math.max(highest, migration.version);
    }

    await client.query('COMMIT');
    return highest;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

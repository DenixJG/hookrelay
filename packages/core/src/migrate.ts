import type { Pool } from 'pg';
import { assertSchemaName, migrate as migrateQueue } from 'steadyq';
import { CORE_MIGRATIONS } from './schema.ts';

/**
 * Applies the hookrelay tables and the queue tables together. They share one
 * database on purpose, because a single transaction spanning both is what makes the
 * outbox pattern possible.
 *
 * Versioned rather than idempotent, because an ALTER cannot be written as a
 * repeatable CREATE IF NOT EXISTS.
 */
export async function migrateCore(pool: Pool, schema = 'public'): Promise<number> {
  assertSchemaName(schema);
  await migrateQueue(pool, { schema });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
      `hookrelay:migrate:${schema}`,
    ]);
    await client.query(`SET LOCAL search_path TO ${schema}`);
    await client.query(`
      CREATE TABLE IF NOT EXISTS hookrelay_migrations (
          version    int PRIMARY KEY,
          applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    const done = await client.query<{ version: number }>(
      `SELECT version FROM hookrelay_migrations`,
    );
    const applied = new Set(done.rows.map((row) => row.version));

    let highest = 0;
    for (const migration of CORE_MIGRATIONS) {
      if (!applied.has(migration.version)) {
        await client.query(migration.sql);
        await client.query(`INSERT INTO hookrelay_migrations (version) VALUES ($1)`, [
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

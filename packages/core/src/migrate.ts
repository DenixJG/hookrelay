import type { Pool } from 'pg';
import { assertSchemaName, migrate as migrateQueue } from 'steadyq';
import { CORE_DDL } from './schema.ts';

/**
 * Applies the hookrelay tables and the queue tables together. They share one
 * database on purpose, because a single transaction spanning both is what makes
 * the outbox pattern possible.
 */
export async function migrateCore(pool: Pool, schema = 'public'): Promise<void> {
  assertSchemaName(schema);
  await migrateQueue(pool, { schema });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
      `hookrelay:migrate:${schema}`,
    ]);
    await client.query(`SET LOCAL search_path TO ${schema}`);
    await client.query(CORE_DDL);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

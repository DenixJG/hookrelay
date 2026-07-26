import { Pool, type PoolClient } from 'pg';
import type { Config } from './config.ts';

export function createPool(config: Config): Pool {
  return new Pool({ connectionString: config.databaseUrl });
}

/**
 * Short transactions only. Nothing inside the callback may do network I/O, or it
 * pins the MVCC horizon for as long as the remote end takes to answer, which is
 * the failure mode the whole design is shaped to avoid.
 */
export async function withTransaction<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

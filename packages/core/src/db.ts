import { Pool, type PoolClient } from 'pg';
import type { Config } from './config.ts';

export function createPool(config: Config, onError?: (error: Error) => void): Pool {
  const pool = new Pool({ connectionString: config.databaseUrl });

  // Without this listener the process dies.
  //
  // pg emits 'error' on the Pool when an *idle* client fails, and an EventEmitter with no
  // listener for 'error' throws. Nothing is awaiting an idle client, so there is no promise
  // to reject and no try to catch it: the throw reaches the top and takes the process with
  // it. Restart Postgres under a running worker and every pooled connection turns into one
  // of these at once.
  //
  // Logging and carrying on is the right answer. The client is already discarded by the
  // time this fires, and the next checkout opens a fresh connection.
  pool.on('error', (error: Error) => {
    if (onError !== undefined) {
      onError(error);
      return;
    }
    process.stderr.write(
      `${JSON.stringify({
        ts: new Date().toISOString(),
        event: 'pool_error',
        message: error.message,
      })}\n`,
    );
  });

  return pool;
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

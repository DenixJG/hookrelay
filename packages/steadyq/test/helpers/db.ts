import { afterAll, beforeAll } from 'vitest';
import { Pool } from 'pg';
import { migrate } from '../../src/migrate.ts';

let counter = 0;

export interface TestDatabase {
  pool: Pool;
  schema: string;
}

/**
 * Call at the top of a describe block. Gives the test file its own schema so
 * files can run in parallel against one container.
 */
export function setupDatabase(): TestDatabase {
  const handle: TestDatabase = { pool: undefined as unknown as Pool, schema: '' };

  beforeAll(async () => {
    const dsn = process.env.STEADYQ_TEST_DSN;
    if (dsn === undefined) {
      throw new Error('STEADYQ_TEST_DSN is not set. Global setup did not run.');
    }
    counter += 1;
    handle.schema = `steadyq_t${process.pid}_${counter}`;
    handle.pool = new Pool({ connectionString: dsn });
    await handle.pool.query(`CREATE SCHEMA ${handle.schema}`);
    await migrate(handle.pool, { schema: handle.schema });
  });

  afterAll(async () => {
    if (handle.pool !== undefined) {
      await handle.pool.query(`DROP SCHEMA IF EXISTS ${handle.schema} CASCADE`);
      await handle.pool.end();
    }
  });

  return handle;
}

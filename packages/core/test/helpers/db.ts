import { afterAll, beforeAll } from 'vitest';
import { Pool } from 'pg';
import { migrateCore } from '../../src/migrate.js';

let counter = 0;

export interface TestDatabase {
  pool: Pool;
  schema: string;
}

/**
 * One schema per test file, so files can run in parallel against one container.
 *
 * The pool sets search_path for every connection it opens, because the queries in
 * src are unqualified: they name tables without a schema so the schema is
 * interpolated once, in the migration, and nowhere else.
 */
export function setupDatabase(): TestDatabase {
  const handle: TestDatabase = { pool: undefined as unknown as Pool, schema: '' };

  beforeAll(async () => {
    const dsn = process.env.HOOKRELAY_TEST_DSN;
    if (dsn === undefined) {
      throw new Error('HOOKRELAY_TEST_DSN is not set. Global setup did not run.');
    }
    counter += 1;
    handle.schema = `hookrelay_t${process.pid}_${counter}`;

    const bootstrap = new Pool({ connectionString: dsn });
    await bootstrap.query(`CREATE SCHEMA ${handle.schema}`);
    await bootstrap.end();

    handle.pool = new Pool({
      connectionString: dsn,
      options: `-c search_path=${handle.schema}`,
    });
    await migrateCore(handle.pool, handle.schema);
  });

  afterAll(async () => {
    if (handle.pool !== undefined) {
      await handle.pool.query(`DROP SCHEMA IF EXISTS ${handle.schema} CASCADE`);
      await handle.pool.end();
    }
  });

  return handle;
}

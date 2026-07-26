import { describe, expect, it } from 'vitest';
import { migrateCore } from '../src/migrate.js';
import { setupDatabase } from './helpers/db.js';

describe('migrateCore', () => {
  const db = setupDatabase();

  it('creates every hookrelay table', async () => {
    const tables = await db.pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = $1 AND table_name LIKE 'hookrelay_%'
        ORDER BY table_name`,
      [db.schema],
    );
    expect(tables.rows.map((r) => r.table_name)).toEqual([
      'hookrelay_api_keys',
      'hookrelay_events',
      'hookrelay_idempotency',
      'hookrelay_subscriptions',
      'hookrelay_tenants',
    ]);
  });

  it('brings the queue tables along, since both live in one database', async () => {
    const found = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM information_schema.tables
        WHERE table_schema = $1 AND table_name = 'steadyq_jobs'`,
      [db.schema],
    );
    expect(found.rows[0]?.n).toBe(1);
  });

  it('is idempotent', async () => {
    await expect(migrateCore(db.pool, db.schema)).resolves.toBeUndefined();
  });

  it('refuses a schema name that is not a plain identifier', async () => {
    await expect(migrateCore(db.pool, 'a; drop table hookrelay_tenants')).rejects.toThrow(
      /schema name/i,
    );
  });

  it('refuses a subscription status outside the allowed set', async () => {
    await db.pool.query(
      `INSERT INTO hookrelay_tenants (id, name, created_at) VALUES ('t-status', 'Test', now())`,
    );
    await expect(
      db.pool.query(
        `INSERT INTO hookrelay_subscriptions
           (id, tenant_id, url, secret, event_types, status, created_at)
         VALUES (gen_random_uuid(), 't-status', 'https://x.test', 'whsec_a', '{}', 'whatever', now())`,
      ),
    ).rejects.toThrow(/status/);
  });

  it('refuses a subscription for a tenant that does not exist', async () => {
    await expect(
      db.pool.query(
        `INSERT INTO hookrelay_subscriptions
           (id, tenant_id, url, secret, event_types, status, created_at)
         VALUES (gen_random_uuid(), 'ghost', 'https://x.test', 'whsec_a', '{}', 'active', now())`,
      ),
    ).rejects.toThrow(/foreign key/i);
  });

  it('leaves the queries in src free of schema names, through search_path', async () => {
    // The pool sets search_path, so an unqualified insert lands in the test
    // schema rather than in public. If this ever failed, every unqualified query
    // in src would be writing to the wrong place.
    await db.pool.query(
      `INSERT INTO hookrelay_tenants (id, name, created_at) VALUES ('t-path', 'Test', now())`,
    );
    const found = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ${db.schema}.hookrelay_tenants WHERE id = 't-path'`,
    );
    expect(found.rows[0]?.n).toBe(1);
  });
});

import { describe, expect, it } from 'vitest';
import { migrateCore } from '../src/migrate.ts';
import { CORE_MIGRATIONS } from '../src/schema.ts';
import { setupDatabase } from './helpers/db.ts';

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
      'hookrelay_deliveries',
      'hookrelay_delivery_attempts',
      'hookrelay_events',
      'hookrelay_idempotency',
      'hookrelay_migrations',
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

  it('is idempotent and reports the version it applied', async () => {
    // Derived rather than written down, so adding a migration does not need this edited.
    const latest = CORE_MIGRATIONS[CORE_MIGRATIONS.length - 1]!.version;
    await expect(migrateCore(db.pool, db.schema)).resolves.toBe(latest);
    const applied = await db.pool.query<{ version: number }>(
      `SELECT version FROM hookrelay_migrations ORDER BY version`,
    );
    expect(applied.rows.map((r) => r.version)).toEqual(CORE_MIGRATIONS.map((m) => m.version));
  });

  it('adds the circuit breaker columns to subscriptions', async () => {
    const columns = await db.pool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = $1 AND table_name = 'hookrelay_subscriptions'
          AND column_name IN ('consecutive_failures', 'quarantined_until', 'quarantine_level')
        ORDER BY column_name`,
      [db.schema],
    );
    expect(columns.rows.map((r) => r.column_name)).toEqual([
      'consecutive_failures',
      'quarantine_level',
      'quarantined_until',
    ]);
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

  it('indexes deliveries for the listing and for the dead letter queue', async () => {
    const indexes = await db.pool.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes
        WHERE schemaname = $1 AND tablename = 'hookrelay_deliveries' ORDER BY indexname`,
      [db.schema],
    );
    expect(indexes.rows.map((r) => r.indexname)).toEqual([
      'hookrelay_deliveries_dead',
      'hookrelay_deliveries_listing',
      'hookrelay_deliveries_pkey',
    ]);
  });

  it('refuses a delivery state outside the allowed set', async () => {
    await db.pool.query(
      `INSERT INTO hookrelay_tenants (id, name, created_at) VALUES ('t-state', 'T', now())`,
    );
    await db.pool.query(
      `INSERT INTO hookrelay_events (id, tenant_id, type, data, created_at)
       VALUES ('11111111-1111-1111-1111-111111111111', 't-state', 'a.b', '{}', now())`,
    );
    await db.pool.query(
      `INSERT INTO hookrelay_subscriptions
         (id, tenant_id, url, secret, event_types, status, created_at)
       VALUES ('22222222-2222-2222-2222-222222222222', 't-state', 'https://x.test',
               'whsec_a', '{}', 'active', now())`,
    );
    await expect(
      db.pool.query(
        `INSERT INTO hookrelay_deliveries
           (id, tenant_id, event_id, subscription_id, state, created_at, updated_at)
         VALUES (gen_random_uuid(), 't-state', '11111111-1111-1111-1111-111111111111',
                 '22222222-2222-2222-2222-222222222222', 'whatever', now(), now())`,
      ),
    ).rejects.toThrow(/state/);
  });

  it('refuses an attempt that belongs to no delivery', async () => {
    // The partition has to exist first, otherwise the insert fails for that
    // reason and the foreign key is never reached.
    await db.pool.query(
      `CREATE TABLE hookrelay_delivery_attempts_fk_probe
         PARTITION OF hookrelay_delivery_attempts
         FOR VALUES FROM ('2020-01-01') TO ('2020-01-02')`,
    );
    await expect(
      db.pool.query(
        `INSERT INTO hookrelay_delivery_attempts
           (delivery_id, attempt, duration_ms, attempted_at)
         VALUES (gen_random_uuid(), 1, 5, '2020-01-01T12:00:00Z')`,
      ),
    ).rejects.toThrow(/foreign key/i);
  });

  it('refuses an attempt outside every partition range', async () => {
    await expect(
      db.pool.query(
        `INSERT INTO hookrelay_delivery_attempts
           (delivery_id, attempt, duration_ms, attempted_at)
         VALUES (gen_random_uuid(), 1, 5, '2031-06-01T12:00:00Z')`,
      ),
    ).rejects.toThrow(/no partition/i);
  });
});

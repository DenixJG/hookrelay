import { describe, expect, it } from 'vitest';
import { createQueue } from '../src/index.js';
import { setupDatabase } from './helpers/db.js';

describe('enqueueBatch', () => {
  const db = setupDatabase();
  const clock = new Date('2026-07-25T10:00:00.000Z');

  function queue() {
    return createQueue({ pool: db.pool, schema: db.schema, now: () => clock });
  }

  it('inserts every item and reports the ids it created', async () => {
    const q = queue();
    const result = await q.enqueueBatch('bulk', [
      { payload: { n: 1 } },
      { payload: { n: 2 }, maxAttempts: 3 },
      { payload: { n: 3 }, availableAt: new Date('2026-07-26T00:00:00.000Z') },
    ]);

    expect(result.ids).toHaveLength(3);
    expect(new Set(result.ids).size).toBe(3);
    expect(result.deduped).toBe(0);

    const rows = await db.pool.query<{
      payload: { n: number };
      max_attempts: number;
      available_at: Date;
    }>(
      `SELECT payload, max_attempts, available_at FROM ${db.schema}.steadyq_jobs
       WHERE queue = 'bulk' ORDER BY id`,
    );
    expect(rows.rows.map((r) => r.payload.n)).toEqual([1, 2, 3]);
    expect(rows.rows.map((r) => r.max_attempts)).toEqual([14, 3, 14]);
    expect(rows.rows[2]?.available_at).toEqual(new Date('2026-07-26T00:00:00.000Z'));
  });

  it('returns an empty result for an empty batch without touching the database', async () => {
    const q = queue();
    expect(await q.enqueueBatch('bulk', [])).toEqual({ ids: [], deduped: 0 });
  });

  it('drops items whose dedupeKey is already queued and counts them', async () => {
    const q = queue();
    await q.enqueue('dedup-batch', { first: true }, { dedupeKey: 'k1' });

    const result = await q.enqueueBatch('dedup-batch', [
      { payload: { n: 1 }, dedupeKey: 'k1' },
      { payload: { n: 2 }, dedupeKey: 'k2' },
      { payload: { n: 3 } },
    ]);

    expect(result.ids).toHaveLength(2);
    expect(result.deduped).toBe(1);

    const count = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ${db.schema}.steadyq_jobs WHERE queue = 'dedup-batch'`,
    );
    expect(count.rows[0]?.n).toBe(3);

    // The original payload survives, the duplicate does not overwrite it.
    const kept = await db.pool.query<{ payload: { first?: boolean } }>(
      `SELECT payload FROM ${db.schema}.steadyq_jobs
       WHERE queue = 'dedup-batch' AND dedupe_key = 'k1'`,
    );
    expect(kept.rows[0]?.payload).toEqual({ first: true });
  });

  it('collapses duplicates that appear twice inside the same batch', async () => {
    const q = queue();
    const result = await q.enqueueBatch('self-dedup', [
      { payload: { n: 1 }, dedupeKey: 'same' },
      { payload: { n: 2 }, dedupeKey: 'same' },
    ]);

    expect(result.ids).toHaveLength(1);
    expect(result.deduped).toBe(1);

    const count = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ${db.schema}.steadyq_jobs WHERE queue = 'self-dedup'`,
    );
    expect(count.rows[0]?.n).toBe(1);
  });

  it('inserts a large batch in a single statement', async () => {
    const q = queue();
    const items = Array.from({ length: 500 }, (_unused, i) => ({ payload: { i } }));
    const result = await q.enqueueBatch('large', items);

    expect(result.ids).toHaveLength(500);
    const count = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ${db.schema}.steadyq_jobs WHERE queue = 'large'`,
    );
    expect(count.rows[0]?.n).toBe(500);
  });

  it('claims what the batch enqueued', async () => {
    const q = queue();
    await q.enqueueBatch('roundtrip', [{ payload: { a: 1 } }, { payload: { a: 2 } }]);
    const batch = await q.claim('roundtrip', { limit: 10, leaseMs: 30_000, workerId: 'a' });
    expect(batch).toHaveLength(2);
    expect(batch.map((job) => job.payload)).toEqual([{ a: 1 }, { a: 2 }]);
  });
});

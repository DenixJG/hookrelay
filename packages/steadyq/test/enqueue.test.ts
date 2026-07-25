import { describe, expect, it } from 'vitest';
import { createQueue } from '../src/index.js';
import { setupDatabase } from './helpers/db.js';

describe('enqueue', () => {
  const db = setupDatabase();
  const clock = new Date('2026-07-25T10:00:00.000Z');

  function queue() {
    return createQueue({ pool: db.pool, schema: db.schema, now: () => clock });
  }

  it('stores the payload and makes the job available at the injected clock', async () => {
    const q = queue();
    const { id, deduped } = await q.enqueue('deliveries', { hello: 'world' });

    expect(deduped).toBe(false);
    expect(id).toMatch(/^\d+$/);

    const row = await db.pool.query(
      `SELECT queue, payload, attempt, max_attempts, available_at, enqueued_at
       FROM ${db.schema}.steadyq_jobs WHERE id = $1`,
      [id],
    );
    expect(row.rows[0]).toEqual({
      queue: 'deliveries',
      payload: { hello: 'world' },
      attempt: 0,
      max_attempts: 14,
      available_at: clock,
      enqueued_at: clock,
    });
  });

  it('honours availableAt so a job can be scheduled into the future', async () => {
    const q = queue();
    const later = new Date('2026-07-26T00:00:00.000Z');
    const { id } = await q.enqueue('deliveries', {}, { availableAt: later });

    const row = await db.pool.query<{ available_at: Date }>(
      `SELECT available_at FROM ${db.schema}.steadyq_jobs WHERE id = $1`,
      [id],
    );
    expect(row.rows[0]?.available_at).toEqual(later);
  });

  it('collapses a repeated dedupeKey onto the first job instead of failing', async () => {
    const q = queue();
    const first = await q.enqueue('dedupe', { n: 1 }, { dedupeKey: 'evt-1' });
    const second = await q.enqueue('dedupe', { n: 2 }, { dedupeKey: 'evt-1' });

    expect(second.deduped).toBe(true);
    expect(second.id).toBe(first.id);

    const count = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ${db.schema}.steadyq_jobs WHERE queue = 'dedupe'`,
    );
    expect(count.rows[0]?.n).toBe(1);

    // The winner keeps its original payload. Dedupe means "already queued",
    // not "overwrite what is queued".
    const row = await db.pool.query<{ payload: unknown }>(
      `SELECT payload FROM ${db.schema}.steadyq_jobs WHERE id = $1`,
      [first.id],
    );
    expect(row.rows[0]?.payload).toEqual({ n: 1 });
  });

  it('keeps dedupe keys scoped per queue', async () => {
    const q = queue();
    const a = await q.enqueue('scope-a', {}, { dedupeKey: 'shared' });
    const b = await q.enqueue('scope-b', {}, { dedupeKey: 'shared' });
    expect(b.deduped).toBe(false);
    expect(b.id).not.toBe(a.id);
  });

  it('does not dedupe jobs that carry no dedupeKey', async () => {
    const q = queue();
    const first = await q.enqueue('nokey', { n: 1 });
    const second = await q.enqueue('nokey', { n: 2 });

    expect(second.deduped).toBe(false);
    expect(second.id).not.toBe(first.id);

    const count = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ${db.schema}.steadyq_jobs WHERE queue = 'nokey'`,
    );
    expect(count.rows[0]?.n).toBe(2);
  });

  it('rejects a schema name that is not a plain identifier', () => {
    expect(() => createQueue({ pool: db.pool, schema: 'bad name' })).toThrow(/schema name/i);
  });
});

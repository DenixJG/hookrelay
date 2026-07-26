import { describe, expect, it } from 'vitest';
import { createQueue } from '../src/index.js';
import { setupDatabase } from './helpers/db.js';

describe('enqueue inside a caller transaction', () => {
  const db = setupDatabase();
  const clock = new Date('2026-07-26T10:00:00.000Z');

  function queue() {
    return createQueue({ pool: db.pool, schema: db.schema, now: () => clock });
  }

  async function countIn(queueName: string): Promise<number> {
    const result = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ${db.schema}.steadyq_jobs WHERE queue = $1`,
      [queueName],
    );
    return result.rows[0]?.n ?? -1;
  }

  it('leaves no job behind when the caller rolls back', async () => {
    const q = queue();
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      const { id } = await q.enqueue('tx', { n: 1 }, { executor: client });
      expect(id).toMatch(/^\d+$/);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }

    expect(await countIn('tx')).toBe(0);
  });

  it('keeps the job when the caller commits', async () => {
    const q = queue();
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await q.enqueue('tx-commit', { n: 1 }, { executor: client });
      await client.query('COMMIT');
    } finally {
      client.release();
    }

    expect(await countIn('tx-commit')).toBe(1);
  });

  it('is invisible to a claim until the caller commits', async () => {
    const q = queue();
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await q.enqueue('tx-visibility', {}, { executor: client });

      // Another connection cannot see an uncommitted row.
      expect(
        await q.claim('tx-visibility', { limit: 10, leaseMs: 30_000, workerId: 'a' }),
      ).toHaveLength(0);

      await client.query('COMMIT');
    } finally {
      client.release();
    }

    expect(
      await q.claim('tx-visibility', { limit: 10, leaseMs: 30_000, workerId: 'a' }),
    ).toHaveLength(1);
  });

  it('resolves deduplication against rows the same transaction just wrote', async () => {
    // The dedupe read has to go through the executor too, otherwise it looks
    // outside the transaction and never finds the row it just inserted.
    const q = queue();
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      const first = await q.enqueue('tx-dedupe', { n: 1 }, { dedupeKey: 'k', executor: client });
      const second = await q.enqueue('tx-dedupe', { n: 2 }, { dedupeKey: 'k', executor: client });
      expect(second.deduped).toBe(true);
      expect(second.id).toBe(first.id);
      await client.query('COMMIT');
    } finally {
      client.release();
    }

    expect(await countIn('tx-dedupe')).toBe(1);
  });

  it('enqueues a whole batch inside the caller transaction', async () => {
    const q = queue();
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await q.enqueueBatch(
        'tx-batch',
        [{ payload: { a: 1 } }, { payload: { a: 2 } }, { payload: { a: 3 } }],
        { executor: client },
      );
      expect(result.ids).toHaveLength(3);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }

    expect(await countIn('tx-batch')).toBe(0);
  });

  it('still works without an executor, using the pool', async () => {
    const q = queue();
    await q.enqueue('no-executor', {});
    expect(await countIn('no-executor')).toBe(1);
  });
});

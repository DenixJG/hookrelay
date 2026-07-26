import { beforeAll, describe, expect, it } from 'vitest';
import { createQueue } from 'steadyq';
import {
  circuitState,
  createSubscription,
  ingestEvent,
  type DeliveryOutcome,
  type Deliverer,
} from '@hookrelay/core';
import { runOnce, type WorkerDeps } from '../src/loop.ts';
import { setupDatabase } from './helpers/db.ts';

describe('runOnce', () => {
  const db = setupDatabase();
  const now = new Date('2026-07-26T10:00:00.000Z');
  const tick = { limit: 10, leaseMs: 30_000, workerId: 'w1' };

  beforeAll(async () => {
    await db.pool.query(
      `INSERT INTO hookrelay_tenants (id, name, created_at) VALUES ('t1', 'One', $1)`,
      [now],
    );
  });

  function queue() {
    return createQueue({ pool: db.pool, schema: db.schema, now: () => now });
  }

  function deps(classification: DeliveryOutcome['classification']): WorkerDeps {
    const deliver: Deliverer = () =>
      Promise.resolve({
        classification,
        status: 200,
        reason: null,
        durationMs: 1,
        retryAfterMs: null,
        responseSnippet: null,
      });
    return { pool: db.pool, queue: queue(), deliver, now: () => now, random: () => 0.5 };
  }

  async function seed(type: string): Promise<string> {
    await createSubscription(db.pool, {
      tenantId: 't1',
      url: `https://x.example.com/${type}`,
      eventTypes: [type],
      now,
    });
    const result = await ingestEvent(
      { pool: db.pool, queue: queue() },
      {
        tenantId: 't1',
        type,
        data: {},
        now,
      },
    );
    expect(result.enqueued).toBe(1);
    return result.eventId;
  }

  it('acks a successful delivery and leaves the hot table empty', async () => {
    await seed('ok.type');
    expect(await runOnce(deps('success'), tick)).toMatchObject({
      claimed: 1,
      delivered: 1,
      retried: 0,
      failed: 0,
    });

    const left = await db.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM steadyq_jobs`);
    expect(left.rows[0]?.n).toBe(0);

    const history = await db.pool.query<{ outcome: string }>(`SELECT outcome FROM steadyq_history`);
    expect(history.rows[0]?.outcome).toBe('completed');
  });

  it('reschedules a retryable delivery into the future and clears the lease', async () => {
    await seed('retry.type');
    expect(await runOnce(deps('retryable'), tick)).toMatchObject({ claimed: 1, retried: 1 });

    const row = await db.pool.query<{ available_at: Date; leased_by: string | null }>(
      `SELECT available_at, leased_by FROM steadyq_jobs`,
    );
    expect(row.rows[0]?.leased_by).toBeNull();
    expect(row.rows[0]!.available_at.getTime()).toBeGreaterThan(now.getTime());
  });

  it('retires a permanent failure without spending the remaining attempts', async () => {
    await seed('permanent.type');
    expect(await runOnce(deps('permanent'), tick)).toMatchObject({ claimed: 1, failed: 1 });

    const history = await db.pool.query<{ outcome: string; attempts: number }>(
      // Ordered by job_id, not by finished_at: the clock is frozen across the
      // whole file, so every history row shares the same timestamp.
      `SELECT outcome, attempts FROM steadyq_history WHERE queue = 'deliveries'
        ORDER BY job_id DESC LIMIT 1`,
    );
    expect(history.rows[0]?.outcome).toBe('failed');
    expect(history.rows[0]?.attempts).toBe(1);
  });

  it('does nothing and reports zero when the queue is empty', async () => {
    expect(await runOnce(deps('success'), tick)).toEqual({
      claimed: 0,
      delivered: 0,
      retried: 0,
      failed: 0,
    });
  });

  it('retires a job whose subscription is no longer active', async () => {
    // The subscription cannot simply be deleted any more: a foreign key from the
    // delivery rows keeps the history from disappearing with it. Pausing is what
    // actually happens in practice.
    await seed('orphan.type');
    await db.pool.query(
      `UPDATE hookrelay_subscriptions SET status = 'paused' WHERE $1 = ANY (event_types)`,
      ['orphan.type'],
    );

    expect(await runOnce(deps('success'), tick)).toMatchObject({ claimed: 1, failed: 1 });
  });

  it('signs every delivery with the subscription secret', async () => {
    await seed('signed.type');
    const seen: Array<Record<string, string>> = [];
    const capture: Deliverer = (request) => {
      seen.push(request.headers);
      return Promise.resolve({
        classification: 'success',
        status: 204,
        reason: null,
        durationMs: 1,
        retryAfterMs: null,
        responseSnippet: null,
      });
    };

    await runOnce({ ...deps('success'), deliver: capture }, tick);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.['webhook-signature']).toMatch(/^v1,/);
    expect(seen[0]?.['webhook-id']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('waits as long as Retry-After asks when that is longer than the backoff', async () => {
    // Earlier tests leave rescheduled jobs behind, and the assertion below reads
    // the table without a filter, so start from an empty queue.
    await db.pool.query(`DELETE FROM steadyq_jobs`);
    await seed('retry-after.type');
    // With random at 0.5 and attempt 1 the backoff is 5 s, so 60 s must win.
    const patient: Deliverer = () =>
      Promise.resolve({
        classification: 'retryable',
        status: 429,
        reason: null,
        durationMs: 1,
        retryAfterMs: 60_000,
        responseSnippet: null,
      });

    await runOnce({ ...deps('retryable'), deliver: patient }, tick);
    const row = await db.pool.query<{ available_at: Date }>(
      `SELECT available_at FROM steadyq_jobs`,
    );
    expect(row.rows[0]!.available_at.getTime()).toBe(now.getTime() + 60_000);
  });

  it('ignores Retry-After when it asks for less than the backoff', async () => {
    await db.pool.query(`DELETE FROM steadyq_jobs`);
    await seed('retry-after-short.type');
    const hasty: Deliverer = () =>
      Promise.resolve({
        classification: 'retryable',
        status: 503,
        reason: null,
        durationMs: 1,
        retryAfterMs: 1_000,
        responseSnippet: null,
      });

    await runOnce({ ...deps('retryable'), deliver: hasty }, tick);
    const row = await db.pool.query<{ available_at: Date }>(
      `SELECT available_at FROM steadyq_jobs`,
    );
    expect(row.rows[0]!.available_at.getTime()).toBe(now.getTime() + 5_000);
  });

  it('records an attempt and moves the delivery to delivered', async () => {
    await db.pool.query(`DELETE FROM steadyq_jobs`);
    await seed('recorded.type');
    await runOnce(deps('success'), tick);

    const delivery = await db.pool.query<{ state: string; attempts: number; last_status: number }>(
      `SELECT d.state, d.attempts, d.last_status FROM hookrelay_deliveries d
         JOIN hookrelay_events e ON e.id = d.event_id WHERE e.type = 'recorded.type'`,
    );
    expect(delivery.rows[0]).toMatchObject({ state: 'delivered', attempts: 1, last_status: 200 });

    const attempts = await db.pool.query<{ attempt: number; status: number }>(
      `SELECT a.attempt, a.status FROM hookrelay_delivery_attempts a
         JOIN hookrelay_deliveries d ON d.id = a.delivery_id
         JOIN hookrelay_events e ON e.id = d.event_id WHERE e.type = 'recorded.type'`,
    );
    expect(attempts.rows).toEqual([{ attempt: 1, status: 200 }]);
  });

  it('leaves the delivery pending with a next attempt when it can be retried', async () => {
    await db.pool.query(`DELETE FROM steadyq_jobs`);
    await seed('pending.type');
    await runOnce(deps('retryable'), tick);

    const delivery = await db.pool.query<{ state: string; next_attempt_at: Date }>(
      `SELECT d.state, d.next_attempt_at FROM hookrelay_deliveries d
         JOIN hookrelay_events e ON e.id = d.event_id WHERE e.type = 'pending.type'`,
    );
    expect(delivery.rows[0]?.state).toBe('pending');
    expect(delivery.rows[0]!.next_attempt_at.getTime()).toBeGreaterThan(now.getTime());
  });

  it('marks the delivery failed on a permanent rejection, and still records the attempt', async () => {
    await db.pool.query(`DELETE FROM steadyq_jobs`);
    await seed('rejected.type');
    await runOnce(deps('permanent'), tick);

    const delivery = await db.pool.query<{ state: string }>(
      `SELECT d.state FROM hookrelay_deliveries d
         JOIN hookrelay_events e ON e.id = d.event_id WHERE e.type = 'rejected.type'`,
    );
    expect(delivery.rows[0]?.state).toBe('failed');

    const attempts = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM hookrelay_delivery_attempts a
         JOIN hookrelay_deliveries d ON d.id = a.delivery_id
         JOIN hookrelay_events e ON e.id = d.event_id WHERE e.type = 'rejected.type'`,
    );
    expect(attempts.rows[0]?.n).toBe(1);
  });

  it('marks the delivery dead once the attempts run out, which is the dlq', async () => {
    await db.pool.query(`DELETE FROM steadyq_jobs`);
    await createSubscription(db.pool, {
      tenantId: 't1',
      url: 'https://x.example.com/dead',
      eventTypes: ['dead.type'],
      now,
    });
    // One attempt allowed, so the first retryable failure exhausts it.
    const q = queue();
    const event = await ingestEvent(
      { pool: db.pool, queue: q },
      {
        tenantId: 't1',
        type: 'dead.type',
        data: {},
        now,
      },
    );
    await db.pool.query(`UPDATE steadyq_jobs SET max_attempts = 1`);

    await runOnce(deps('retryable'), tick);

    const delivery = await db.pool.query<{ state: string; attempts: number }>(
      `SELECT state, attempts FROM hookrelay_deliveries WHERE event_id = $1`,
      [event.eventId],
    );
    expect(delivery.rows[0]).toMatchObject({ state: 'dead', attempts: 1 });

    const left = await db.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM steadyq_jobs`);
    expect(left.rows[0]?.n).toBe(0);
  });

  it('counts failures against the subscription circuit and clears them on success', async () => {
    await db.pool.query(`DELETE FROM steadyq_jobs`);
    const created = await createSubscription(db.pool, {
      tenantId: 't1',
      url: 'https://x.example.com/circuit',
      eventTypes: ['circuit.type'],
      now,
    });

    await ingestEvent(
      { pool: db.pool, queue: queue() },
      {
        tenantId: 't1',
        type: 'circuit.type',
        data: {},
        now,
      },
    );
    await runOnce(deps('retryable'), tick);
    expect((await circuitState(db.pool, created.id))?.consecutiveFailures).toBe(1);

    await db.pool.query(`UPDATE steadyq_jobs SET available_at = $1`, [now]);
    await runOnce(deps('success'), tick);
    expect(await circuitState(db.pool, created.id)).toMatchObject({
      consecutiveFailures: 0,
      quarantineLevel: 0,
    });
  });

  it('opens the circuit after enough failures and defers that subscription jobs', async () => {
    await db.pool.query(`DELETE FROM steadyq_jobs`);
    const created = await createSubscription(db.pool, {
      tenantId: 't1',
      url: 'https://x.example.com/opens',
      eventTypes: ['opens.type'],
      now,
    });
    // Nine failures already on the record, so the next one opens it.
    await db.pool.query(
      `UPDATE hookrelay_subscriptions SET consecutive_failures = 9 WHERE id = $1`,
      [created.id],
    );

    await ingestEvent(
      { pool: db.pool, queue: queue() },
      {
        tenantId: 't1',
        type: 'opens.type',
        data: {},
        now,
      },
    );
    await runOnce(deps('retryable'), tick);

    const state = await circuitState(db.pool, created.id);
    expect(state?.quarantineLevel).toBe(1);
    expect(state?.quarantinedUntil).not.toBeNull();

    // The job of that subscription is pushed past the quarantine, not merely
    // rescheduled by the backoff.
    const job = await db.pool.query<{ available_at: Date }>(
      `SELECT available_at FROM steadyq_jobs WHERE partition_key = $1`,
      [created.id],
    );
    expect(job.rows[0]!.available_at.getTime()).toBe(state!.quarantinedUntil!.getTime());
  });
});

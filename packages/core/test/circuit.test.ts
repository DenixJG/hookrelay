import { beforeAll, describe, expect, it } from 'vitest';
import { createQueue } from 'steadyq';
import {
  circuitState,
  DEFAULT_CIRCUIT,
  deferSubscriptionJobs,
  recordCircuitFailure,
  recordCircuitSuccess,
} from '../src/circuit.ts';
import { createSubscription } from '../src/subscriptions.ts';
import { setupDatabase } from './helpers/db.ts';

describe('circuit breaker', () => {
  const db = setupDatabase();
  const now = new Date('2026-07-26T10:00:00.000Z');

  async function newSubscription(): Promise<string> {
    const created = await createSubscription(db.pool, {
      tenantId: 't1',
      url: 'https://a.example.com/hook',
      eventTypes: [],
      now,
    });
    return created.id;
  }

  beforeAll(async () => {
    await db.pool.query(
      `INSERT INTO hookrelay_tenants (id, name, created_at) VALUES ('t1', 'One', $1)`,
      [now],
    );
  });

  it('stays closed for nine failures and opens on the tenth', async () => {
    const id = await newSubscription();
    for (let i = 0; i < 9; i += 1) {
      expect(await recordCircuitFailure(db.pool, { subscriptionId: id, now })).toEqual({
        kind: 'closed',
      });
    }
    const opened = await recordCircuitFailure(db.pool, { subscriptionId: id, now });
    expect(opened.kind).toBe('open');
    if (opened.kind === 'open') {
      expect(opened.until.getTime()).toBe(now.getTime() + DEFAULT_CIRCUIT.baseWaitMs);
      expect(opened.level).toBe(1);
    }
  });

  it('re-opens on a single failure once it has opened before', async () => {
    // A failed probe already showed what ten more attempts would show.
    const id = await newSubscription();
    for (let i = 0; i < 10; i += 1) {
      await recordCircuitFailure(db.pool, { subscriptionId: id, now });
    }
    const again = await recordCircuitFailure(db.pool, { subscriptionId: id, now });
    expect(again.kind).toBe('open');
  });

  it('doubles the wait on each opening instead of restarting it', async () => {
    const id = await newSubscription();
    const waits: number[] = [];
    for (let round = 0; round < 5; round += 1) {
      let action = await recordCircuitFailure(db.pool, { subscriptionId: id, now });
      while (action.kind === 'closed') {
        action = await recordCircuitFailure(db.pool, { subscriptionId: id, now });
      }
      waits.push(action.until.getTime() - now.getTime());
    }
    expect(waits[0]).toBe(DEFAULT_CIRCUIT.baseWaitMs);
    expect(waits[1]).toBe(DEFAULT_CIRCUIT.baseWaitMs * 2);
    expect(waits[2]).toBe(DEFAULT_CIRCUIT.baseWaitMs * 4);
    // Capped, so a receiver down for a day is probed hourly and not less often.
    expect(waits.at(-1)).toBeLessThanOrEqual(DEFAULT_CIRCUIT.maxWaitMs);
  });

  it('caps the wait at the maximum however long the outage lasts', async () => {
    const id = await newSubscription();
    for (let round = 0; round < 12; round += 1) {
      let action = await recordCircuitFailure(db.pool, { subscriptionId: id, now });
      while (action.kind === 'closed') {
        action = await recordCircuitFailure(db.pool, { subscriptionId: id, now });
      }
      expect(action.until.getTime() - now.getTime()).toBeLessThanOrEqual(DEFAULT_CIRCUIT.maxWaitMs);
    }
  });

  it('a success clears the counter and the escalation', async () => {
    const id = await newSubscription();
    for (let i = 0; i < 10; i += 1) {
      await recordCircuitFailure(db.pool, { subscriptionId: id, now });
    }
    await recordCircuitSuccess(db.pool, { subscriptionId: id, now });

    expect(await circuitState(db.pool, id)).toEqual({
      consecutiveFailures: 0,
      quarantineLevel: 0,
      quarantinedUntil: null,
    });

    // And the next outage starts from the full threshold again.
    for (let i = 0; i < 9; i += 1) {
      expect((await recordCircuitFailure(db.pool, { subscriptionId: id, now })).kind).toBe(
        'closed',
      );
    }
  });

  it('defers every queued job of one subscription in a single statement', async () => {
    const mine = await newSubscription();
    const other = await newSubscription();
    const q = createQueue({ pool: db.pool, schema: db.schema, now: () => now });

    for (let i = 0; i < 4; i += 1) {
      await q.enqueue('deliveries', { i }, { partitionKey: mine });
    }
    await q.enqueue('deliveries', { i: 9 }, { partitionKey: other });

    const until = new Date(now.getTime() + 30 * 60 * 1000);
    const deferred = await deferSubscriptionJobs(db.pool, {
      schema: db.schema,
      queue: 'deliveries',
      subscriptionId: mine,
      until,
    });
    expect(deferred).toBe(4);

    const mineRows = await db.pool.query<{ available_at: Date }>(
      `SELECT available_at FROM ${db.schema}.steadyq_jobs WHERE partition_key = $1`,
      [mine],
    );
    expect(mineRows.rows.every((r) => r.available_at.getTime() === until.getTime())).toBe(true);

    // The other subscription is untouched. Quarantine is per endpoint.
    const otherRows = await db.pool.query<{ available_at: Date }>(
      `SELECT available_at FROM ${db.schema}.steadyq_jobs WHERE partition_key = $1`,
      [other],
    );
    expect(otherRows.rows[0]?.available_at.getTime()).toBe(now.getTime());
  });

  it('never pulls a job that was scheduled even further out back towards us', async () => {
    const id = await newSubscription();
    const q = createQueue({ pool: db.pool, schema: db.schema, now: () => now });
    const faraway = new Date(now.getTime() + 6 * 60 * 60 * 1000);
    await q.enqueue('deliveries', {}, { partitionKey: id, availableAt: faraway });

    await deferSubscriptionJobs(db.pool, {
      schema: db.schema,
      queue: 'deliveries',
      subscriptionId: id,
      until: new Date(now.getTime() + 60 * 1000),
    });

    const row = await db.pool.query<{ available_at: Date }>(
      `SELECT available_at FROM ${db.schema}.steadyq_jobs WHERE partition_key = $1`,
      [id],
    );
    expect(row.rows[0]?.available_at.getTime()).toBe(faraway.getTime());
  });

  it('reports nothing for a subscription that does not exist', async () => {
    expect(await circuitState(db.pool, '00000000-0000-0000-0000-000000000000')).toBeNull();
    expect(
      await recordCircuitFailure(db.pool, {
        subscriptionId: '00000000-0000-0000-0000-000000000000',
        now,
      }),
    ).toEqual({ kind: 'closed' });
  });
});

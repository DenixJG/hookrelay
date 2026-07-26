import { beforeAll, describe, expect, it } from 'vitest';
import { claimIdempotency, completeIdempotency, fingerprintOf } from '../src/idempotency.ts';
import { setupDatabase } from './helpers/db.ts';

describe('idempotency', () => {
  const db = setupDatabase();
  const now = new Date('2026-07-26T10:00:00.000Z');
  const body = '{"type":"a.b","data":{}}';

  beforeAll(async () => {
    await db.pool.query(
      `INSERT INTO hookrelay_tenants (id, name, created_at)
       VALUES ('t1', 'One', $1), ('t2', 'Two', $1)`,
      [now],
    );
  });

  function claim(key: string, raw = body, at = now) {
    return claimIdempotency(db.pool, {
      tenantId: 't1',
      key,
      fingerprint: fingerprintOf(raw),
      now: at,
      takeoverAfterMs: 60_000,
    });
  }

  it('reports a key it has never seen as fresh', async () => {
    expect(await claim('k-fresh')).toEqual({ kind: 'fresh' });
  });

  it('reports a second call with the work still running as in flight', async () => {
    await claim('k-inflight');
    expect(await claim('k-inflight')).toEqual({ kind: 'in_flight' });
  });

  it('replays the original response once the work completed', async () => {
    await claim('k-done');
    await completeIdempotency(db.pool, {
      tenantId: 't1',
      key: 'k-done',
      status: 202,
      response: { eventId: 'abc', enqueued: 2 },
    });

    expect(await claim('k-done')).toEqual({
      kind: 'replay',
      status: 202,
      body: { eventId: 'abc', enqueued: 2 },
    });
  });

  it('reports a mismatch when the same key arrives with a different body', async () => {
    await claim('k-mismatch');
    expect(await claim('k-mismatch', '{"type":"other","data":{}}')).toEqual({ kind: 'mismatch' });
  });

  it('checks the body before the state, so a mismatch wins over a replay', async () => {
    await claim('k-order');
    await completeIdempotency(db.pool, {
      tenantId: 't1',
      key: 'k-order',
      status: 202,
      response: { ok: true },
    });
    expect(await claim('k-order', '{"different":true}')).toEqual({ kind: 'mismatch' });
  });

  it('scopes keys per tenant, so two tenants can use the same key', async () => {
    await claim('shared');
    expect(
      await claimIdempotency(db.pool, {
        tenantId: 't2',
        key: 'shared',
        fingerprint: fingerprintOf(body),
        now,
        takeoverAfterMs: 60_000,
      }),
    ).toEqual({ kind: 'fresh' });
  });

  it('takes over a record left in flight by a process that died', async () => {
    // Without this, a crash between claiming and finishing would answer 409 for
    // that key forever and the caller could never retry.
    await claim('k-orphan');
    expect(await claim('k-orphan', body, new Date(now.getTime() + 61_000))).toEqual({
      kind: 'fresh',
    });
  });

  it('does not take over a record that is still inside the window', async () => {
    await claim('k-recent');
    expect(await claim('k-recent', body, new Date(now.getTime() + 59_000))).toEqual({
      kind: 'in_flight',
    });
  });
});

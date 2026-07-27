import { claimIdempotency, fingerprintOf } from '@hookrelay/core';
import { ensureHistoryPartition, partitionNameFor } from 'steadyq';
import { beforeAll, describe, expect, it } from 'vitest';
import { sweep, withSweepLock } from '../src/sweep.ts';
import { setupDatabase } from './helpers/db.ts';

describe('sweep', () => {
  const db = setupDatabase();
  const now = new Date('2026-09-01T12:00:00.000Z');
  const options = {
    schema: '',
    historyRetentionDays: 30,
    attemptRetentionDays: 30,
    idempotencyRetentionHours: 24,
  };

  beforeAll(async () => {
    options.schema = db.schema;
    await db.pool.query(
      `INSERT INTO hookrelay_tenants (id, name, created_at) VALUES ('ts', 'Sweep', $1)`,
      [now],
    );
  });

  async function keyAt(key: string, at: Date): Promise<void> {
    await claimIdempotency(db.pool, {
      tenantId: 'ts',
      key,
      fingerprint: fingerprintOf('{}'),
      now: at,
      takeoverAfterMs: 60_000,
    });
  }

  async function idempotencyKeys(): Promise<string[]> {
    const { rows } = await db.pool.query<{ key: string }>(
      `SELECT key FROM hookrelay_idempotency ORDER BY key`,
    );
    return rows.map((r) => r.key);
  }

  it('drops what is past its window and keeps what is not', async () => {
    // History partitions either side of the 30 day line.
    await ensureHistoryPartition(db.pool, db.schema, new Date('2026-07-01T00:00:00Z'));
    await ensureHistoryPartition(db.pool, db.schema, new Date('2026-08-28T00:00:00Z'));
    await keyAt('stale', new Date('2026-08-30T00:00:00Z'));
    await keyAt('recent', new Date('2026-09-01T11:00:00Z'));

    const result = await sweep(db.pool, now, options);

    expect(result.historyPartitions).toContain(partitionNameFor(new Date('2026-07-01T00:00:00Z')));
    expect(result.historyPartitions).not.toContain(
      partitionNameFor(new Date('2026-08-28T00:00:00Z')),
    );
    expect(result.idempotencyRecords).toBe(1);
    expect(await idempotencyKeys()).toEqual(['recent']);
    expect(result.idempotencyTruncated).toBe(false);
  });

  it('reports nothing swept on a clean database rather than failing', async () => {
    const result = await sweep(db.pool, now, options);
    expect(result.idempotencyRecords).toBe(0);
    expect(result.idempotencyTruncated).toBe(false);
  });

  it('computes each cutoff from the clock it is handed', async () => {
    // No stored position anywhere, which is what makes a failed sweep recoverable by simply
    // running the next one.
    await keyAt('window-edge', new Date('2026-09-01T09:00:00Z'));

    const tooEarly = await sweep(db.pool, new Date('2026-09-01T10:00:00Z'), options);
    expect(tooEarly.idempotencyRecords).toBe(0);

    const later = await sweep(db.pool, new Date('2026-09-02T10:00:00Z'), options);
    expect(later.idempotencyRecords).toBe(1);
  });
});

describe('withSweepLock', () => {
  const db = setupDatabase();

  it('lets one caller through and turns the other away', async () => {
    let releaseFirst: () => void = () => undefined;
    const firstIsInside = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    let firstStarted = false;
    const first = withSweepLock(db.pool, async () => {
      firstStarted = true;
      await firstIsInside;
      return 'first';
    });

    await expect.poll(() => firstStarted).toBe(true);

    // Two retention processes in a compose file, or two replicas in a cluster. Nothing here is
    // unsafe to repeat, so the lock exists to save the work rather than to prevent damage.
    const second = await withSweepLock(db.pool, () => Promise.resolve('second'));
    expect(second).toBe('busy');

    releaseFirst();
    expect(await first).toBe('first');
  });

  it('releases the lock even when the sweep throws', async () => {
    await expect(withSweepLock(db.pool, () => Promise.reject(new Error('boom')))).rejects.toThrow(
      'boom',
    );

    // If the previous call had not released, this would come back busy.
    expect(await withSweepLock(db.pool, () => Promise.resolve('after'))).toBe('after');
  });
});

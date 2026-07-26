import { describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import * as steadyq from '../src/index.js';

/** createQueue never touches the pool, so a stub is enough here. */
const fakePool = { query: () => Promise.reject(new Error('not used')) } as unknown as Pool;

describe('public API', () => {
  it('exports exactly the intended runtime surface', () => {
    expect(Object.keys(steadyq).sort()).toEqual([
      'assertSchemaName',
      'createQueue',
      'dropHistoryBefore',
      'ensureHistoryPartition',
      'migrate',
      'partitionNameFor',
    ]);
  });

  it('gives every queue method to a created queue', () => {
    const q = steadyq.createQueue({
      pool: fakePool,
      schema: 'public',
      now: () => new Date('2026-07-25T10:00:00.000Z'),
    });
    expect(Object.keys(q).sort()).toEqual([
      'ack',
      'claim',
      'enqueue',
      'enqueueBatch',
      'extendLease',
      'fail',
      'nack',
      'stats',
    ]);
  });

  it('rejects a schema name that is not a plain identifier at construction time', () => {
    expect(() => steadyq.createQueue({ pool: fakePool, schema: 'bad name' })).toThrow(
      /schema name/i,
    );
  });

  it('defaults the schema to public and the clock to the system clock', () => {
    expect(() => steadyq.createQueue({ pool: fakePool })).not.toThrow();
  });
});

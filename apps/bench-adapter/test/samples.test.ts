import { describe, expect, it } from 'vitest';
import { buildDescriptor, buildSamples, writeLines } from '../src/samples.ts';

const at = new Date('2026-07-26T10:00:30.000Z');

describe('buildDescriptor', () => {
  it('carries every field the harness reads', () => {
    const descriptor = buildDescriptor({
      system: 'steadyq',
      eventTables: ['public.steadyq_jobs'],
      version: 'abc1234',
      schemaVersion: '2',
      dbName: 'steadyq_bench',
      startedAt: at,
    });

    expect(descriptor).toEqual({
      kind: 'descriptor',
      system: 'steadyq',
      event_tables: ['public.steadyq_jobs'],
      extensions: [],
      version: 'abc1234',
      schema_version: '2',
      db_name: 'steadyq_bench',
      started_at: '2026-07-26T10:00:30.000Z',
    });
  });

  it('declares no extensions, which is the point of this queue', () => {
    const descriptor = buildDescriptor({
      system: 'steadyq',
      eventTables: [],
      version: 'x',
      schemaVersion: '2',
      dbName: 'd',
      startedAt: at,
    });
    expect(descriptor.extensions).toEqual([]);
  });
});

describe('buildSamples', () => {
  it('emits one line per metric in the shape the harness expects', () => {
    const samples = buildSamples({
      system: 'steadyq',
      at,
      windowSeconds: 30,
      metrics: { claim_p99_ms: 4.2, queue_depth: 17 },
    });

    expect(samples).toHaveLength(2);
    expect(samples[0]).toEqual({
      t: '2026-07-26T10:00:30.000Z',
      system: 'steadyq',
      kind: 'adapter',
      subject_kind: 'adapter',
      subject: '',
      metric: 'claim_p99_ms',
      value: 4.2,
      window_s: 30,
    });
  });

  it('leaves out a metric with nothing behind it instead of sending zero', () => {
    // A claim p99 of zero reads as instant pickup, and a plot built on that is worse
    // than a gap in the line.
    const samples = buildSamples({
      system: 'steadyq',
      at,
      windowSeconds: 30,
      metrics: { claim_p99_ms: null, queue_depth: 0 },
    });

    expect(samples.map((s) => s.metric)).toEqual(['queue_depth']);
  });

  it('leaves out values that are not finite', () => {
    const samples = buildSamples({
      system: 'steadyq',
      at,
      windowSeconds: 30,
      metrics: { a: Number.NaN, b: Number.POSITIVE_INFINITY, c: 1 },
    });
    expect(samples.map((s) => s.metric)).toEqual(['c']);
  });
});

describe('writeLines', () => {
  it('writes one json object per line, which is the whole contract', () => {
    const written: string[] = [];
    writeLines(
      buildSamples({ system: 's', at, windowSeconds: 30, metrics: { a: 1, b: 2 } }),
      (line) => written.push(line),
    );

    expect(written).toHaveLength(2);
    for (const line of written) {
      expect(line.endsWith('\n')).toBe(true);
      expect(() => JSON.parse(line) as unknown).not.toThrow();
      expect(line.trimEnd().includes('\n')).toBe(false);
    }
  });
});

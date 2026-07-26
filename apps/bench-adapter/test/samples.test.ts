import { describe, expect, it } from 'vitest';
import { buildDescriptor, buildSamples, writeLines, type Metric } from '../src/samples.ts';

const at = new Date('2026-07-26T10:00:30.000Z');

function metric(name: string, value: number | null, windowSeconds = 30): Metric {
  return { metric: name, value, windowSeconds };
}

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
      metrics: [metric('claim_p99_ms', 4.2), metric('queue_depth', 17, 0)],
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

  it('labels each metric with its own window', () => {
    // The contract gives the rolling percentiles a thirty second window, the rates the
    // sample period, and queue depth none at all because it is a reading. Sending one
    // window for all of them mislabels two thirds of the data.
    const samples = buildSamples({
      system: 'steadyq',
      at,
      metrics: [
        metric('claim_p99_ms', 4.2, 30),
        metric('enqueue_rate', 800, 5),
        metric('queue_depth', 17, 0),
      ],
    });

    expect(samples.map((s) => [s.metric, s.window_s])).toEqual([
      ['claim_p99_ms', 30],
      ['enqueue_rate', 5],
      ['queue_depth', 0],
    ]);
  });

  it('leaves out a metric with nothing behind it instead of sending zero', () => {
    // A claim p99 of zero reads as instant pickup, and a plot built on that is worse
    // than a gap in the line.
    const samples = buildSamples({
      system: 'steadyq',
      at,
      metrics: [metric('claim_p99_ms', null), metric('queue_depth', 0, 0)],
    });

    expect(samples.map((s) => s.metric)).toEqual(['queue_depth']);
  });

  it('leaves out values that are not finite', () => {
    const samples = buildSamples({
      system: 'steadyq',
      at,
      metrics: [metric('a', Number.NaN), metric('b', Number.POSITIVE_INFINITY), metric('c', 1)],
    });
    expect(samples.map((s) => s.metric)).toEqual(['c']);
  });
});

describe('writeLines', () => {
  it('writes one json object per line, which is the whole contract', () => {
    const written: string[] = [];
    writeLines(
      buildSamples({ system: 's', at, metrics: [metric('a', 1), metric('b', 2)] }),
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

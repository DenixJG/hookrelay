import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace-node';
import {
  currentTraceparent,
  startTracing,
  withRemoteParent,
  withSpan,
  type TracingHandle,
} from '../src/tracing.ts';

describe('trace context across the queue', () => {
  const exporter = new InMemorySpanExporter();
  let tracing: TracingHandle;

  beforeAll(() => {
    tracing = startTracing({ serviceName: 'hookrelay-test', exporter });
  });

  afterAll(async () => {
    await tracing.shutdown();
  });

  it('has no traceparent outside a span', () => {
    expect(currentTraceparent()).toBeUndefined();
  });

  it('links the delivery span to the ingest span through the carried string', async () => {
    // This is the whole point. The queue is a process boundary, so the only thing
    // that crosses is a string, and the two spans have to end up in one trace.
    exporter.reset();

    let carried: string | undefined;
    await withSpan(tracing.tracer, 'ingest', async () => {
      carried = currentTraceparent();
      return Promise.resolve();
    });
    expect(carried).toBeDefined();

    await withRemoteParent(tracing.tracer, carried, 'deliver', () => Promise.resolve());

    const spans = exporter.getFinishedSpans();
    const ingest = spans.find((s) => s.name === 'ingest');
    const deliver = spans.find((s) => s.name === 'deliver');
    expect(ingest).toBeDefined();
    expect(deliver).toBeDefined();
    expect(deliver!.spanContext().traceId).toBe(ingest!.spanContext().traceId);
    expect(deliver!.parentSpanContext?.spanId).toBe(ingest!.spanContext().spanId);
  });

  it('still delivers when nothing carried a trace', async () => {
    // A delivery must not depend on having been traced.
    exporter.reset();
    const result = await withRemoteParent(tracing.tracer, undefined, 'deliver', () =>
      Promise.resolve('done'),
    );
    expect(result).toBe('done');

    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0]?.name).toBe('deliver');
  });

  it('ignores a carried string that is not a traceparent', async () => {
    exporter.reset();
    await withRemoteParent(tracing.tracer, 'not-a-traceparent', 'deliver', () => Promise.resolve());
    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    // Its own trace rather than a broken one.
    expect(spans[0]?.spanContext().traceId).toMatch(/^[0-9a-f]{32}$/);
  });

  it('ends the span even when the work throws', async () => {
    exporter.reset();
    await expect(
      withSpan(tracing.tracer, 'boom', () => Promise.reject(new Error('nope'))),
    ).rejects.toThrow('nope');
    expect(exporter.getFinishedSpans()).toHaveLength(1);
  });
});

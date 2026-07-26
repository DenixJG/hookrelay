import { context, propagation, trace, type Span, type Tracer } from '@opentelemetry/api';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  NodeTracerProvider,
  SimpleSpanProcessor,
  type SpanExporter,
} from '@opentelemetry/sdk-trace-node';
import { ATTR_SERVICE_NAME } from '@opentelemetry/semantic-conventions';

export interface TracingHandle {
  tracer: Tracer;
  shutdown: () => Promise<void>;
}

/**
 * The queue is a process boundary, and trace context does not cross it on its own.
 * What crosses is a string: the ingest puts a traceparent on the job and the worker
 * uses it as the parent of its delivery span. packages/core only carries that string
 * and never interprets it, which is why the domain still imports no telemetry.
 */
export function startTracing(opts: {
  serviceName: string;
  exporter?: SpanExporter;
}): TracingHandle {
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());

  const provider = new NodeTracerProvider({
    resource: resourceFromAttributes({ [ATTR_SERVICE_NAME]: opts.serviceName }),
    spanProcessors: opts.exporter === undefined ? [] : [new SimpleSpanProcessor(opts.exporter)],
  });
  provider.register();

  return {
    tracer: provider.getTracer('hookrelay'),
    shutdown: async () => {
      await provider.shutdown();
    },
  };
}

/** The traceparent of whatever span is active, or undefined outside a trace. */
export function currentTraceparent(): string | undefined {
  const carrier: Record<string, string> = {};
  propagation.inject(context.active(), carrier);
  return carrier.traceparent;
}

/** Runs fn inside a new span, and returns whatever fn returns. */
export async function withSpan<T>(
  tracer: Tracer,
  name: string,
  fn: (span: Span) => Promise<T>,
): Promise<T> {
  return tracer.startActiveSpan(name, async (span) => {
    try {
      return await fn(span);
    } finally {
      span.end();
    }
  });
}

/**
 * Runs fn inside a span whose parent is the trace the string points at. With no
 * string it still runs, in a trace of its own, because a delivery must not depend on
 * having been traced.
 */
export async function withRemoteParent<T>(
  tracer: Tracer,
  traceparent: string | undefined,
  name: string,
  fn: (span: Span) => Promise<T>,
): Promise<T> {
  const parent =
    traceparent === undefined
      ? context.active()
      : propagation.extract(context.active(), { traceparent });

  return context.with(parent, async () =>
    tracer.startActiveSpan(name, async (span) => {
      try {
        return await fn(span);
      } finally {
        span.end();
      }
    }),
  );
}

export { trace };

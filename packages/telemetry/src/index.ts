export {
  currentTraceparent,
  startTracing,
  withRemoteParent,
  withSpan,
  type TracingHandle,
} from './tracing.ts';
import { deliveryBacklog, deliveryLatency, subscriptionHealth, tableHealth } from '@hookrelay/core';
import { PrometheusExporter } from '@opentelemetry/exporter-prometheus';
import { MeterProvider } from '@opentelemetry/sdk-metrics';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { ATTR_SERVICE_NAME } from '@opentelemetry/semantic-conventions';
import type { Pool } from 'pg';
import type { Queue } from 'steadyq';

export interface MetricsOptions {
  pool: Pool;
  queue: Queue;
  queueName: string;
  serviceName: string;
  port: number;
  /** How far back the rate and latency figures look. Defaults to one hour. */
  windowMs?: number;
  now?: () => Date;
  jobsTable?: string;
  schema?: string;
}

export interface MetricsHandle {
  /**
   * Resolves once the scrape endpoint is actually accepting connections.
   *
   * The exporter starts its HTTP server asynchronously, so a caller that returns as soon as
   * startMetrics does can be told it is up while a scrape would still get ECONNREFUSED. That
   * cost a CI failure: seven tests fetched the endpoint immediately and all seven got
   * connection refused on a loaded runner.
   */
  ready: Promise<void>;
  shutdown: () => Promise<void>;
}

/**
 * Publishes the five numbers that get looked at during an incident.
 *
 * Every gauge is observable and they all share one batch callback, so a scrape makes
 * one pass over the database instead of one query per gauge. Pull based gauges fit
 * these read functions exactly: nothing has to be accumulated in the process, so a
 * restart does not reset anything and every replica reports the same figure.
 *
 * Returns without blocking, and hands back a `ready` promise for anyone who needs to know
 * when the endpoint can actually be scraped.
 */
export function startMetrics(opts: MetricsOptions): MetricsHandle {
  const windowMs = opts.windowMs ?? 60 * 60 * 1000;
  const clock = opts.now ?? ((): Date => new Date());
  const jobsTable = opts.jobsTable ?? 'steadyq_jobs';

  // The exporter takes a callback for when its server is listening, or has failed to. Wrapping
  // it in a promise is the difference between "the call returned" and "a scrape would work".
  let settle: (error?: Error) => void = () => undefined;
  const ready = new Promise<void>((resolve, reject) => {
    settle = (error) => {
      if (error === undefined) {
        resolve();
      } else {
        reject(error);
      }
    };
  });

  const exporter = new PrometheusExporter(
    { port: opts.port, preventServerStart: false },
    (error) => {
      settle(error instanceof Error ? error : undefined);
    },
  );
  const provider = new MeterProvider({
    resource: resourceFromAttributes({ [ATTR_SERVICE_NAME]: opts.serviceName }),
    readers: [exporter],
  });
  const meter = provider.getMeter('hookrelay');

  const queueReady = meter.createObservableGauge('hookrelay_queue_ready', {
    description: 'Jobs claimable right now',
  });
  const queueLeased = meter.createObservableGauge('hookrelay_queue_leased', {
    description: 'Jobs a worker currently holds',
  });
  const queueOldestAge = meter.createObservableGauge('hookrelay_queue_oldest_age_seconds', {
    description: 'Age of the oldest job still in the hot table',
  });
  const pending = meter.createObservableGauge('hookrelay_deliveries_pending', {
    description: 'Deliveries still waiting',
  });
  const dead = meter.createObservableGauge('hookrelay_deliveries_dead', {
    description: 'Deliveries in the dead letter queue',
  });
  const oldestPending = meter.createObservableGauge(
    'hookrelay_delivery_oldest_pending_age_seconds',
    { description: 'How long the oldest waiting delivery has waited' },
  );
  const latencyP99 = meter.createObservableGauge('hookrelay_delivery_latency_p99_ms', {
    description: 'Delivery attempt duration, 99th percentile over the window',
  });
  const successRate = meter.createObservableGauge('hookrelay_subscription_success_rate', {
    description: 'Delivered over total per subscription, over the window',
  });
  const deadTuples = meter.createObservableGauge('hookrelay_hot_table_dead_tuples', {
    description: 'Dead tuples in the queue hot table',
  });
  const hotTableBytes = meter.createObservableGauge('hookrelay_hot_table_bytes', {
    description: 'Total size of the queue hot table',
  });

  meter.addBatchObservableCallback(
    async (observer) => {
      const now = clock();
      const since = new Date(now.getTime() - windowMs);

      const [queueStats, backlog, latency, health, table] = await Promise.all([
        opts.queue.stats(opts.queueName),
        deliveryBacklog(opts.pool, { now }),
        deliveryLatency(opts.pool, { since }),
        subscriptionHealth(opts.pool, { since }),
        tableHealth(opts.pool, {
          table: jobsTable,
          ...(opts.schema === undefined ? {} : { schema: opts.schema }),
        }),
      ]);

      observer.observe(queueReady, queueStats.ready);
      observer.observe(queueLeased, queueStats.leased);
      if (queueStats.oldestEnqueuedAt !== null) {
        observer.observe(
          queueOldestAge,
          (now.getTime() - queueStats.oldestEnqueuedAt.getTime()) / 1000,
        );
      }

      observer.observe(pending, backlog.pending);
      observer.observe(dead, backlog.dead);
      if (backlog.oldestPendingAgeMs !== null) {
        observer.observe(oldestPending, backlog.oldestPendingAgeMs / 1000);
      }

      if (latency.p99Ms !== null) {
        observer.observe(latencyP99, latency.p99Ms);
      }

      for (const entry of health) {
        observer.observe(successRate, entry.successRate, {
          subscription_id: entry.subscriptionId,
        });
      }

      if (table !== null) {
        observer.observe(deadTuples, table.deadTuples);
        observer.observe(hotTableBytes, table.totalBytes);
      }
    },
    [
      queueReady,
      queueLeased,
      queueOldestAge,
      pending,
      dead,
      oldestPending,
      latencyP99,
      successRate,
      deadTuples,
      hotTableBytes,
    ],
  );

  return {
    ready,
    shutdown: async () => {
      await provider.shutdown();
    },
  };
}

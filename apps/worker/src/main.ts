import {
  createDeliverer,
  createPool,
  DELIVERY_QUEUE,
  loadConfig,
  migrateCore,
} from '@hookrelay/core';
import { startMetrics, startTracing } from '@hookrelay/telemetry';
import { createQueue } from 'steadyq';
import { runOnce, type DeliveryLogEvent } from './loop.ts';
import { DEFAULT_RUN_LOOP, runLoop } from './run.ts';

const BATCH = 20;
const LEASE_MS = 30_000;

function logLine(event: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), ...event })}\n`);
}

const config = loadConfig(process.env);

if (config.unsafeAllowLocalTargets) {
  process.stderr.write(
    'WARNING: UNSAFE_ALLOW_LOCAL_TARGETS is on. Private and loopback destinations are reachable. Never do this in production.\n',
  );
}

const pool = createPool(config, (error) => {
  // An idle client failed. Nothing is awaiting it, so this is the only place it can be
  // seen, and without a listener here pg would throw it out of the event loop and end
  // the process.
  logLine({ event: 'pool_error', message: error.message });
});
await migrateCore(pool);

const tracing = startTracing({ serviceName: 'hookrelay-worker' });

const queue = createQueue({ pool });

const metrics = startMetrics({
  pool,
  queue,
  queueName: DELIVERY_QUEUE,
  serviceName: 'hookrelay-worker',
  port: config.metricsPort,
});

const deps = {
  pool,
  queue,
  deliver: createDeliverer({
    allowHttp: config.unsafeAllowLocalTargets,
    timeoutMs: config.deliveryTimeoutMs,
    // The permissive address check exists only for local development, and it is
    // tied to the same switch as plain http so there is one thing to get wrong
    // rather than two.
    connector: config.unsafeAllowLocalTargets ? { assertAddress: () => undefined } : {},
  }),
  now: (): Date => new Date(),
  tracing,
  log: (event: DeliveryLogEvent): void => {
    logLine({ ...event });
  },
};

const workerId = `${process.env.HOSTNAME ?? 'worker'}-${String(process.pid)}`;
let running = true;

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    // Stop claiming and let the current batch finish, so no delivery is cut in
    // half and no lease is abandoned.
    running = false;
  });
}

// Same reason as the api: do not start claiming before the endpoint that reports on the claiming
// can be scraped.
await metrics.ready;

await runLoop(
  {
    tick: () => runOnce(deps, { limit: BATCH, leaseMs: LEASE_MS, workerId }),
    running: () => running,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    onError: (error, consecutive, waitMs) => {
      logLine({
        event: 'tick_failed',
        consecutive,
        waitMs,
        message: error instanceof Error ? error.message : String(error),
      });
    },
  },
  DEFAULT_RUN_LOOP,
);

await metrics.shutdown();
await tracing.shutdown();
await pool.end();

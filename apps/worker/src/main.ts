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

const IDLE_PAUSE_MS = 1_000;
const BATCH = 20;
const LEASE_MS = 30_000;

const config = loadConfig(process.env);

if (config.unsafeAllowLocalTargets) {
  process.stderr.write(
    'WARNING: UNSAFE_ALLOW_LOCAL_TARGETS is on. Private and loopback destinations are reachable. Never do this in production.\n',
  );
}

const pool = createPool(config);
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
    process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), ...event })}\n`);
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

while (running) {
  const summary = await runOnce(deps, { limit: BATCH, leaseMs: LEASE_MS, workerId });
  if (summary.claimed === 0) {
    await new Promise((resolve) => setTimeout(resolve, IDLE_PAUSE_MS));
  }
}

await metrics.shutdown();
await tracing.shutdown();
await pool.end();

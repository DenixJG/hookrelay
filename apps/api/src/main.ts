import { createPool, loadConfig, migrateCore } from '@hookrelay/core';
import { startMetrics, startTracing } from '@hookrelay/telemetry';
import { DELIVERY_QUEUE } from '@hookrelay/core';
import { createQueue } from 'steadyq';
import { buildServer } from './server.ts';

const config = loadConfig(process.env);

if (config.unsafeAllowLocalTargets) {
  process.stderr.write(
    'WARNING: UNSAFE_ALLOW_LOCAL_TARGETS is on. Private and loopback destinations are reachable. Never do this in production.\n',
  );
}

// The handler matters as much here as in the worker. A request that hits a dead
// connection fails with a 500 through Fastify's error handler, which is fine, but an
// *idle* client failing has no request behind it and no listener would end the process
// instead.
const pool = createPool(config, (error) => {
  process.stderr.write(
    `${JSON.stringify({
      ts: new Date().toISOString(),
      event: 'pool_error',
      message: error.message,
    })}\n`,
  );
});
await migrateCore(pool);

// Without an exporter configured nothing is shipped anywhere, which is the right
// default. The context still propagates, so wiring a collector later needs no code
// change here.
const tracing = startTracing({ serviceName: 'hookrelay-api' });

const queue = createQueue({ pool });

const metrics = startMetrics({
  pool,
  queue,
  queueName: DELIVERY_QUEUE,
  serviceName: 'hookrelay-api',
  port: config.metricsPort,
});

const app = await buildServer({
  config,
  pool,
  queue,
  now: () => new Date(),
});

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    void (async () => {
      await app.close();
      await metrics.shutdown();
      await tracing.shutdown();
      await pool.end();
      process.exit(0);
    })();
  });
}

// Wait for the scrape endpoint before accepting traffic. A process that answers requests while
// its own metrics refuse connections is the shape of an incident where the dashboards are blank
// exactly when they are needed.
await metrics.ready;

await app.listen({ port: config.port, host: '0.0.0.0' });

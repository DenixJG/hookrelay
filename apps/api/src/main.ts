import { createPool, loadConfig, migrateCore } from '@hookrelay/core';
import { createQueue } from 'steadyq';
import { buildServer } from './server.ts';

const config = loadConfig(process.env);

if (config.unsafeAllowLocalTargets) {
  process.stderr.write(
    'WARNING: UNSAFE_ALLOW_LOCAL_TARGETS is on. Private and loopback destinations are reachable. Never do this in production.\n',
  );
}

const pool = createPool(config);
await migrateCore(pool);

const app = await buildServer({
  config,
  pool,
  queue: createQueue({ pool }),
  now: () => new Date(),
});

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    void (async () => {
      await app.close();
      await pool.end();
      process.exit(0);
    })();
  });
}

await app.listen({ port: config.port, host: '0.0.0.0' });

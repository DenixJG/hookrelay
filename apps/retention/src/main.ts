import { createPool, loadConfig, migrateCore } from '@hookrelay/core';
import { sweep, withSweepLock } from './sweep.ts';

/**
 * Retention runs as its own process rather than inside the worker.
 *
 * Retention is the only work here that is never urgent and always mandatory. Putting it in the
 * worker would mean that stopping deliveries to look at a problem also stops retention, so an
 * incident in one becomes an incident in the other. Separate, neither drags the other down.
 *
 * With `RETENTION_INTERVAL_MS=0` it sweeps once and exits, which is what a cron entry or a
 * Kubernetes CronJob wants. Otherwise it sleeps and comes round, which is what `docker compose up`
 * wants with nothing else to install.
 */
const config = loadConfig(process.env);

function logLine(event: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), ...event })}\n`);
}

const pool = createPool(config, (error) => {
  logLine({ event: 'pool_error', message: error.message });
});

// The same migration the other two processes run. Retention reads the schema those migrations
// create, and starting before they exist is a worse failure than starting slowly.
await migrateCore(pool);

let running = true;
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    running = false;
  });
}

const options = {
  schema: 'public',
  historyRetentionDays: config.historyRetentionDays,
  attemptRetentionDays: config.attemptRetentionDays,
  idempotencyRetentionHours: config.idempotencyRetentionHours,
};

const once = config.retentionIntervalMs === 0;
logLine({
  event: 'retention_up',
  mode: once ? 'once' : 'interval',
  intervalMs: config.retentionIntervalMs,
  ...options,
});

async function sweepOnce(): Promise<void> {
  const started = Date.now();
  try {
    const result = await withSweepLock(pool, () => sweep(pool, new Date(), options));
    if (result === 'busy') {
      logLine({ event: 'retention_skipped', reason: 'another instance holds the lock' });
      return;
    }
    logLine({
      event: 'retention_swept',
      durationMs: Date.now() - started,
      historyPartitions: result.historyPartitions.length,
      attemptPartitions: result.attemptPartitions.length,
      idempotencyRecords: result.idempotencyRecords,
      idempotencyTruncated: result.idempotencyTruncated,
    });
  } catch (error) {
    // A failed sweep is a wait, not an ending. The next one picks up whatever this one left,
    // because every cutoff is computed fresh from the clock rather than from a stored position.
    logLine({
      event: 'retention_failed',
      durationMs: Date.now() - started,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

await sweepOnce();

while (running && !once) {
  // Woken in short steps so SIGTERM does not have to wait out a whole interval.
  const wakeAt = Date.now() + config.retentionIntervalMs;
  while (running && Date.now() < wakeAt) {
    await new Promise((resolve) => setTimeout(resolve, Math.min(1000, wakeAt - Date.now())));
  }
  if (running) {
    await sweepOnce();
  }
}

await pool.end();

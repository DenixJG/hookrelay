/**
 * The steadyq adapter for the long horizon Postgres queue benchmark harness.
 *
 * Invoked as a long running process. Telemetry goes to stdout as one JSON object per
 * line, logs go to stderr, and SIGTERM means flush and leave within five seconds.
 *
 * The harness has reference adapters in Rust, Python, Go and Elixir. This is the first
 * in JavaScript, so the aim is to be a faithful implementation of the contract rather
 * than a clever one.
 */
import { Pool } from 'pg';
import { createQueue, migrate } from 'steadyq';
import { RollingHistogram } from './histogram.ts';
import { createRateCredit, nextSampleBoundary } from './rate.ts';
import { buildDescriptor, buildSamples, writeLines } from './samples.ts';

const SYSTEM = 'steadyq';
const QUEUE = 'bench';
const WINDOW_SECONDS = 30;
const CLAIM_BATCH = 20;
const LEASE_MS = 30_000;
const SHUTDOWN_BUDGET_MS = 5000;

function number(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive number, got ${raw}`);
  }
  return value;
}

function log(message: string): void {
  process.stderr.write(`${message}\n`);
}

const databaseUrl = process.env.DATABASE_URL;
if (databaseUrl === undefined || databaseUrl === '') {
  throw new Error('DATABASE_URL is required');
}

const producerRate = number('PRODUCER_RATE', 500);
const producerBatchMax = number('PRODUCER_BATCH_MAX', 500);
const workerCount = number('WORKER_COUNT', 4);
const payloadBytes = number('JOB_PAYLOAD_BYTES', 256);
const workMs = number('JOB_WORK_MS', 1);
const sampleEverySeconds = number('SAMPLE_EVERY_S', 30);

const pool = new Pool({ connectionString: databaseUrl, max: Math.max(4, workerCount + 2) });
await migrate(pool);

const queue = createQueue({ pool });
const pickup = new RollingHistogram(WINDOW_SECONDS, Date.now());
const credit = createRateCredit({
  targetPerSecond: producerRate,
  now: () => Date.now(),
  maxPerTake: producerBatchMax,
});

// Filled once. Building a fresh payload per job would measure this process rather than
// the queue.
const payload = { blob: 'x'.repeat(Math.max(1, payloadBytes - 16)) };

let enqueued = 0;
let completed = 0;
let running = true;

writeLines(
  [
    buildDescriptor({
      system: SYSTEM,
      eventTables: ['public.steadyq_jobs'],
      version: process.env.ADAPTER_VERSION ?? 'workspace',
      schemaVersion: '2',
      dbName: new URL(databaseUrl).pathname.replace('/', ''),
      startedAt: new Date(),
    }),
  ],
  (line) => process.stdout.write(line),
);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function produce(): Promise<void> {
  while (running) {
    const owed = credit.take();
    if (owed > 0) {
      await queue.enqueueBatch(
        QUEUE,
        Array.from({ length: owed }, () => ({ payload })),
      );
      enqueued += owed;
    }
    // Short enough that the credit never has to be capped by the loop itself.
    await sleep(10);
  }
}

async function consume(id: number): Promise<void> {
  while (running) {
    const batch = await queue.claim(QUEUE, {
      limit: CLAIM_BATCH,
      leaseMs: LEASE_MS,
      workerId: `w${String(id)}`,
    });

    if (batch.length === 0) {
      await sleep(5);
      continue;
    }

    const at = Date.now();
    for (const job of batch) {
      // Pickup latency, which is what the harness asks for: how long the job waited,
      // not how long the claim query took.
      pickup.record(Math.max(0, at - job.enqueuedAt.getTime()), at);
    }

    if (workMs > 0) {
      await sleep(workMs);
    }

    for (const job of batch) {
      await queue.ack(job);
      completed += 1;
    }
  }
}

async function emitSamples(): Promise<void> {
  // Aligned to the wall clock, so plots from different systems can be laid over each
  // other instead of being offset by whenever each process happened to start.
  let due = nextSampleBoundary(Date.now(), sampleEverySeconds);
  let lastAt = Date.now();
  let lastEnqueued = 0;
  let lastCompleted = 0;

  while (running) {
    await sleep(Math.max(10, Math.min(1000, due - Date.now())));
    if (Date.now() < due) {
      continue;
    }

    const at = Date.now();
    const elapsed = Math.max(0.001, (at - lastAt) / 1000);
    const stats = await queue.stats(QUEUE);

    writeLines(
      buildSamples({
        system: SYSTEM,
        at: new Date(at),
        windowSeconds: WINDOW_SECONDS,
        metrics: {
          claim_p50_ms: pickup.percentile(50, at),
          claim_p95_ms: pickup.percentile(95, at),
          claim_p99_ms: pickup.percentile(99, at),
          enqueue_rate: (enqueued - lastEnqueued) / elapsed,
          completion_rate: (completed - lastCompleted) / elapsed,
          queue_depth: stats.ready,
        },
      }),
      (line) => process.stdout.write(line),
    );

    lastAt = at;
    lastEnqueued = enqueued;
    lastCompleted = completed;
    due += sampleEverySeconds * 1000;
  }
}

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    log(`${signal} received, flushing`);
    running = false;
    // The contract allows five seconds. Anything still in flight is abandoned rather
    // than making the harness wait.
    setTimeout(() => process.exit(0), SHUTDOWN_BUDGET_MS).unref();
  });
}

log(`steadyq adapter up, rate ${String(producerRate)}/s, ${String(workerCount)} workers`);

await Promise.all([
  produce(),
  emitSamples(),
  ...Array.from({ length: workerCount }, (_unused, i) => consume(i)),
]);

await pool.end();
process.exit(0);

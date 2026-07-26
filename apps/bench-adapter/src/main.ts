/**
 * The steadyq adapter for the long horizon Postgres queue benchmark harness.
 *
 * One long running process. stdout is telemetry, stderr is logs, SIGTERM means flush and
 * leave. The harness has reference adapters in Rust, Python, Go and Elixir, so the aim
 * here is a faithful implementation of the contract rather than a clever one.
 *
 * steadyq is a visibility timeout queue, the same contract class as pgmq: claiming leases
 * a job by pushing its available_at into the future, and an expired lease is the
 * redelivery mechanism. It carries a per job attempt counter and a dead letter path, which
 * pgmq does not, but the claim primitive is the same idea.
 */
import { createInterface } from 'node:readline';
import { Pool } from 'pg';
import { createQueue, migrate } from 'steadyq';
import { RollingHistogram } from './histogram.ts';
import { createRateCredit, nextSampleBoundary } from './rate.ts';
import { buildDescriptor, buildSamples, writeLines, type Metric } from './samples.ts';
import { parseEnqueueToken } from './tokens.ts';

const SYSTEM = process.env.BENCH_SYSTEM ?? 'steadyq';
const QUEUE = 'bench';
const LATENCY_WINDOW_S = 30;
const CLAIM_BATCH = 20;
const LEASE_MS = 30_000;
const SHUTDOWN_BUDGET_MS = 5000;

function number(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${name} must be a non negative number, got ${raw}`);
  }
  return value;
}

function log(message: string): void {
  process.stderr.write(`[steadyq-bench] ${message}\n`);
}

const databaseUrl = process.env.DATABASE_URL;
if (databaseUrl === undefined || databaseUrl === '') {
  throw new Error('DATABASE_URL is required');
}

// The defaults match what the harness sets, so running this by hand reproduces a cell
// rather than something that only resembles one.
const scenario = process.env.SCENARIO ?? 'long_horizon';
const producerMode = process.env.PRODUCER_MODE ?? 'fixed';
const producerPacing = process.env.PRODUCER_PACING ?? 'harness';
const producerRate = number('PRODUCER_RATE', 800);
const producerBatchMax = number('PRODUCER_BATCH_MAX', 128);
const producerBatchMs = number('PRODUCER_BATCH_MS', 25);
const targetDepth = number('TARGET_DEPTH', 1000);
const workerCount = Math.max(1, Math.trunc(number('WORKER_COUNT', 32)));
const payloadBytes = number('JOB_PAYLOAD_BYTES', 256);
const workMs = number('JOB_WORK_MS', 1);
const sampleEveryS = Math.max(1, Math.trunc(number('SAMPLE_EVERY_S', 5)));

// One spare for the sampler's stats query and one for the producer, so a saturated worker
// pool never starves the telemetry. Telemetry that stalls under load reports a stall it
// caused itself.
const pool = new Pool({ connectionString: databaseUrl, max: workerCount + 2 });
await migrate(pool);

const queue = createQueue({ pool });
const pickup = new RollingHistogram(LATENCY_WINDOW_S, Date.now());

// Filled once. Building a fresh payload per job would measure this process rather than
// the queue.
const payload = { blob: 'x'.repeat(Math.max(1, payloadBytes - 16)) };

let enqueued = 0;
let completed = 0;
let lastDepth = 0;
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

async function insert(count: number): Promise<void> {
  if (count <= 0) {
    return;
  }
  await queue.enqueueBatch(
    QUEUE,
    Array.from({ length: count }, () => ({ payload })),
  );
  enqueued += count;
}

/**
 * Harness paced production, which is the default.
 *
 * Tokens are accumulated into a counter rather than each one awaiting its own insert. If a
 * batch ever takes longer than the token cadence, awaiting per token would pile the
 * callbacks up in memory and the adapter would grow while claiming to measure the queue. A
 * counter is bounded, and the debt still gets paid on the next pass.
 */
function startHarnessPacedProducer(): Promise<void> {
  let owed = 0;

  const reader = createInterface({ input: process.stdin });
  reader.on('line', (line) => {
    const count = parseEnqueueToken(line);
    if (count !== null) {
      owed += count;
    }
  });
  reader.on('close', () => {
    if (!running) {
      // Ordinary shutdown. SIGTERM already stopped the loops.
      return;
    }
    // The harness owns this stream, so its end means the harness is gone. Carrying on
    // would leave a process claiming jobs and holding a pool against a run that no
    // longer exists, which is exactly what happens when a hard kill reaches the client
    // and not the container.
    log('stdin closed with the run still going, shutting down');
    running = false;
    setTimeout(() => process.exit(0), SHUTDOWN_BUDGET_MS).unref();
  });

  return (async () => {
    while (running) {
      if (owed > 0) {
        const take = Math.min(owed, producerBatchMax);
        owed -= take;
        await insert(take);
        continue;
      }
      await sleep(Math.max(1, Math.min(producerBatchMs, 25)));
    }
  })();
}

/**
 * Local fixed rate production, for PRODUCER_PACING=adapter and for running by hand.
 *
 * The credit is computed from a fixed origin against real elapsed time. See rate.ts for
 * why the obvious version of this is wrong twice over.
 */
async function runLocalFixedProducer(): Promise<void> {
  const credit = createRateCredit({
    targetPerSecond: producerRate,
    now: () => Date.now(),
    maxPerTake: producerBatchMax,
  });

  while (running) {
    await insert(credit.take());
    await sleep(Math.max(1, producerBatchMs));
  }
}

/**
 * Depth target production, which the harness documents as diagnostic only and leaves to
 * the adapter. Depth comes from the sampler's own reading, so this tracks what the last
 * tick saw rather than querying on its own.
 */
async function runDepthTargetProducer(): Promise<void> {
  while (running) {
    const deficit = targetDepth - lastDepth;
    if (deficit > 0) {
      const take = Math.min(deficit, producerBatchMax);
      await insert(take);
      lastDepth += take;
    }
    await sleep(Math.max(1, producerBatchMs));
  }
}

function startProducer(): Promise<void> {
  if (producerMode === 'depth-target') {
    return runDepthTargetProducer();
  }
  if (producerPacing === 'harness') {
    return startHarnessPacedProducer();
  }
  return runLocalFixedProducer();
}

async function consume(id: number): Promise<void> {
  const workerId = `w${String(id)}`;

  while (running) {
    const batch = await queue.claim(QUEUE, {
      limit: CLAIM_BATCH,
      leaseMs: LEASE_MS,
      workerId,
    });

    if (batch.length === 0) {
      await sleep(5);
      continue;
    }

    const at = Date.now();
    for (const job of batch) {
      // Pickup latency is what the contract asks for: how long the job waited between
      // being inserted and a worker starting it, not how long the claim query took.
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
  // Aligned to the wall clock, so plots from different systems lay over each other
  // instead of being offset by whenever each process happened to start.
  let due = nextSampleBoundary(Date.now(), sampleEveryS);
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
    lastDepth = stats.ready;

    const [p50, p95, p99] = pickup.percentiles([50, 95, 99], at);
    const metrics: Metric[] = [
      { metric: 'claim_p50_ms', value: p50 ?? null, windowSeconds: LATENCY_WINDOW_S },
      { metric: 'claim_p95_ms', value: p95 ?? null, windowSeconds: LATENCY_WINDOW_S },
      { metric: 'claim_p99_ms', value: p99 ?? null, windowSeconds: LATENCY_WINDOW_S },
      {
        metric: 'enqueue_rate',
        value: (enqueued - lastEnqueued) / elapsed,
        windowSeconds: sampleEveryS,
      },
      {
        metric: 'completion_rate',
        value: (completed - lastCompleted) / elapsed,
        windowSeconds: sampleEveryS,
      },
      { metric: 'queue_depth', value: stats.ready, windowSeconds: 0 },
    ];

    writeLines(buildSamples({ system: SYSTEM, at: new Date(at), metrics }), (line) =>
      process.stdout.write(line),
    );

    lastAt = at;
    lastEnqueued = enqueued;
    lastCompleted = completed;
    due += sampleEveryS * 1000;
  }
}

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    log(`${signal} received, flushing`);
    running = false;
    // The contract allows five seconds. Anything still in flight is abandoned rather than
    // making the harness wait, and an abandoned lease expires on its own, which is the
    // whole point of the visibility timeout.
    setTimeout(() => process.exit(0), SHUTDOWN_BUDGET_MS).unref();
  });
}

log(
  `up: scenario=${scenario} mode=${producerMode} pacing=${producerPacing} ` +
    `rate=${String(producerRate)}/s workers=${String(workerCount)} sample=${String(sampleEveryS)}s ` +
    `histogram=${String(Math.round(pickup.bytes / 1024))}KiB`,
);

await Promise.all([
  startProducer(),
  emitSamples(),
  ...Array.from({ length: workerCount }, (_unused, i) => consume(i)),
]);

await pool.end();
process.exit(0);

# steadyq

> **Experimental, `0.x`, not recommended for production.**
>
> The interface can change without a deprecation path while the major stays at zero. It is
> tested, and being tested is not the same as being proven: it has run on one developer machine
> and in CI, never under a real workload for a sustained period. Any performance figure you find
> attached to this package is a provisional working note rather than a published measurement.

A durable job queue on PostgreSQL, built so the hot table stays small.

Most Postgres queues do not die from lack of throughput. They die from dead tuples piling
up faster than autovacuum clears them, which is what happens when a long transaction pins
the MVCC horizon. `steadyq` takes two rules seriously and everything else follows from
them. Finished jobs leave the hot table, and no transaction stays open while a worker does
I/O.

## Install

```bash
pnpm add steadyq pg
```

`pg` is a peer dependency. You pass in your own `Pool`, so there is never a second
connection pool in your process that you did not ask for.

If your own code names types from `pg`, add `@types/pg` yourself. This package already
depends on it so its own declarations resolve, but a direct import of `pg` in your code is
yours to type.

## Use

```ts
import { createQueue, migrate } from 'steadyq';
import { Pool } from 'pg';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
await migrate(pool);

const q = createQueue({ pool });

await q.enqueue('emails', { to: 'ada@example.com' });

const jobs = await q.claim('emails', { limit: 20, leaseMs: 30_000, workerId: 'w1' });
for (const job of jobs) {
  try {
    await send(job.payload);
    await q.ack(job);
  } catch (error) {
    await q.nack(job, { retryAt: new Date(Date.now() + 60_000), error: String(error) });
  }
}
```

Claim in a short transaction, do the work outside it, then finish in another short one.
That is not a style preference. A transaction held open across network I/O pins the MVCC
horizon and stops autovacuum from reclaiming anything, which is the failure this library is
shaped to avoid.

## How claiming works

A job is claimable when `available_at` is in the past. Claiming moves that column into the
future by the lease you asked for. There is no state column and no reaper process, because
an expired lease already means the job is available again.

`available_at` doubles as a fencing token. If your worker stalls past its lease and another
one picks the job up, your `ack` returns `false` instead of deleting work that is no longer
yours. Same for `nack`, which returns `lease-lost`, and `extendLease`, which returns `null`.

### What the lease costs you when a worker dies

Not having a reaper process is not free, and this is the bill. A job claimed by a worker that
then dies is invisible to every other worker until its lease expires, so the delay on that job
is up to `leaseMs`, however many workers are idle and waiting.

That is measurable rather than theoretical. Running the
[long-horizon benchmark harness](https://github.com/hardbyte/postgresql-job-queue-benchmarking)
with every active connection terminated twice a second, pickup p99 in the phase after the
terminations came out at exactly 30,000 ms across three separate runs, which was exactly the
`leaseMs` in use. Throughput was unaffected: the queue still completed the full offered load,
because the affected jobs were a small share of it. It is a tail latency cost, not a
throughput cost.

So `leaseMs` is a straight trade. Short means a crashed worker's jobs come back quickly and a
slow worker loses its lease while still working, which is safe (the fence stops it acking) but
wasteful. Long means the opposite. Pick it from how long your work actually takes, then decide
whether the crash delay it implies is acceptable, and use `extendLease` for the outliers rather
than sizing the lease for them.

## API

| Call                                             | What it does                                                    |
| ------------------------------------------------ | --------------------------------------------------------------- |
| `migrate(pool, { schema })`                      | Applies pending migrations under an advisory lock. Idempotent.  |
| `createQueue({ pool, schema, now, onComplete })` | Builds a queue handle. Nothing else opens connections.          |
| `enqueue(queue, payload, opts)`                  | Adds one job. Returns `{ id, deduped }`.                        |
| `enqueueBatch(queue, items)`                     | Adds many in one statement. Returns `{ ids, deduped }`.         |
| `claim(queue, { limit, leaseMs, workerId })`     | Takes up to `limit` jobs and leases them.                       |
| `ack(job)`                                       | Removes the job and archives it. `false` if the lease was lost. |
| `nack(job, { retryAt, error })`                  | Reschedules, or retires the job when attempts run out.          |
| `fail(job, { reason })`                          | Retires the job now, whatever the attempt count says.           |
| `extendLease(job, ms)`                           | Pushes the deadline out. Returns the job with the new fence.    |
| `stats(queue)`                                   | `ready`, `leased`, and the oldest enqueue time still queued.    |

`enqueueBatch` returns the ids it created rather than one result per input position,
because SQL guarantees nothing about the order of `RETURNING` rows. If you need to know the
fate of one specific item, enqueue that item on its own.

Job ids are Postgres `bigint` and come back as strings. They are never converted to
`number`.

## Deduplication

Pass a `dedupeKey` and a second job with the same key on the same queue collapses onto the
first, which keeps its original payload. Dedupe means "already queued", not "overwrite what
is queued". The key only holds while the job is alive, so once it finishes the same key can
be used again.

The conflict is resolved with `ON CONFLICT DO NOTHING` and a read, not `DO UPDATE`. A no-op
update would write a new tuple version on every duplicate, and keeping dead tuples out of
the hot table is the point.

## Enqueueing inside your own transaction

Pass a `PoolClient` as `executor` and the insert joins the transaction you already have
open. That is what makes the outbox pattern possible: the row saying the work exists and
the job that performs it either both land or neither does.

```ts
const client = await pool.connect();
try {
  await client.query('BEGIN');
  await recordTheThing(client);
  await q.enqueue('deliveries', { thing: id }, { executor: client });
  await client.query('COMMIT');
} finally {
  client.release();
}
```

`claim`, `ack`, `nack`, `fail` and `extendLease` take no executor on purpose. Holding a
caller transaction open around those is what pins the MVCC horizon and causes the bloat
this library is shaped to avoid.

## Ordering per key

Pass `ordered: true` to a claim and no two jobs sharing a `partitionKey` are ever in
flight at the same time, so a consumer sees the events of one key in the order they
were queued. Jobs with no `partitionKey` are unaffected.

```ts
const jobs = await q.claim('deliveries', {
  limit: 20,
  leaseMs: 30_000,
  workerId: 'w1',
  ordered: true,
});
```

Ordering costs parallelism, which is why it is asked for per claim rather than
imposed on a queue. An ordered batch can also come back shorter than the limit, since
at most one job per partition is handed out at a time.

Under the hood this takes two statements in one transaction: the candidate partitions
are locked, then the claim runs with a snapshot fresh enough to see every claim anyone
else has committed. A single statement cannot do it. Each statement gets its own
snapshot under READ COMMITTED, so two concurrent claims would both see a partition as
free, and an advisory lock inside the statement is released before the worker even
starts on the job.

## Retention

Completed and failed jobs go to `steadyq_history`, which is partitioned by day. Partitions
are created on the first finish of each day, so nothing needs to be scheduled. Drop old
data with `dropHistoryBefore(pool, schema, cutoff)`, which drops whole partitions and
leaves no dead tuples behind. A `DELETE` would.

Pass `onComplete: 'delete'` to `createQueue` if you do not want history at all.

## Delivery guarantees

At least once. A worker that dies between doing the work and calling `ack` will see the job
again when its lease expires, so your handler has to tolerate being run twice for the same
job. Exactly once is not on offer, and cannot be without cooperation from whatever the
handler talks to.

## Testing against it

Every timestamp comes from an injectable clock, in JavaScript and in SQL. Pass `now` to
`createQueue` and lease expiry becomes a pure function of a clock you control, with no
waiting in your tests.

```ts
let clock = new Date('2026-07-25T10:00:00.000Z');
const q = createQueue({ pool, now: () => clock });
await q.claim('emails', { limit: 1, leaseMs: 30_000, workerId: 'a' });

clock = new Date('2026-07-25T10:00:31.000Z');
// The lease is gone and the job is claimable again, without a single sleep.
```

## Requirements

Node 22 or newer, PostgreSQL 15 or newer. Tested against Postgres 15, 16 and 17.

## License

MIT

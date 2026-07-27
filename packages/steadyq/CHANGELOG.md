# Changelog

## 0.1.3

Documentation only again, and the reason is worth a version number: the README now says out loud
that this is experimental, that the major staying at zero means the interface can change without
a deprecation path, and that it is not recommended for production.

The distinction it draws is the one that was missing. This package is tested, and being tested is
not the same as being proven. It has run on one developer machine and in CI, never under a real
workload for a sustained period, and any performance figure attached to it is a provisional
working note rather than a published measurement.

Nothing in the code changed between 0.1.2 and this.

## 0.1.2

Documentation only. No change to the code, and no reason to upgrade unless you want the
README that ships with it.

What that README now says, which it did not before: having no reaper process is one of the
design points here, and the bill for it is that a job held by a worker that dies stays
invisible until its lease expires, however many workers sit idle waiting. Running the
long-horizon benchmark harness with every active connection terminated twice a second put a
number on it, pickup p99 in the phase after the terminations came out at exactly the leaseMs
in use across three separate runs, with throughput unaffected. A tail latency cost rather
than a throughput one, which is the distinction anyone choosing a lease duration needs.

First release published from CI through npm trusted publishing, so there is no long lived
token behind it and it carries provenance.

## 0.1.1

Fixes a defect in 0.1.0 that hit the first TypeScript consumer.

The published declaration files import types from `pg`, and `pg` does not ship its own: they
live in `@types/pg`. With that package only a development dependency, a consumer who ran
`pnpm add steadyq pg` got three compile errors out of `steadyq`'s own `.d.ts` files. It is a
regular dependency now, so a TypeScript consumer needs nothing extra.

Found by installing 0.1.0 from the registry into a clean directory and compiling against it,
which is the only check that would have caught it. Nothing in the repository could: the
workspace has `@types/pg` available everywhere.

No runtime change.

## 0.1.0

First release.

A durable job queue on PostgreSQL, with no extensions and no other infrastructure. The design
brief was sustained operation rather than peak throughput, since queues of this kind rarely die
from lack of speed and usually die from dead tuples piling up faster than autovacuum can clear
them.

### What it does

- `enqueue` and `enqueueBatch`, with optional deduplication per queue, and an optional executor
  so an insert can join a transaction the caller already owns. That last one is what makes the
  outbox pattern possible.
- `claim` in batches through `FOR UPDATE SKIP LOCKED`, with optional ordering so no two jobs
  sharing a partition key are ever in flight at once.
- `ack`, `nack`, `fail` and `extendLease`, all fenced on `available_at`, so a worker that stalled
  past its lease cannot finish work another worker now owns.
- A day partitioned history, so retention drops partitions rather than deleting rows.
- `stats` reporting ready, leased and the age of the oldest queued job.

### Two design choices worth knowing before adopting it

**The contract is a visibility timeout, not a state machine.** A job is claimable when
`available_at` is in the past, and claiming pushes that column into the future. There is no
state column and no reaper process, because an expired lease already means the job is available
again.

**Finished jobs leave the hot table.** They are deleted and their outcome is appended to the
history. That is what keeps the working set small, and it is why `DROP PARTITION` is the
retention mechanism.

### What it asks of you

Claim in a short transaction, do the work outside any transaction, finish in another short one.
Holding a transaction open across your work pins the MVCC horizon and stops vacuum reclaiming
anything, which is the failure this library is shaped to avoid and which it cannot prevent on
your behalf.

### Verified

68 tests against real PostgreSQL through Testcontainers, on Node 22 and 24 by Postgres 15, 16
and 17. Worker exclusivity, the lease fence and per partition ordering are each verified by
mutation: removing the mechanism makes its test fail.

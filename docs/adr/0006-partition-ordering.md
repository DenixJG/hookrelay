# 6. Per partition ordering, and why one statement cannot do it

## Context

Some consumers need the events of one subscriber in the order they happened. `FOR UPDATE SKIP
LOCKED` deliberately hands different rows to different workers, which is what makes it fast
and what makes it unordered.

## Decision

Ordering is opt in per claim, because it costs parallelism. With it on, no two jobs sharing a
`partitionKey` are ever in flight at once.

It takes two statements in one transaction. The candidate partitions are locked with advisory
locks in the first, and the claim runs in the second.

## Consequences

The design was wrong three times before it was right, and each mistake is worth recording
because each one would have passed a casual test.

An advisory lock alone orders nothing. `pg_try_advisory_xact_lock` releases when the statement
commits, so it holds a partition for the duration of the claim and not while a worker
processes the job, which is the window that matters.

A single statement cannot do it either. Under READ COMMITTED every statement gets its own
snapshot, so two concurrent claims both evaluate the in flight check against a view from
before the other committed, and both see the partition as free. Locking in one statement and
claiming in the next gives the second statement a snapshot that sees everything committed,
while the transaction scoped lock keeps anybody else from being halfway through.

The lock call must not sit in a `WHERE` clause. Expression evaluation order is not guaranteed
there, so locks can be taken for rows that are never returned, and a condition like `... OR
true` next to it lets the planner skip the call entirely and take no locks at all while
looking like it does. This is documented on the Postgres mailing list and it still caught us.

Inside the claim, `DISTINCT ON` collapses candidates to one per partition before the lock is
asked for, because the advisory lock is re-entrant within a transaction: two rows of one
partition would both pass the try and both be claimed, breaking the order inside a single
worker's own batch.

The accepted cost is that an ordered batch can come back shorter than the limit asked for,
which costs a worker nothing.

The invariant is asserted against Postgres after every claim rather than by instrumenting the
workers. Reading the order of log lines cannot measure it: the in flight window ends when the
`ack` commits, so another worker legitimately starts before the first one writes its own end
line, and the log shows an overlap that did not happen. All three mechanisms are verified by
mutation, and removing any one of them makes the test fail.

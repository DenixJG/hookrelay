# 1. PostgreSQL as the only infrastructure

## Context

Delivering webhooks reliably needs a durable queue. The usual answer is to add Redis or
Kafka, which means another service to run, monitor, back up and reason about during an
incident.

Postgres backed queues have a reputation for falling over. That reputation is earned, but
the cause is usually misdiagnosed. They rarely die from lack of throughput. They die from
dead tuples accumulating faster than autovacuum can reclaim them, and the dominant cause of
that is a long running transaction pinning the MVCC horizon. Contention on MultiXact SLRU
and WAL volume make it worse but do not cause it.

## Decision

PostgreSQL is the only infrastructure dependency. No Redis, no Kafka, no extensions.

Two rules make it viable, and both are requirements rather than aspirations.

The hot table is bounded by construction. A finished job is deleted and its outcome is
appended to a history table partitioned by day, whose old partitions are dropped rather
than deleted. `DROP PARTITION` leaves no dead tuples, a retention `DELETE` does.

No transaction stays open across network I/O. Claiming happens in a short transaction that
does nothing else, the delivery happens outside any transaction, and finishing happens in
another short one.

## Consequences

There is a ceiling, and pretending otherwise would be the dishonest part. Published
figures for this class of queue put the peak somewhere in the tens of thousands of jobs per
second on well provisioned hardware, and this project has not measured its own peak yet.

What has been measured is the failure mode. `apps/bench` churns three thousand jobs and
shows a `VACUUM` reclaiming all of it, then reproduces the spiral by holding a transaction
open and shows the same `VACUUM` reclaiming nothing. That is the claim, tested, with its
counterexample as the control.

Operationally the payoff is large. One backup covers the queue and the data. One
transaction can span an application write and the job that acts on it, which is what makes
the outbox pattern possible at all. See [ADR 7](0007-ingestion-idempotency.md).

# 10. Retention, and the one table that has to be deleted from

## Context

ADR 1 makes a rule of it: old data leaves by dropping a partition, because `DROP PARTITION`
leaves no dead tuples and a retention `DELETE` does. That rule is a large part of why this design
is defensible at all.

Three tables accumulate. `steadyq_history` already had `dropHistoryBefore`, exported and tested,
which nothing in this application ever called. `hookrelay_delivery_attempts` had nothing.
`hookrelay_idempotency` had nothing, and the design publishes a 24 hour retention window for it
because the IETF idempotency draft asks implementations to state one, so that published number
was not true.

## Decision

Two of the three follow the rule. `hookrelay_delivery_attempts` is partitioned by
`attempted_at`, so `dropAttemptPartitionsBefore` drops whole days and touches no rows.
`steadyq_history` already worked that way.

`hookrelay_idempotency` is purged with a bounded `DELETE`, and that is not a shortcut. It cannot
be partitioned. Postgres requires a unique constraint on a partitioned table to include every
partition key column:

```
ERROR:  unique constraint on partitioned table must include all partitioning columns
DETAIL:  PRIMARY KEY constraint on table "t" lacks column "created_at"
         which is part of the partition key.
```

Partitioning by `created_at` would therefore force a primary key of
`(tenant_id, key, created_at)`. That permits the same key in two partitions, which is exactly the
thing this table exists to prevent. The choice is between a guarantee and a retention mechanism,
and the guarantee wins.

So the delete stays, and it is bounded. `purgeIdempotencyBefore` removes at most a batch per
call and returns how many it took, leaving the loop to the caller. Each call is one short
transaction. Putting the loop inside the function would make it one long one, and holding a
snapshot open is the failure this codebase is arranged around.

A supporting index on `created_at` comes with it, in migration 3. Without it the delete is a
sequential scan over a table with no ceiling on its size, which is not what a retention job
should cost.

## Consequences

The idempotency table leaves dead tuples behind, and it is the only place here that does. That is
survivable for the same reason everything else is: autovacuum reclaims them as long as nothing
holds the horizon, and the table stays small if the purge runs regularly. It is worth watching
rather than ignoring, and `pgstattuple` on that one table is the check.

Nothing calls any of these yet. Where periodic work lives is a separate decision and there is no
scheduler in the system, which is itself a consequence of ADR 1 having been satisfied so far by
never needing one. Retention is the first thing that does need one. Whatever it turns out to be,
these three functions are deliberately callable from anywhere: they take a `Queryable` and a
cutoff and decide nothing about when they run.

The rule from ADR 1 now has a documented exception rather than a quiet one. A reader who takes
"no retention DELETE anywhere" at face value would be wrong about one table, and finding that out
from the code rather than from here would be worse.

# 2. Visibility timeout instead of a state column

## Context

A job queue has to record which jobs are being worked on. The obvious model is a `state`
column moving through `ready`, `leased` and `done`, with a separate process that finds
leases which expired because a worker died.

## Decision

A job is claimable when `available_at` is in the past. Claiming means pushing that column
into the future by the lease duration. There is no state column.

`leased_by` and `leased_at` exist only as information for the admin API and take no part in
the decision to claim.

## Consequences

The reaper process disappears entirely. An expired lease already means the job is available
again, so a worker that dies leaves nothing to rescue and there is no second moving part to
deploy, monitor or get wrong.

One column governs claimability, so the hot index has a single purpose and the claiming
update is narrow.

The semantics are the same as SQS, which means they need no explaining.

`available_at` also turned out to be usable as a fencing token, which was not the reason for
the design but is the most valuable thing to come out of it. A reclaim moves the column, so a
worker that stalled past its lease finds that its `ack` matches no row and returns false
instead of deleting work another worker now owns. Without it, a slow worker can mark as
delivered something that another worker is delivering at that moment.

The cost is that "how many jobs are in flight" is a time dependent question rather than a
column lookup. That shows up in the stats query and nowhere else.

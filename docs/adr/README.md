# Architecture decisions

One file per decision. A record explains what was decided, what the alternatives were, and
what it costs. Records are not edited once merged. A decision that turns out wrong gets a new
record superseding the old one, so the reasoning stays readable in order.

| Number                                | Decision                                                        |
| ------------------------------------- | --------------------------------------------------------------- |
| [0001](0001-postgres-only.md)         | PostgreSQL as the only infrastructure, and what makes it viable |
| [0002](0002-visibility-timeout.md)    | Visibility timeout instead of a state column                    |
| [0003](0003-standard-webhooks.md)     | Standard Webhooks rather than a homegrown signature             |
| [0004](0004-at-least-once.md)         | At-least-once, and what that asks of the receiver               |
| [0005](0005-ssrf-defence.md)          | SSRF defence, and the window most implementations leave open    |
| [0006](0006-partition-ordering.md)    | Per partition ordering, and why one statement cannot do it      |
| [0007](0007-ingestion-idempotency.md) | Ingestion idempotency, and the transactional outbox             |
| [0008](0008-benchmark-methodology.md) | Benchmark methodology, and success declared before measuring    |
| [0009](0009-supply-chain.md)          | pnpm only, and the supply chain posture                         |
| [0010](0010-retention.md)             | Retention, and the one table that has to be deleted from        |

Three of these are worth reading even if you skip the rest, because each one records a design
that was wrong first and says how it was found out: [0005](0005-ssrf-defence.md) on the
address pinning that undici silently defeats, [0006](0006-partition-ordering.md) on the three
attempts it took to order a partition correctly, and
[0007](0007-ingestion-idempotency.md) on why reserving an idempotency key cannot happen inside
the transaction it guards.

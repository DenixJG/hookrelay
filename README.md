# hookrelay

> **Experimental. Nothing here is a stable release.**
>
> Versions are `0.x` and they mean it: interfaces can change without a deprecation path, and
> `steadyq` is not recommended for production yet. The benchmark numbers in this repository are
> provisional working notes, not a published comparison, and they have not been offered to
> anybody or reviewed by anybody outside it. Read them as a record of what has been tried so
> far, and please do not cite them.

Reliable webhook delivery on PostgreSQL, with no other infrastructure.

An event goes in over HTTP and comes out as a signed webhook that an independent implementation
validates. Retries with backoff, idempotency, ordering per subscriber, a dead letter queue you
can query and replay, and a defence against being used to reach the inside of your own network.

## The bet

Delivering webhooks properly is harder than it looks, and the usual answer is to add Kafka or
Redis to the stack.

Postgres backed queues rarely die from lack of throughput. They die from dead tuples piling up
faster than autovacuum can clear them, which is what happens when a long transaction pins the
MVCC horizon. So the bet here is a different one, and it is two rules rather than a hope:

**The hot table is bounded by construction.** A finished job is deleted and its outcome is
appended to a day partitioned history, whose old partitions are dropped rather than deleted.
`DROP PARTITION` leaves no dead tuples. A retention `DELETE` does.

**No transaction stays open across network I/O.** Claim in a short transaction, deliver outside
any transaction, finish in another short one.

That claim is checked rather than asserted, and the checking found its limit. The hot table stays
bounded while the queue is keeping up and while vacuum is allowed to work. Neither rule protects
against something else in the database holding a transaction open, and under one that does, steadyq
degrades like anything else would. What it does then is recover completely once the transaction
goes away. See [what has been measured](#what-has-been-measured).

## How an event becomes a webhook

```mermaid
flowchart LR
  P[Producer] -->|"POST /v1/events"| A[api]
  A -->|one transaction| DB[(PostgreSQL)]
  W[worker] -->|claim, short tx| DB
  W -->|signed POST| R[Receiver]
  R -->|2xx| W
  W -->|ack, short tx| DB
  O[Operator] -->|list dead, retry| A
```

The single transaction in the ingest is the point. The event row, one delivery row per matching
subscription and one queue job each all land together or none of them does, so there is never a
window where an event exists and nothing will ever deliver it.

## What a delivery goes through

```mermaid
stateDiagram-v2
  [*] --> pending
  pending --> delivered: 2xx
  pending --> failed: 4xx other than 408, 425, 429
  pending --> pending: retryable, backoff with full jitter
  pending --> dead: attempts exhausted
  dead --> pending: manual retry
  failed --> pending: manual retry
  delivered --> [*]
```

`failed` and `dead` are kept apart deliberately. `failed` is the receiver rejecting the message,
so retrying changes nothing until somebody acts. `dead` is having run out of attempts, which is
the candidate for a manual retry. Merging them would fill the dead letter queue with things
there is no point retrying.

## Components

| Package              | What it is                                                                                                      |
| -------------------- | --------------------------------------------------------------------------------------------------------------- |
| `packages/steadyq`   | Durable job queue on Postgres with a bounded hot table. Publishable to npm, knows nothing about webhooks.       |
| `packages/core`      | The domain: schema, subscriptions, ingestion, signing, delivery policy, SSRF safe HTTP client, circuit breaker. |
| `packages/telemetry` | Prometheus gauges and trace context, kept out of the domain.                                                    |
| `apps/api`           | Event ingestion, subscription management, delivery inspection and replay.                                       |
| `apps/worker`        | Delivery: signing, retries, backoff, quarantine.                                                                |
| `apps/e2e`           | The round trip, and the dead letter path an operator actually walks.                                            |
| `apps/bench`         | The reclamation check, run on demand rather than on every push.                                                 |
| `apps/bench-adapter` | The steadyq adapter for a third party benchmark harness.                                                        |
| `apps/retention`     | Drops old partitions and purges expired idempotency keys. Its own process on purpose.                           |

## What has been measured

**Reclamation.** `apps/bench` churns three thousand jobs through the queue, then asks whether a
`VACUUM` can reclaim what the churn produced.

| Check                                          | Result                                       |
| ---------------------------------------------- | -------------------------------------------- |
| 3000 jobs through the queue                    | hot table at 0 rows, all 3000 archived       |
| `VACUUM` after the churn                       | dead tuples 0, live tuples 0, space returned |
| The same `VACUUM` with a long transaction open | **nothing reclaimed**                        |
| That transaction closed                        | everything reclaimed                         |

The third row is the documented failure mode, reproduced on purpose as a control. A check that
only ever passes is not evidence, and the only reason this queue does not live in that state is
the second of the two rules above.

**Tests.** 335 tests across nine packages against real PostgreSQL through Testcontainers, on a
matrix of Node 22 and 24 by Postgres 15, 16 and 17. Every timestamp comes from an injected
clock, in JavaScript and in SQL, so there is not one `sleep` in the suite.

Three guarantees are verified by mutation rather than assumed. Removing `SKIP LOCKED` makes
eight workers claim 200 jobs 684 times. Removing the lease fence lets a stalled worker delete
another worker's job. Removing any one of the three mechanisms behind per partition ordering
makes the ordering test fail.

**The third party harness, provisionally.** The five chaos scenarios and one shortened pressure
cell of the [long-horizon queue benchmark](https://github.com/hardbyte/postgresql-job-queue-benchmarking)
have been run with steadyq against pg-boss and river, on one machine, one afternoon.

No number from that is quoted here on purpose. It is a working note, it has not been offered
upstream or reviewed by anybody, and the document itself spends more words on what its numbers do
not support than on what they do. If you want to know what happened, read
[the run](docs/bench/2026-07-27-same-box-run.md), including the cell where pg-boss holds out more
than twice as long as steadyq, the claim about the hot table that was withdrawn after four
experiments failed to reproduce it, and the two cells thrown away for measuring the machine rather
than the queue.

**What has not been measured.** Three of the four pressure scenarios, which is where the bounded
hot table would be tested over hours rather than minutes: upstream runs them for 130 to 370
minutes per system. pgmq, the system closest to steadyq in contract, because its extension needs a
different Postgres image, so steadyq has not been compared against its own contract class. And
river at a load it can actually sustain. See [ADR 8](docs/adr/0008-benchmark-methodology.md).

## Running it

Requires Docker. Everything else lives in the containers.

```bash
docker compose up -d --build

# Create a tenant and print an API key. There is no route for this on purpose:
# issuing the first credential is an operator action.
docker compose exec api node apps/api/src/bootstrap.ts acme "Acme Inc"
```

With the printed token:

```bash
TOKEN=hrk_...

curl -X POST localhost:3000/v1/subscriptions \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"url":"https://your-endpoint.example.com/hook"}'

curl -X POST localhost:3000/v1/events \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -H 'idempotency-key: whatever-you-like' \
  -d '{"type":"invoice.paid","data":{"total":99}}'
```

Send the same `Idempotency-Key` twice and the second call replays the first response instead of
queueing anything again. The worker logs one JSON line per attempt with the status, the reason
and the duration:

```bash
docker compose logs -f worker
```

When a receiver breaks, the deliveries end up in the dead letter queue and can be replayed once
it is fixed:

```bash
curl "localhost:3000/v1/deliveries?state=dead" -H "authorization: Bearer $TOKEN"
curl -X POST "localhost:3000/v1/deliveries/$ID/retry" -H "authorization: Bearer $TOKEN"
```

Prometheus metrics are on `:9464/metrics` in both processes.

The compose file sets `UNSAFE_ALLOW_LOCAL_TARGETS=true`, because destinations inside a compose
network are private addresses. It prints a warning at start up and must never be set anywhere
real.

## Developing

Requires Node 22 or newer and pnpm (`corepack enable pnpm`). npm is not supported: the
`packageManager` field makes corepack reject it.

```bash
pnpm install
pnpm test                              # Real Postgres through Testcontainers, no mocks
pnpm lint && pnpm typecheck
pnpm --filter @hookrelay/bench bench   # The reclamation check, about 40 seconds
```

The processes run TypeScript straight from source, with no build step. Only `steadyq` is
compiled, and only because it gets published.

Because Node strips types rather than transforming them, syntax that generates code is off
limits: no parameter properties, no enums, no namespaces. `erasableSyntaxOnly` is on, so the
compiler refuses that syntax instead of letting a process fail at start up while the tests pass.

`pnpm install` points `core.hooksPath` at `.githooks`, so commit messages are checked against
Conventional Commits before they land. CI checks them again on every pull request, since a local
hook can be skipped with `--no-verify`.

Branches follow git flow. Work happens on `feature/*` off `develop`, and `main` only receives
releases, tagged `vX.Y.Z`.

## Reading the design

The design document is [`docs/design/hookrelay.md`](docs/design/hookrelay.md) and the decisions
are in [`docs/adr/`](docs/adr/). Three of those records exist because the design was wrong the
first time, and they say how that was found out, which is the most useful thing in the
repository: [address pinning](docs/adr/0005-ssrf-defence.md),
[per partition ordering](docs/adr/0006-partition-ordering.md) and
[idempotency](docs/adr/0007-ingestion-idempotency.md).

## License

MIT

# hookrelay

Reliable webhook delivery on PostgreSQL, with no other infrastructure.

> Status: under construction. The design lives in
> [`docs/design/hookrelay.md`](docs/design/hookrelay.md) and the architecture decisions in
> [`docs/adr/`](docs/adr/). This README gets rewritten once phase 1 works.

## Why

Delivering webhooks properly is harder than it looks. You need retries with backoff,
idempotency, a plan for endpoints that stay down for hours, ordering per subscriber, and
a way to keep one poison message from blocking everything behind it. The usual answer is
to add Kafka or Redis to the stack.

Postgres-backed queues rarely die from lack of throughput. They die from dead tuples
piling up faster than autovacuum can clear them, which is what happens when a long
transaction pins the MVCC horizon. So the bet here is a different one. Keep the hot
table small by construction, never hold a transaction open while waiting on the network,
and then go measure whether that actually holds. The measurement runs on a third-party
benchmarking harness instead of one written for this repo, because a benchmark you wrote
yourself proves very little.

Deliveries follow the [Standard Webhooks](https://www.standardwebhooks.com/) spec, so
receivers can verify them with the official libraries instead of trusting a homegrown
HMAC scheme.

## Components

| Package            | What it is                                                                                                |
| ------------------ | --------------------------------------------------------------------------------------------------------- |
| `packages/steadyq` | Durable job queue on Postgres with a bounded hot table. Publishable to npm, knows nothing about webhooks. |
| `apps/api`         | Event ingestion and admin API.                                                                            |
| `apps/worker`      | Delivery process: signing, retries, circuit breaking.                                                     |
| `bench`            | Adapter for the public benchmarking harness, plus test receivers.                                         |

## Development

Requires Node 22 or newer and pnpm (run `corepack enable pnpm`). npm is not supported.
The `packageManager` field makes corepack reject it.

```bash
pnpm install
docker compose up -d   # Postgres
pnpm test
```

`pnpm install` points `core.hooksPath` at `.githooks`, so commit messages are
checked against Conventional Commits before they land. CI checks them again on
every pull request, since a local hook can be skipped with `--no-verify`.

Branches follow git flow. Work happens on `feature/*` off `develop`, and `main`
only receives releases, tagged `vX.Y.Z`.

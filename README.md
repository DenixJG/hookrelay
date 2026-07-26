# hookrelay

Reliable webhook delivery on PostgreSQL, with no other infrastructure.

> Status: phase 1 complete. An event goes in over HTTP and comes out as a signed
> webhook. The design lives in [`docs/design/hookrelay.md`](docs/design/hookrelay.md)
> and the architecture decisions in [`docs/adr/`](docs/adr/).

## Why

Delivering webhooks properly is harder than it looks. You need retries with backoff,
idempotency, a plan for endpoints that stay down for hours, ordering per subscriber, and
a way to keep one poison message from blocking everything behind it. The usual answer is
to add Kafka or Redis to the stack.

Postgres-backed queues rarely die from lack of throughput. They die from dead tuples
piling up faster than autovacuum can clear them, which is what happens when a long
transaction pins the MVCC horizon. So the bet here is a different one. Keep the hot table
small by construction, never hold a transaction open while waiting on the network, and
then go measure whether that actually holds. The measurement runs on a third-party
benchmarking harness instead of one written for this repo, because a benchmark you wrote
yourself proves very little.

Deliveries follow the [Standard Webhooks](https://www.standardwebhooks.com/) spec, and the
test suite proves it by verifying our signatures with the official library rather than with
our own verifier.

The claim about the hot table is checked rather than asserted. `apps/bench` churns three
thousand jobs and shows a VACUUM reclaiming all of it, and then reproduces the documented
failure mode, a long transaction pinning the MVCC horizon, and shows the same VACUUM
reclaiming nothing. The only reason the queue does not live in that state is that it never
holds a transaction open across its work.

```bash
pnpm --filter @hookrelay/bench bench
```

## Components

| Package            | What it is                                                                                                |
| ------------------ | --------------------------------------------------------------------------------------------------------- |
| `packages/steadyq` | Durable job queue on Postgres with a bounded hot table. Publishable to npm, knows nothing about webhooks. |
| `packages/core`    | The domain: schema, subscriptions, ingestion, signing, delivery policy, SSRF-safe HTTP client.            |
| `apps/api`         | Event ingestion and subscription management.                                                              |
| `apps/worker`      | Delivery: signing, retries, backoff.                                                                      |
| `apps/e2e`         | The round trip, from an HTTP request to a verified signature.                                             |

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

The response reports how many deliveries were queued. Send the same
`Idempotency-Key` twice and the second call replays the first response instead of
queueing anything again. The worker logs one JSON line per delivery attempt, with the
status, the reason and how long it took:

```bash
docker compose logs -f worker
```

The compose file sets `UNSAFE_ALLOW_LOCAL_TARGETS=true`, because destinations inside a
compose network are private addresses. It prints a warning on start and must never be set
anywhere real.

## Developing

Requires Node 22 or newer and pnpm (run `corepack enable pnpm`). npm is not supported: the
`packageManager` field makes corepack reject it.

```bash
pnpm install
pnpm test        # Real Postgres through Testcontainers, no mocks
pnpm lint
pnpm typecheck
```

The processes run TypeScript straight from source, with no build step. Only `steadyq` is
compiled, and only because it gets published.

Because Node strips types rather than transforming them, syntax that generates code is off
limits: no parameter properties, no enums, no namespaces. `erasableSyntaxOnly` is on, so the
compiler refuses that syntax instead of letting a process fail at start up while the tests
pass.

`pnpm install` points `core.hooksPath` at `.githooks`, so commit messages are checked
against Conventional Commits before they land. CI checks them again on every pull request,
since a local hook can be skipped with `--no-verify`.

Branches follow git flow. Work happens on `feature/*` off `develop`, and `main` only
receives releases, tagged `vX.Y.Z`.

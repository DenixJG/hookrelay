# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

pnpm only. The `packageManager` field makes corepack reject npm and yarn.

```bash
pnpm install                       # also points core.hooksPath at .githooks
pnpm test                          # every package, real Postgres via Testcontainers
pnpm lint                          # eslint, type aware rules
pnpm typecheck                     # tsc --noEmit per package
pnpm format:check                  # prettier, checked in CI
pnpm build                         # only steadyq compiles; everything else runs from source
```

Per package, from the repo root:

```bash
pnpm --filter @hookrelay/core test                          # one package
pnpm --filter @hookrelay/core test test/ingest.test.ts      # one file
pnpm --filter @hookrelay/core test -t 'name of the case'    # one case
pnpm --filter steadyq test
pnpm --filter @hookrelay/bench bench                        # reclamation check, ~40s, not in pnpm test
```

Tests need a working Docker socket. Each package's `test/global-setup.ts` starts one container and
publishes its DSN; `test/helpers/db.ts` then gives every test file its own schema, so files run in
parallel against that single container. To pin a Postgres version:
`HOOKRELAY_POSTGRES_IMAGE=postgres:15-alpine` for everything, `STEADYQ_POSTGRES_IMAGE` for
`packages/steadyq` (it has its own variable because it must not know the word hookrelay).

Running the stack:

```bash
docker compose up -d --build
docker compose exec api node apps/api/src/bootstrap.ts acme "Acme Inc"   # prints an API key
docker compose logs -f worker                                            # one JSON line per attempt
```

## Architecture

Four processes over one PostgreSQL database, no other infrastructure. `apps/api` ingests and
serves the admin surface, `apps/worker` delivers, `apps/retention` drops old partitions,
`packages/core` is the whole domain and `packages/steadyq` is the queue underneath it.

Two invariants hold the design up. Break either and the project loses its reason to exist:

1. **The hot table is bounded by construction.** A finished job is deleted from
   `steadyq_jobs` and its outcome appended to `steadyq_history`, partitioned by day.
   Retention drops partitions; it never deletes rows from an unbounded table. The one
   exception is `hookrelay_idempotency`, which cannot be partitioned without breaking its own
   primary key (see `docs/adr/0010-retention.md`) and so has an index to make the DELETE cheap.
2. **No transaction stays open across network I/O.** Claim in a short transaction, deliver
   outside any transaction, finish in another short one. `apps/worker/src/loop.ts:runOnce` is
   that shape, and nothing may widen it.

**Ingestion is a transactional outbox.** `ingestEvent` writes the event row, one delivery row
per matching subscription, and one queue job each inside one transaction, by passing the
`PoolClient` as steadyq's `executor`. There is never a window where an event exists and nothing
will deliver it.

**The api never reads a steadyq table.** `hookrelay_deliveries` carries the operator visible
state; steadyq's schema is a published package's private business. Keep it that way.

**Delivery state.** `pending → delivered | failed | dead`. `failed` is the receiver rejecting
the message, `dead` is attempts exhausted. They stay separate so the dead letter queue is worth
querying. `packages/core/src/delivery/policy.ts` owns the classification and the backoff.

**Ordering and quarantine.** Per partition ordering lives in steadyq, opt in per claim
(`claim(..., { ordered: true })`), and needs all three of its mechanisms: advisory locks in a
first statement, the `NOT EXISTS` in a second, and `DISTINCT ON`. The circuit breaker lives in
hookrelay because it is a property of the subscription; opening it defers that subscription's
jobs rather than touching `status`, so no event is dropped.

**SSRF defence is in `net/connector.ts`, not in a URL check.** undici re-resolves the hostname
when it opens the socket, which defeats resolve-then-validate. The connector resolves, asserts
every answer, and hands the base connector an address with `servername` preserved. Redirects are
not followed. `UNSAFE_ALLOW_LOCAL_TARGETS=true` is compose-only and warns at startup.

**Telemetry stays at the edges.** `packages/core` never imports OpenTelemetry; the traceparent
rides through the queue payload as an opaque string.

Read `docs/design/hookrelay.md` for the whole picture and `docs/adr/` for the decisions. ADRs
0005 (address pinning), 0006 (partition ordering) and 0007 (idempotency) exist because the design
was wrong the first time and record how that was found out. ADRs are never edited once merged; a
reversal gets a new record.

## Constraints when writing code

- **No build step outside steadyq.** Processes run TypeScript through Node's type stripping, so
  syntax that emits code is off limits: no parameter properties, no enums, no namespaces.
  `erasableSyntaxOnly` is on and will refuse it. Imports use `.ts` extensions.
- **`packages/steadyq` must not know about hookrelay.** An eslint rule enforces it. If it ever
  needs an exception, the extraction was a fiction.
- **SQL in `packages/core` is unqualified.** The schema name is interpolated once, in the
  migration, which sets `search_path`. steadyq does the opposite: it qualifies every table and
  validates the schema name with `assertSchemaName`.
- **Migrations are an append-only versioned list** (`CORE_MIGRATIONS`, `MIGRATIONS`). Add a
  version; do not edit an existing one.
- **Time comes from an injected clock**, in JavaScript and in SQL. There is not one `sleep` in
  the test suite and there must not be. Randomness is injectable too (`random` in `WorkerDeps`).
- `tsconfig.base.json` runs strict plus `noUncheckedIndexedAccess` and
  `exactOptionalPropertyTypes`; an optional property is omitted, not set to `undefined`.
- Comments here explain why a thing is the way it is, usually naming the failure that caused it.
  Match that register rather than restating the code.

## Workflow

Git flow: work on `feature/*` off `develop`, `main` only receives releases tagged `vX.Y.Z`.
Commits follow Conventional Commits, checked by the `commit-msg` hook and again in CI, with a
90 character header limit and 100 character body lines.

**Every defect or piece of work gets a GitHub issue before the fix**, labelled from the set the
repository already defines rather than with new labels invented per issue. `gh label list` shows
them. Beyond the defaults there are `area:` labels for the affected component, `sev: data-loss`
and `sev: growth` for the two failure modes this design exists to prevent,
`type: reliability` for behaviour under failure, `promised-not-built` when the documentation
describes something the code does not, and `verified` only once the claim has been reproduced
with a test or a measurement rather than read off the source.

Publishing steadyq goes through the release trigger on `.github/workflows/publish.yml`, which
packs the tarball and compiles it from outside the workspace before publishing. Renaming that
file breaks npm's trusted publisher config.

`pnpm-workspace.yaml` sets `minimumReleaseAge` to three days and forbids lifecycle scripts, so a
new dependency may be refused for being too fresh. That is deliberate (`docs/adr/0009`).

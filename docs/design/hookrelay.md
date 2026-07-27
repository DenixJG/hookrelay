# hookrelay, design document

Date: 2026-07-25
Status: **historical.** This is the design as it stood before a line of code was written.
Author: Rafael Popescu

> **Read this as a record, not as documentation.** It is kept because the interesting part of
> a project is not the design that turned out right, it is the design that turned out wrong and
> how that was found out. What the system actually does is in the
> [architecture decision records](../adr/), and where those disagree with this document, this
> document is the one that was wrong.
>
> Three places to look, because they are the ones worth the detour:
>
> - **Section 5.4** says per partition ordering is achieved with an advisory lock. It is not.
>   The lock releases when the statement commits, so it holds a partition for the duration of
>   the claim and not while a worker processes the job. It took two statements in one
>   transaction and two more corrections to get right. See
>   [ADR 6](../adr/0006-partition-ordering.md).
> - **Section 8** describes resolving the address before connecting, which is correct and
>   insufficient. undici ignores Node's `http.Agent` and resolves the hostname again when it
>   opens the socket, so the validated address is never the one connected to. See
>   [ADR 5](../adr/0005-ssrf-defence.md).
> - **Section 6.2** does not notice that reserving an idempotency key cannot happen inside the
>   transaction it guards, because the in flight row would be invisible until commit and the
>   conflict answer could never fire. See [ADR 7](../adr/0007-ingestion-idempotency.md).
>
> The file tree in section 4, the phase plan in section 13 and the twelve week budget also
> describe a shape the project grew out of. Nothing below has been edited to look better in
> hindsight.

## 1. Summary

`hookrelay` is a webhook delivery service with explicit guarantees, built on PostgreSQL as its
only infrastructure dependency. `steadyq` is extracted from it as a publishable npm package: a
durable job queue on Postgres that knows nothing about webhooks.

The project is a portfolio piece aimed at senior roles. The goal is not to acquire users, it is
to survive being read by somebody who knows the domain. That shapes every decision. Each
guarantee is stated, its limit is documented, and it is verified by a test or a measurement.

## 2. The bet

Postgres backed job queues do not usually fail for lack of throughput. They fail because dead
tuples accumulate. There are published cases of severe degradation, hundreds of thousands of
dead tuples and lock waits of hundreds of milliseconds within minutes, and the dominant
mechanism is not the volume of the queue but the MVCC horizon pinned by long transactions.
MultiXact SLRU contention and WAL volume make it worse but do not cause it.

So the bet is not "Postgres scales further than you think", which is the naive version. It is
this:

> A queue whose hot table is bounded by construction, and which never holds a transaction open
> across network work, does not enter that spiral.

Both clauses are design requirements, not aspirations. Section 5 explains how they are
realised. And rather than asserting it, it is measured with a third party benchmarking harness,
because a benchmark of one's own convinces nobody.

## 3. Scope

In:

- Event ingestion with idempotency, subscription registry, signed delivery, retries, circuit
  breaking, a dead letter queue, an admin API and observability.
- `steadyq` as a standalone package, with its own documentation, published to npm.
- An adapter for a public benchmarking harness, with the results published.

Out, deliberately:

- A web interface. This is backend. A dashboard would take time from the core without
  demonstrating anything worth demonstrating.
- A deployed public demo. It ships as a repository that starts with `docker compose up`.
- Multi region, sharding across databases, or any form of horizontal scaling of storage. That
  stays a documented limit rather than pending work.
- User authentication beyond API keys per tenant. Not where the interesting problem is.

## 4. Architecture

A monorepo with pnpm workspaces. npm is not supported: the `packageManager` field makes corepack
reject it. The workspace configuration adds two supply chain mitigations, because installing
dependencies is now the softest point of any Node project. Dependency lifecycle scripts are
blocked by default (an empty `onlyBuiltDependencies`) and versions published less than three
days ago are ignored (`minimumReleaseAge`), which is the window in which almost every malicious
publish is detected and pulled.

```
packages/
  steadyq/          Durable queue on Postgres. Publishable. No notion of webhooks.
apps/
  api/              Fastify: event ingestion and administration.
  worker/           Delivery: signing, retry policy, circuit breaking.
bench/
  adapter/          steadyq adapter for the public harness.
  sink/             Sink receiver and hostile receiver.
docs/adr/           Architecture decisions.
```

Three processes and one data engine. The boundary that holds the project together is that
`steadyq` imports nothing from `hookrelay`. If that dependency appeared, the extraction to npm
would be a fiction, so it is enforced with a lint rule over imports rather than trusted to good
intentions.

## 5. steadyq: data model and contract

### 5.1 The contract is a visibility timeout, not a state machine

A job is claimable when `available_at <= now`. Claiming means pushing `available_at` into the
future by the lease duration. Nothing else.

This is preferred to an explicit state column for three concrete reasons:

1. No reaper process for expired leases is needed. A lease expiring already means the job is
   available again. A dead worker leaves nothing to rescue, which removes an entire process from
   the system.
2. One column governs claimability, so the hot index has a single purpose and the claiming
   update is narrow.
3. It is the same contract as SQS, so the semantics are familiar without explaining them.

`leased_by` and `leased_at` exist only as information for the admin API. They take no part in
the decision to claim.

### 5.2 Schema

```sql
CREATE TABLE steadyq_jobs (
    id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    queue         text        NOT NULL,
    payload       jsonb       NOT NULL,
    attempt       int         NOT NULL DEFAULT 0,
    max_attempts  int         NOT NULL DEFAULT 14,
    available_at  timestamptz NOT NULL,
    partition_key text,
    dedupe_key    text,
    leased_by     text,
    leased_at     timestamptz,
    enqueued_at   timestamptz NOT NULL
);

-- The hot index, with a single purpose: the claim ordering.
CREATE INDEX steadyq_jobs_claim ON steadyq_jobs (queue, available_at, id);

-- Optional deduplication, while the job is still alive.
CREATE UNIQUE INDEX steadyq_jobs_dedupe ON steadyq_jobs (queue, dedupe_key)
    WHERE dedupe_key IS NOT NULL;

-- The hot table is small by construction, so autovacuum should act on low absolute
-- thresholds rather than on the default relative scale factor.
ALTER TABLE steadyq_jobs SET (
    autovacuum_vacuum_scale_factor  = 0.0,
    autovacuum_vacuum_threshold     = 200,
    autovacuum_analyze_scale_factor = 0.0,
    autovacuum_analyze_threshold    = 200,
    autovacuum_vacuum_cost_delay    = 0
);
```

The history is an append only table partitioned by time range, whose old partitions are dropped
rather than deleted row by row:

```sql
CREATE TABLE steadyq_history (
    job_id      bigint      NOT NULL,
    queue       text        NOT NULL,
    outcome     text        NOT NULL,  -- 'completed' | 'failed'
    attempts    int         NOT NULL,
    enqueued_at timestamptz NOT NULL,
    finished_at timestamptz NOT NULL,
    last_error  text
) PARTITION BY RANGE (finished_at);
```

`DROP PARTITION` produces no dead tuples. A retention `DELETE` does, and that is the difference
between a table still healthy after months and one that is not.

### 5.3 Claiming

```sql
UPDATE steadyq_jobs SET
    available_at = $now + $lease,
    attempt      = attempt + 1,
    leased_by    = $worker,
    leased_at    = $now
WHERE id IN (
    SELECT id FROM steadyq_jobs
    WHERE queue = $queue AND available_at <= $now
    ORDER BY available_at, id
    FOR UPDATE SKIP LOCKED
    LIMIT $batch
)
RETURNING *;
```

Claiming happens in batches to amortise the index scan across several jobs, inside a transaction
that opens and closes without doing anything else.

Time arrives as the `$now` parameter rather than through `now()`. That is what makes the lease
expiry and backoff tests deterministic without a single `sleep`. The clock is injected from
JavaScript and the database holds no opinion of its own about what time it is.

### 5.4 Ordering by partition key

When a queue requires ordering per subscriber, `SKIP LOCKED` is not enough, because it can hand
two jobs of the same key to two workers at once. The constraint needed is global, "never more
than one job in flight per partition key", and the right primitive for that is advisory locks.
The claim requires `pg_try_advisory_xact_lock(hashtext(partition_key))`, and jobs whose key is
already taken are left for the next round.

It is optional per queue. Ordering costs parallelism and whoever does not need it should not pay
for it.

### 5.5 Public API

```ts
const q = createQueue({ pool, schema, now }); // injectable clock

await q.enqueue(queue, payload, {
  availableAt,
  dedupeKey,
  partitionKey,
  maxAttempts,
});
await q.enqueueBatch(queue, items); // one statement

const jobs = await q.claim(queue, { limit, leaseMs, workerId });
await q.ack(job); // delete and archive
await q.nack(job, { retryAt, error }); // reschedule
await q.fail(job, { reason }); // permanent, goes to the history
await q.extendLease(job, ms); // long work in progress
await q.stats(queue); // depth, age of the oldest
```

It takes an injected `pg.Pool`. It opens no connections of its own, imposes no configuration and
carries no dependency beyond the driver. `onComplete` is configurable between `delete` and
`archive`, because not everybody wants a history.

## 6. hookrelay: ingestion and delivery

### 6.1 Ingestion with a transactional outbox

`POST /v1/events` takes `type`, `data` and the `Idempotency-Key` header. In a single transaction
it inserts the event, resolves the active subscriptions whose filter matches the type, and
inserts a job for each. Commit. Answers `202`.

That "single transaction" is the outbox pattern, and it removes the window in which an event is
accepted but never gets queued. The transaction is short and does no network I/O, so it does not
contradict the requirement in section 2.

If Postgres is unavailable the ingest answers `503`. Fails closed. Accepting an event that is
going to be lost is worse than rejecting it, because the producer is left believing the job is
done.

### 6.2 Idempotency following the IETF draft

The semantics of the HTTPAPI working group's Standards Track draft for `Idempotency-Key` are
followed:

| Situation                               | Answer                                                                |
| --------------------------------------- | --------------------------------------------------------------------- |
| New key                                 | Processed. The key, the body fingerprint and the response are stored. |
| Repeated key, request already completed | The original response, unchanged.                                     |
| Repeated key, request still in flight   | `409 Conflict`.                                                       |
| Repeated key, different body            | `422 Unprocessable Content`.                                          |

The lookup key is composite, always including the tenant, never the client key on its own.
Retention is 24 hours and it is documented explicitly, which is what the draft asks for. Errors
are emitted as `application/problem+json` per RFC 9457.

### 6.3 Signing per Standard Webhooks

The Standard Webhooks specification is implemented rather than a format of our own. With that,
deliveries can be verified with the official reference libraries, which exist for nine
languages, and with the specification's own web verifier. The project moves from "trust my HMAC"
to something a third party can check without reading the code.

- Headers `webhook-id`, `webhook-timestamp` and `webhook-signature`.
- What is signed is exactly the string `id.timestamp.payload`, with full stops as separators.
- Symmetric: `v1,<base64>` with HMAC-SHA256 and a secret prefixed `whsec_`.
- Asymmetric: `v1a,<base64>` with ed25519 and keys prefixed `whsk_` and `whpk_`.
- Key rotation with no gap through several space separated signatures in one header. The receiver
  accepts if any of them validates.
- Constant time comparison, required by the specification.
- The body carries `type` (a hierarchical full stop separated identifier), `timestamp` in ISO
  8601 and `data`.

`webhook-id` is also the idempotency key the receiver should use, so no proprietary header is
needed.

### 6.4 Delivery worker

Claims in batches, delivers with concurrency limited per endpoint (a slow destination must not
consume all of the process's parallelism) and with a timeout per attempt. The cycle is always the
same: short claim transaction, close, HTTP delivery, short confirmation transaction. At no point
is a transaction left open waiting on the network.

Secrets are redacted in logs and traces.

## 7. Delivery guarantees

At-least-once, with the limit stated. If the worker dies between the `POST` and the `ack`, the
lease expires, the job becomes available again and the receiver gets the event twice. That is not
disguised. The published contract says the receiver must deduplicate on `webhook-id`, which stays
stable across retries.

Exactly-once is not offered, and the document explains why it is not reachable without
cooperation from the receiver. Between "delivered" and "recorded as delivered" there are two
systems and no shared transaction.

### 7.1 Error taxonomy

| Result                                | Classification                                                                                               |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `2xx`                                 | Success.                                                                                                     |
| `408`, `425`, `429`, `5xx`            | Retryable.                                                                                                   |
| Rest of `4xx`                         | Permanent, goes to the DLQ without spending attempts. The receiver is rejecting the message, it is not down. |
| Timeout, DNS, TLS, connection refused | Retryable.                                                                                                   |
| Redirect                              | Permanent. Redirects are not followed, see section 8.                                                        |

`Retry-After`, in seconds or as an HTTP date, is honoured when it exceeds the calculated backoff,
up to a cap.

### 7.2 Backoff

```
wait = random(0, min(cap, base * 2^attempt))
```

Full jitter. Not decoration. Without it, every subscription that failed during the same outage
retries in the same instant and the service becomes a coordinated attack on the destination just
as it comes back up. The Standard Webhooks specification itself recommends exponential backoff
with jitter spread over several days.

### 7.3 Circuit breaking

State per subscription is persisted in Postgres. After N consecutive failures the subscription
goes into quarantine and its jobs are deferred in bulk with a single statement, rather than
hammering a downed server for hours. A periodic probe sends a single test job, which is the half
open state, and decides whether to reopen. If the quarantine lasts beyond a threshold the
subscription is marked broken and a notification is sent.

### 7.4 Defaults

Fixed here so they are not argued about during implementation. All configurable per queue or per
subscription. These are the values the system starts with.

| Parameter                              | Value                     | Reason                                                                                                   |
| -------------------------------------- | ------------------------- | -------------------------------------------------------------------------------------------------------- |
| Maximum attempts                       | 14                        | With the backoff below the total window passes 24 hours, so it covers a full night of receiver downtime. |
| Backoff base and cap                   | 10 s and 12 h             | Reacts fast to transient failures without punishing a destination that has been down a long time.        |
| Timeout per attempt                    | 10 s, 3 s to connect      | A receiver taking more than 10 s is broken, not slow.                                                    |
| Lease duration                         | 30 s                      | Generous against the timeout, so a lease does not expire with the delivery still in flight.              |
| Claim batch                            | 20 jobs                   | Amortises the index scan without lengthening the claim transaction.                                      |
| Concurrency per endpoint               | 4                         | A slow destination cannot take all of a worker's parallelism.                                            |
| Quarantine threshold                   | 10 consecutive failures   | High on purpose. One isolated `500` must not cut the circuit.                                            |
| Quarantine wait                        | 5 min, doubling to 1 h    | Probes spaced further apart while the destination stays down.                                            |
| Subscription marked broken             | 24 h in quarantine        | Past that the problem is not transient and needs intervention.                                           |
| Idempotency key retention              | 24 h                      | Published in the documentation, as the IETF draft requires.                                              |
| History retention                      | 30 days, daily partitions | Enough to investigate an incident, with one `DROP PARTITION` a day.                                      |
| Maximum event size                     | 256 KiB                   | A webhook is a notification, not a file transport.                                                       |
| Response body read                     | 8 KiB                     | Unbounded bodies from other people's destinations are not read.                                          |
| Clock tolerance suggested to receivers | 5 min                     | A documented value for validating `webhook-timestamp`.                                                   |

## 8. Security: SSRF

The destination URL is chosen by a third party, so this is the classic hole in any webhook
service. The defences follow the OWASP guidance:

- `https` only in production. `http` only if explicitly enabled for development.
- Explicit DNS resolution before connecting, and validation of the addresses obtained (A and AAAA
  records) against the block list: `127.0.0.0/8`, `0.0.0.0/8`, `::1/128`, the RFC 1918 ranges
  (`10/8`, `172.16/12`, `192.168/16`), link local, multicast and the cloud metadata endpoints
  (`169.254.169.254`, `metadata.google.internal`).
- Connect to the validated IP, not to the name. Resolving and then letting the HTTP client
  resolve again opens a DNS rebinding window between the check and the use. Closing it is exactly
  the point almost everybody skips.
- Redirects are not followed. A redirect is the simplest way around any input validation.
- Network isolation as defence in depth. The `docker compose` puts the worker on a separate
  network, and it is documented that in production it would sit in a private subnet with filtered
  egress.
- A response size cap, so unbounded bodies from other people's destinations are not read.

## 9. Observability

OpenTelemetry traces covering the full cycle, from the event to the outcome, with context
propagated from the ingest. Prometheus metrics, prioritising the ones that actually get looked at
during an incident:

- queue depth per queue,
- age of the oldest pending job, which catches a stall long before depth does,
- success rate per subscription,
- delivery latency p99,
- dead tuples and hot table size, because they are the hypothesis of the project and have to be
  observable in production, not merely measurable in a benchmark.

Structured logs with a correlation identifier and secrets redacted.

## 10. Testing strategy

Everything time dependent uses the injected clock, in JavaScript and in SQL. No test waits.

1. Unit tests of error classification and backoff calculation, including property tests:
   monotonicity, respect for the cap, and jitter within range.
2. Integration of `steadyq` against real Postgres with Testcontainers. The test that carries the
   value of the whole repository is this one: N concurrent workers, M jobs, none processed twice.
   It asserts exclusivity, not that things appear to work.
3. Standard Webhooks conformance. The specification's vectors run as tests and the signatures
   produced are validated with the official reference library, so conformance is checked by
   somebody else's implementation and not by ourselves.
4. Hostile receiver: `500`, timeout, `429` with `Retry-After`, a body sent extremely slowly, a
   connection closed midway, a redirect to a private IP, an invalid certificate and a gigantic
   response.
5. Chaos: `SIGKILL` to the worker in flight, verifying that the job is retried when the lease
   expires and that the documented duplicate is the only observable effect.
6. Antibloat: a long running test that exercises the queue and checks that the hot table size and
   the dead tuple count stay bounded. The bet of the project turned into an assertion.
7. CI with a matrix of Node 22 and 24 by Postgres 15, 16 and 17, with lint, typecheck and a
   frozen lockfile.

## 11. Benchmarking

No benchmark of our own is written. There is a public benchmarking harness for Postgres queues,
with a subprocess adapter contract, scenarios of sustained pressure over hours and chaos
injection (dead consumers, sink outages, killed connections), which measures dead tuples and
bloat as well as throughput and queue latency. It already has adapters for pg-boss, river, pgmq,
oban and others, with published results.

An adapter is written for `steadyq` and the comparison is published. With that, the bet becomes
something a third party can reproduce, and it is honest about a space that is already crowded,
because anybody who knows the domain is going to ask exactly this.

The success criterion is declared in advance: complete the four sustained pressure scenarios and
all of the chaos ones, a band that only three of the eight systems evaluated manage in the
published results. Raw throughput is secondary and is reported as data, not as a target. If
`steadyq` comes out below pgmq on peaks, that gets said and explained.

## 12. Expected architecture decisions

1. Postgres as the only infrastructure, and what makes it viable: the bounded hot table.
2. Visibility timeout versus an explicit state machine.
3. Adopting Standard Webhooks instead of a format of our own.
4. At-least-once: the limit and the contract with the receiver.
5. SSRF defence, with the DNS rebinding window as the central point.
6. Ordering by partition key through advisory locks.
7. Ingestion idempotency following the IETF draft.
8. Benchmark methodology with a third party harness and a success criterion declared before
   measuring.
9. pnpm only, and the posture towards the supply chain.

## 13. Phases

| Phase | Weeks    | Content                                                                                                                                                   | Verifiable milestone                                       |
| ----- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| 1     | 1 to 3   | `steadyq`: schema, batch claim, ack and nack, partitioned history. Ingestion with an outbox and a worker signing per Standard Webhooks. `docker compose`. | The N workers without double processing test, green in CI. |
| 2     | 4 to 6   | Error taxonomy, backoff with jitter, `Retry-After`, DLQ, admin API with manual retry, full idempotency and SSRF defence.                                  | The hostile receiver passed in full.                       |
| 3     | 7 to 9   | Circuit breaking, partition ordering with advisory locks, OpenTelemetry and metrics, the harness adapter and a first round of results.                    | The harness chaos scenarios passed.                        |
| 4     | 10 to 12 | Publishing `steadyq` to npm with its own documentation, the ADRs written, a README with diagrams and a results table, the repository made public.         | An installable package and a published comparison.         |

## 14. Known risks and limits

The space is crowded. pg-boss, graphile-worker, river, pgmq, oban, pgque and awa already exist.
`steadyq` does not compete on features. What it brings is a different design criterion, the
bounded hot table and the absence of long transactions, plus the measurement to back it. If the
benchmark does not back the bet, the negative result gets published anyway. A project that
measures and accepts what comes out says more about its author than one that only shows wins.

The harness adapter may need integration work that has not been anticipated, because of the
subprocess contract and the sample format. It sits in phase 3, with room ahead of it.

`fillfactor` and HOT updates stay an open question. The `available_at` column is indexed, so the
claim cannot be HOT and lowering `fillfactor` may achieve nothing. The benchmark answers that,
not a decision taken blind.

The asymmetric ed25519 signatures are part of the specification but not of the critical path. If
the schedule tightens they get cut and the omission is documented.

The budget is twelve weeks. If something runs over, scope comes out of phase 4 before any earlier
phase is left half done. A repository with three solid phases is worth more than four incomplete
ones.

## 15. References

- [Standard Webhooks specification](https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md)
- [draft-ietf-httpapi-idempotency-key-header-07](https://datatracker.ietf.org/doc/html/draft-ietf-httpapi-idempotency-key-header-07)
- [RFC 9457, Problem Details for HTTP APIs](https://www.rfc-editor.org/rfc/rfc9457.html)
- [Keeping a Postgres queue healthy, PlanetScale](https://planetscale.com/blog/keeping-a-postgres-queue-healthy)
- [Potential Consequences of Using Postgres as a Job Queue](https://richyen.com/postgres/2026/05/04/postgres_job_queue.html)
- [postgresql-job-queue-benchmarking, the benchmarking harness](https://github.com/hardbyte/postgresql-job-queue-benchmarking)
- [OWASP, SSRF Prevention Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html)

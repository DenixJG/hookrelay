# steadyq bench adapter

The `steadyq` adapter for the long horizon PostgreSQL queue benchmark harness. The
harness ships reference adapters in Rust, Python, Go and Elixir, so this is the first
one in JavaScript.

## Running it

The harness launches it. To run it by hand:

```bash
DATABASE_URL=postgres://postgres:steadyq@localhost:5432/steadyq_bench \
PRODUCER_PACING=adapter PRODUCER_RATE=500 WORKER_COUNT=4 SAMPLE_EVERY_S=5 \
  pnpm --filter @hookrelay/bench-adapter start
```

`PRODUCER_PACING=adapter` is the part to not forget. The default is `harness`, which waits
for dispatch tokens on stdin and produces nothing at all if no orchestrator is feeding it.

Telemetry goes to stdout, one JSON object per line. Logs go to stderr, because anything
on stdout that is not a record corrupts the run.

## Who paces the producer

The harness paces by default now. It writes one line per dispatch token to the adapter's
stdin:

```
ENQUEUE <n>
```

roughly every `PRODUCER_BATCH_MS`. That moved the credit arithmetic out of every adapter
and into one place, after one adapter got it wrong and under reported its own offered load
by about a fifth without anybody noticing. `PRODUCER_PACING=adapter` puts the local loop
back, and that path still needs the arithmetic in `rate.ts`.

## The three things worth reading the code for

**Offered load is credited against real elapsed time**, and the debt is computed from a
fixed origin rather than by accumulating deltas. The harness names under metering as the
failure mode of an adapter, and accumulating is a quiet second route to it: ten credits
of a tenth of a second sum to 0.9999999999999999, so the tenth job is never owed and the
drift never stops.

**Percentiles use fixed memory.** Buckets are spaced geometrically at 0.1% per step, so
relative error is constant across the range, and the window is a ring of per second
slots so expiry is dropping a slot. All three percentiles come out of a single pass over
a merged copy. An adapter whose memory or CPU grows with the run perturbs the thing it is
measuring.

**Tokens are coalesced into a counter** rather than each one awaiting its own insert. If a
batch ever runs longer than the token cadence, awaiting per token would pile the callbacks
up in memory, and the adapter would grow while claiming to measure the queue.

## Registering it with the harness

Five touchpoints, not the four the contributing guide lists. The fifth only produces a
warning if you skip it, which is how it gets skipped.

1. `<system>-bench/adapter.json` in the harness tree. The key is `db_name`, and the
   manifest loader raises `KeyError` on anything else, so a near miss fails the run rather
   than degrading. `event_indexes` belongs here too: the metrics daemon polls whatever is
   declared, and an index nobody declared is an index nobody measured.
2. `init-databases.sql` — `CREATE DATABASE steadyq_bench;` plus the stock
   `CREATE EXTENSION IF NOT EXISTS pgstattuple;`.
3. `bench_harness/adapters.py` — a builder and a launcher, plus an `ADAPTERS` entry.
4. `bench_harness/versions.py` — a capture function, or `manifest.json` records
   `"no version capture registered"` and the run has no record of which version produced it.
5. `README.md` — the systems table and the feature comparison.

## What the copy in the harness tree differs by

The harness copy is the same code pinned to the published `steadyq` release, so a run is
reproducible from npm rather than from this workspace. This directory is the source of
truth, and it resolves `steadyq` through the workspace.

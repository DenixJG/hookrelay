# steadyq bench adapter

The `steadyq` adapter for the long horizon PostgreSQL queue benchmark harness. The
harness ships reference adapters in Rust, Python, Go and Elixir, so this is the first
one in JavaScript.

## Running it

The harness launches it. To run it by hand:

```bash
DATABASE_URL=postgres://postgres:steadyq@localhost:5432/steadyq_bench \
PRODUCER_RATE=500 WORKER_COUNT=4 SAMPLE_EVERY_S=30 \
  pnpm --filter @hookrelay/bench-adapter start
```

Telemetry goes to stdout, one JSON object per line. Logs go to stderr, because anything
on stdout that is not a sample corrupts the run.

## The two things worth reading the code for

**Offered load is credited against real elapsed time**, and the debt is computed from a
fixed origin rather than by accumulating deltas. The harness names under metering as the
failure mode of an adapter, and accumulating is a quiet second route to it: ten credits
of a tenth of a second sum to 0.9999999999999999 in floating point, so the tenth job is
never owed and the drift never stops.

**Percentiles use fixed memory.** Buckets are spaced geometrically at 0.1% per step, so
relative error is constant across the range, and the window is a ring of per second
slots so expiry is dropping a slot. An adapter whose memory grows perturbs the thing it
is measuring.

## Registering it with the harness

1. `adapter.json` in this directory
2. `CREATE DATABASE steadyq_bench;` in the harness `init-databases.sql`
3. an entry in `bench_harness/adapters.py`
4. a row in the harness README table

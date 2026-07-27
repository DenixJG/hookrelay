# Benchmark run, 2026-07-27

> **Provisional. Not a published result.**
>
> These are working notes from one machine on one afternoon, kept in the open because the
> mistakes in them are the useful part. They have not been offered upstream, nobody outside this
> repository has reviewed them, and several of the numbers are already qualified inside the
> document as not supporting what they look like they support.
>
> The project is in `0.x` and still changing. Do not cite any of this, and do not use it to
> choose a queue.

A run of the [long-horizon PostgreSQL queue benchmark
harness](https://github.com/hardbyte/postgresql-job-queue-benchmarking) with steadyq
against pg-boss and river, on one machine, with everything disclosed.

[ADR 8](../adr/0008-benchmark-methodology.md) committed to using a third party harness and
to declaring the success criterion before measuring, because a benchmark written by the
author of the thing being benchmarked convinces nobody. This is that run.

## What this run can and cannot support

**It can** say how steadyq behaves relative to pg-boss and river under the harness's five
chaos scenarios, because all three ran on this box, on the same pinned Postgres, in the same
session, through the same harness.

**It cannot** be compared against the numbers in the harness's own README. Those were
measured on the maintainer's hardware. Putting a number from this machine next to one from
that one would be the single most misleading thing this document could do, so the
comparison is not drawn anywhere in it.

**It can** say what a held transaction does to each of them, at a quarter of the duration
upstream uses. That cell is the one this project exists for and it gets its own section.

**It cannot** say anything about drift over hours. Upstream's pressure scenarios run 130 to 370
minutes per system, which is fourteen hours for one system, and the cell here is fifteen minutes
of held transaction. Three of the four pressure scenarios were not run at all.

**It does not include pgmq**, which is the system closest to steadyq in contract. pgmq needs
its own Postgres image for the extension, so it cannot share a run with the others, and a
separate run would be a separate box-state. That is a gap, and it is the first thing to fix
in a follow-up rather than something to paper over here.

## The box

|              |                                                 |
| ------------ | ----------------------------------------------- |
| CPU          | AMD Ryzen 7 5700X, 8 cores / 16 threads         |
| RAM          | 31 GiB                                          |
| Storage      | Crucial P310 NVMe, btrfs with `compress=zstd:1` |
| Kernel       | 7.1.3-2-cachyos                                 |
| Docker       | 29.6.2, overlayfs on btrfs                      |
| CPU governor | `powersave`                                     |

Two of those matter enough to say out loud.

**The filesystem is copy-on-write with transparent compression.** The bloat metrics here come
from `pg_stat_user_tables` and `pgstattuple`, which are logical counts and unaffected. The
throughput and latency numbers are affected, and so is anything about on-disk size. That is
a second, independent reason not to compare these against another machine's.

**The governor is `powersave`, not `performance`.** Clocks vary with load, which adds noise to
latency tails. It was left alone because changing it needs root and because every system in
the run pays it equally.

Postgres ran in the harness's own container, capped by its compose file at 4 CPUs and 8 GB,
with the harness's pinned `postgres.conf`. So the database saw a quarter of this machine, and
the adapters shared the rest.

## Versions

|            |                                                                                            |
| ---------- | ------------------------------------------------------------------------------------------ |
| Harness    | `hardbyte/postgresql-job-queue-benchmarking` at `6226cc2` (2026-07-23), patched, see below |
| PostgreSQL | 18.3-alpine, harness `postgres.conf` unmodified                                            |
| steadyq    | 0.1.1 from npm, Node 24.18.0                                                               |
| pg-boss    | 12.26.0, Node 22.23.1                                                                      |
| river      | v0.40.0, Go                                                                                |

steadyq is pinned to the published release rather than to this workspace, so the run is
reproducible from npm.

## The harness needed a patch to measure a crash at all

`kill-worker` sends SIGKILL to the process the harness spawned. For every Docker-launched
adapter, that process is the `docker run` client, not the adapter.

`docker run` proxies SIGTERM through to the container, which is why graceful shutdown works
and looks clean in the logs. SIGKILL cannot be proxied: it kills the client outright and
there is nothing left running to forward it. The container survives.

Measured directly before patching anything, with a probe that killed the client and then
watched the database:

|                                   |                 |
| --------------------------------- | --------------- |
| `docker run` client after SIGKILL | gone            |
| Container after SIGKILL           | `Up 24 seconds` |
| Jobs completed, at the kill       | 3,890           |
| Jobs completed, +5 s              | 4,911           |
| Jobs completed, +11 s             | 6,126           |

The "killed" worker was not killed. It kept claiming, kept completing, and kept its pool
open. In the first, unpatched attempt at this run, Postgres showed 67 connections from the
adapter host when one adapter's pool is 34: the killed replica and its replacement were both
running.

This affects every adapter in the harness that runs in Docker, which is all of them except
the native Rust one. It is not specific to steadyq, and it is not something an adapter can
fix for the others.

The patch gives the container a deterministic `--name` and has the hard-kill path send
`docker kill` before signalling the client. Twenty lines across `adapters.py` and
`replica_pool.py`. Re-measured after it:

|                             |       |
| --------------------------- | ----- |
| Container after kill        | gone  |
| Jobs completed, at the kill | 8,075 |
| Jobs completed, +3 s        | 8,080 |
| Jobs completed, +10 s       | 8,080 |

The five completions between the kill and the first reading are work already in flight
landing. After that, nothing.

**Every chaos number below therefore comes from a patched harness**, and would come from a
different reality on an unpatched one. The patch is reported upstream separately. It is not a
steadyq change and it does not favour steadyq, since it applies to all three systems
identically.

The adapter also picked up a smaller fix of its own: it now exits when its stdin reaches EOF
while a run is still going. The harness owns that stream, so its end means the harness is
gone, and a bench process that outlives its orchestrator keeps writing to the database. That
one is in `apps/bench-adapter` and needs no harness change.

## What was run

Five chaos scenarios, at the harness's default durations, with all three systems in each.

| Cell                     | Phases                                                                  |
| ------------------------ | ----------------------------------------------------------------------- |
| `chaos_crash_recovery`   | warmup 30s, clean 60s, SIGKILL 60s, restart 60s, clean 60s              |
| `chaos_postgres_restart` | warmup 30s, clean 60s, pg stop and start 60s, clean 60s                 |
| `chaos_repeated_kills`   | warmup 30s, clean 60s, kill every 20s for 120s, clean 60s               |
| `chaos_pg_backend_kill`  | warmup 30s, clean 60s, terminate active backends 2/s for 60s, clean 60s |
| `chaos_pool_exhaustion`  | warmup 30s, clean 60s, 300 idle connections 60s, clean 60s              |

Offered load 800 jobs/s, 32 workers, 256 byte payloads, 1 ms of synthetic work per job, 5
second sampling. All harness defaults, none of them tuned for steadyq.

Two of those cells were run more than once. `chaos_pg_backend_kill` and
`chaos_pool_exhaustion` were discarded on their first attempt and re-run, for reasons set out
below in full, because the first attempt measured the machine rather than the queue.

Then one pressure cell, shortened, with all three systems:

| Cell             | Phases                                            |
| ---------------- | ------------------------------------------------- |
| held transaction | warmup 2m, clean 8m, idle-in-tx 15m, recovery 10m |

Upstream's equivalent is 10/60/60/30. The other three pressure scenarios were not run.

## Chaos results

Offered load 800 jobs/s, 32 workers, in every cell. Numbers are the per-phase median from
`summary.json`. Depth is jobs ready and unclaimed, and n/a means either that the adapter does
not report it or that no sample exists.

The `chaos_pg_backend_kill` and `chaos_pool_exhaustion` numbers here are from re-runs. Their
first attempts were discarded, and the section after these tables explains why in full rather
than burying it.

### Killing the worker and restarting it (`chaos_crash_recovery`)

|                         | baseline | during the kill | after restart | recovery |
| ----------------------- | -------: | --------------: | ------------: | -------: |
| **steadyq** done/s      |      800 |       no worker |           799 |      800 |
| **steadyq** pickup p99  |    17 ms |             n/a |         31 ms |    46 ms |
| **steadyq** depth       |        0 |             n/a |             0 |        0 |
| **pg-boss** done/s      |      703 |       no worker |           687 |      700 |
| **pg-boss** pickup p99  |   486 ms |             n/a |        490 ms |   460 ms |
| **pg-boss** live tuples |   41,092 |          62,538 |        33,377 |   62,246 |
| **river** done/s        |      634 |       no worker |           634 |      634 |
| **river** pickup p99    |   12.9 s |             n/a |        84.1 s |   37.9 s |
| **river** depth         |   10,396 |             n/a |        20,737 |   30,364 |

### Stopping Postgres for half a phase (`chaos_postgres_restart`)

|                        | baseline | during the restart | recovery |
| ---------------------- | -------: | -----------------: | -------: |
| **steadyq** done/s     |      800 |                336 |      800 |
| **steadyq** pickup p99 |    16 ms |              19 ms |    23 ms |
| **pg-boss** done/s     |      697 |                393 |    1,026 |
| **pg-boss** pickup p99 |   478 ms |              4.0 s |   21.4 s |
| **river** done/s       |      634 |                240 |      634 |
| **river** pickup p99   |   12.9 s |             34.7 s |   36.7 s |

The restart phase halves throughput for all three by design: the database is down for half of
it. pg-boss's recovery completing 1,026/s against 710 offered is it draining what piled up.
steadyq comes out with nothing owed.

No Postgres-side metrics exist for the restart and recovery phases of this cell, for any
system, because the harness's poller keeps a dead connection after the restart. That is a
harness bug, reported upstream, not a gap in the systems.

### Killing the worker every 20 seconds (`chaos_repeated_kills`)

|                         | baseline | during repeated kills | recovery |
| ----------------------- | -------: | --------------------: | -------: |
| **steadyq** done/s      |      800 |                   801 |      800 |
| **steadyq** pickup p99  |    16 ms |                 17 ms |   128 ms |
| **steadyq** live tuples |      306 |                   244 |      234 |
| **pg-boss** done/s      |      695 |                   686 |      689 |
| **pg-boss** pickup p99  |   484 ms |                490 ms |   490 ms |
| **pg-boss** live tuples |   41,922 |                74,467 |   40,240 |
| **river** done/s        |      634 |                   634 |      634 |
| **river** live tuples   |   50,048 |               118,791 |  188,376 |

### Terminating every active backend twice a second (`chaos_pg_backend_kill`)

The harshest cell of the five. The harness runs `pg_terminate_backend` against every backend
in `active` or `idle in transaction` state on each tick, so at rate 2 with 32 busy workers it
is dozens of killed connections a second, not two.

|                              | baseline | during the kills |      recovery |
| ---------------------------- | -------: | ---------------: | ------------: |
| **steadyq** done/s           |      799 |              795 |           806 |
| **steadyq** pickup p99       |    15 ms |            46 ms | **30,000 ms** |
| **steadyq** depth            |        0 |                0 |             0 |
| **steadyq** live tuples      |      230 |              521 |           n/a |
| **pg-boss** done/s           |      703 |              748 |           710 |
| **pg-boss** pickup p99       |   484 ms |           350 ms |        332 ms |
| **pg-boss** live tuples      |   40,456 |           83,840 |       126,542 |
| **pg-boss** peak dead tuples |   61,994 |          139,723 |       167,977 |
| **river** done/s             |      634 |              630 |           634 |
| **river** pickup p99         |   12.9 s |           25.6 s |        37.9 s |
| **river** live tuples        |   49,847 |           97,787 |       145,475 |

steadyq's recovery p99 of exactly 30,000 ms is the lease duration, and it is the one number in
this document worth carrying into the library's documentation. See what does reproduce, below.

The recovery phase has no Postgres-side numbers for steadyq because the kills also terminate
the harness's own metrics poller, which then holds a dead connection for the rest of that
system's run. Same harness bug as the restart cell, third appearance.

### Holding 300 idle connections (`chaos_pool_exhaustion`)

|                         | baseline | during exhaustion | recovery |
| ----------------------- | -------: | ----------------: | -------: |
| **steadyq** done/s      |      800 |               800 |      800 |
| **steadyq** pickup p99  |    16 ms |             16 ms |    17 ms |
| **steadyq** live tuples |      250 |               236 |      175 |
| **pg-boss** done/s      |      697 |               707 |      717 |
| **pg-boss** pickup p99  |   482 ms |            431 ms |   297 ms |
| **pg-boss** live tuples |   41,406 |            83,408 |  126,086 |
| **river** done/s        |      634 |               634 |      634 |
| **river** live tuples   |   49,898 |            97,198 |  145,451 |

Three hundred idle connections is not a load, it is a seat count, and all three systems have
their own pool well inside what the harness's `max_connections = 400` leaves. Nothing moves.

## The cell this project exists for: a held transaction

Everything above is chaos scenarios. This one is the thesis. A third party opens a transaction,
takes an XID and sits there, so the cluster xmin stops advancing and autovacuum can reclaim
nothing newer than that snapshot. It is the failure mode named in the first paragraph of the
README, and here it is arriving from outside the queue rather than from the queue's own doing.

Phases are 2 minutes of warmup, 8 clean, 15 with the transaction held, 10 of recovery. Upstream
runs 10/60/60/30, so this is roughly a quarter of it and says nothing about hours. The holder was
confirmed present for the full 898 seconds in every system's run, from the harness's own
`oldest_idle_in_tx_age_s`, so no phase measured a horizon that was quietly free.

**A caveat on how these three rows were collected.** steadyq and pg-boss ran in one invocation.
river ran in a separate one about three hours later, on the same box with the same pinned image and
a fresh database, because the first invocation wedged after pg-boss's phases and never reached
river. So river's row has a weaker guarantee of comparable box state than the other two, and it
turns out not to matter, for reasons in its own section below.

The wedge is worth naming because it was partly my own doing. pg-boss's adapter handles SIGTERM by
calling `boss.stop({ graceful: true })`, which under load outlives the ten second grace window, and
the harness's escalation to SIGKILL goes to the `docker run` client rather than the container. That
is the same defect as the kill-worker one, on the code path the first patch did not cover. Patching
that path did not save the second run either: by then the Docker daemon on this box had stopped
being able to reap those containers at all, with `docker kill` and `docker inspect` timing out
against them while working fine for everything else. Both runs completed all four phases and wrote
their samples before wedging on shutdown, so the data is whole even though neither run exited.

### steadyq degrades badly, then recovers completely

| into the held phase | completions | pickup p99 | ready depth |
| ------------------- | ----------: | ---------: | ----------: |
| start               |       796/s |      18 ms |          20 |
| 2 min               |       803/s |     168 ms |          40 |
| 4 min               |       800/s |     418 ms |         243 |
| **6 min**           |   **669/s** |  **1.3 s** |   **1,076** |
| 8 min               |       511/s |     18.3 s |      14,764 |
| 14 min              |       384/s |     36.1 s |     128,681 |

Throughput holds for the first five minutes while latency climbs an order of magnitude, then
gives way. The knee is at 355 seconds into the phase. By the end the queue is offered 800/s,
completes 384/s and has 149,669 jobs waiting.

Postgres-side, over the same window, autovacuum ran twelve times and reclaimed nothing, which is
what a pinned horizon means:

| into the held phase |    live |      dead |  table |
| ------------------- | ------: | --------: | -----: |
| 2 min               |     549 |   209,521 |  71 MB |
| 5 min               |     507 |   477,492 | 163 MB |
| 8 min               |  14,646 |   738,494 | 256 MB |
| 14 min              | 142,175 | 1,123,226 | 428 MB |

Then the holder leaves:

| after release | completions | pickup p99 | ready depth |      dead |  table |
| ------------- | ----------: | ---------: | ----------: | --------: | -----: |
| +1 min        |     1,376/s |     36.1 s |     147,261 | 1,379,466 | 487 MB |
| +2 min        | **3,308/s** |     36.1 s |       3,145 |    96,843 | 513 MB |
| +3 min        |       799/s |  **18 ms** |       **0** |    66,660 | 416 MB |

Depth reaches zero 65 seconds after release. The drain peaks at 3,308/s, which is within a
whisker of the 3,400/s a separate probe measured as this adapter's ceiling with 32 workers, so
it recovers at the fastest rate it has. Dead tuples fall to 6% of their peak in one minute of
autovacuum being allowed to work again.

The table keeps shrinking after that, sampled once a minute for the rest of the recovery:

| after release |   dead |  table |
| ------------- | -----: | -----: |
| +2 min        | 96,843 | 513 MB |
| +3 min        | 66,660 | 416 MB |
| +6 min        | 66,736 | 217 MB |
| +9 min        | 67,251 | 106 MB |

So the space does come back, over minutes rather than at once, as autovacuum truncates trailing
empty pages across successive passes. 487 MB at the peak down to 106 MB, against the 71 MB the
table held early in the phase. Dead tuples settle at a steady 67,000, which is the working churn
of a queue running at 800/s between vacuums rather than anything left over.

Worth knowing for monitoring: a check on `pg_total_relation_size` will show the table large for
several minutes after the incident is over and the queue is already healthy again. Alerting on
size alone would page somebody about a problem that has finished.

### What that means for the claim, stated carefully

The README's second rule is that no transaction stays open across network I/O. That rule is
about what the queue does, and the queue keeps it. This cell breaks it from outside, and the
honest reading is:

**steadyq is not immune to somebody else pinning the horizon.** It degrades, and past a knee it
degrades hard. Nothing about deleting finished jobs prevents that, because the dead tuples the
deletes produce are exactly what cannot be reclaimed while the horizon is held.

**It recovers completely and at full speed** the moment the horizon is released, with no
intervention, no manual vacuum and no lost work.

So the property worth claiming is not immunity. It is that the damage is bounded by the length
of the incident rather than persisting after it, and that a backlog of 150,000 jobs costs about
a minute to clear.

### pg-boss holds out more than twice as long

This is the one comparison in the document that does not favour steadyq, so here it is in full.

| into the held phase |   steadyq |   pg-boss |
| ------------------- | --------: | --------: |
| start               |     796/s |     727/s |
| 4 min               |     800/s |     744/s |
| **6 min**           | **669/s** |     740/s |
| 8 min               |     511/s |     727/s |
| **13 min**          |     384/s | **269/s** |
| 14 min              |     384/s |     269/s |

steadyq gives way at six minutes. pg-boss holds its baseline for thirteen of the fifteen and then
falls further in the last two, to 269/s.

Recovery goes the other way. steadyq is at depth zero with an 18 ms pickup p99 sixty five seconds
after release, and its table walks back down from 487 MB to 106 MB. pg-boss recovers its
throughput, drains at 1,027/s and settles at 717/s, but its live set never comes down at all: it
goes on climbing through the recovery phase to 1,449,179 rows, and its table plateaus at 1,011 MB
and stays there.

So the two systems fail in opposite directions on this cell. steadyq degrades sooner and comes
back completely. pg-boss absorbs the pressure for longer and does not give the space back inside
the window measured.

Why pg-boss lasts longer is not established here. One plausible reason is that its live set is
already in the hundreds of thousands before the phase starts, so a bloating table is closer to its
normal condition, and another is that a 500 ms poll interval means it issues far fewer claim
queries than a loop with a 5 ms idle sleep, so it touches the degrading structure less often.
Neither has been tested and both are guesses.

### river's row cannot be read as a held-transaction result

river was offered 800 jobs/s and completes 634/s in every phase of every cell, which means it
entered this cell's baseline already falling behind, and left the baseline phase with 99,005 jobs
of backlog before any transaction was held. Under the held transaction it drops further, 634 to
314 to 160/s, and by the end of the run its live set is 1,565,513 rows in a 913 MB table with a
pickup p99 of ten minutes.

None of that separates "degraded by the pinned horizon" from "was already collapsing under an
offered load above its capacity". The cell measures a saturated system getting worse, and there is
no honest way to compare that against two systems that entered the phase at depth zero.

Measuring river on this properly means offering it something under its capacity, around 500/s, and
that run has not been done. Its numbers are here for completeness and should not be put in a table
next to the other two.

### An earlier experiment in this document got this wrong

The section above about a collapse that turned out to be the box includes a probe concluding
that dead tuples do not slow the claim: 100,000 rows with 200,000 dead tuples drained at the
same rate as a clean table.

That probe is not wrong, and it does not apply here. Its dead tuples were reclaimable, and there
were 200,000 of them in a 103 MB table. This cell reaches 1,379,466 in 487 MB with vacuum unable
to touch any of them. The probe did not reproduce the condition that matters, which is why it
found nothing, and quoting it as evidence that bloat is harmless to this queue would be a misuse
of it.

What is established here is a correlation: throughput falls as unreclaimable dead tuples
accumulate, monotonically, across fifteen minutes. The mechanism is plausible and is not
demonstrated. A probe that holds its own transaction while measuring claim cost would settle it,
and has not been run.

## The live set, which is the whole bet

The claim this project makes is that finished jobs leave the hot table, so the working set does
not track how much work has gone through. Across the cells above, live tuples in each system's
job table:

|              | steadyq | pg-boss |   river |
| ------------ | ------: | ------: | ------: |
| lowest seen  |      76 |  33,377 |  49,600 |
| highest seen |     521 | 146,085 | 210,373 |

Comparing those directly would be a bit cheap, since a system that keeps completed jobs on
purpose is going to hold more rows. The arithmetic is what makes it a finding rather than a
restatement of the design. Take the rate the live set grows and divide by the rate jobs
complete, over the pool exhaustion cell where nothing else was happening:

|         | live set, start to end      |       growth | completions |    ratio |
| ------- | --------------------------- | -----------: | ----------: | -------: |
| steadyq | 154 to 215 over 210 s       |   0.3 rows/s |       802/s | **0.00** |
| pg-boss | 1,379 to 145,798 over 205 s | 704.5 rows/s |       688/s | **1.02** |
| river   | 3,240 to 167,698 over 205 s | 802.2 rows/s |       633/s | **1.27** |

A ratio of 1.02 says every completed job stays as a live row. steadyq's 0.00 says none of them
do. river's 1.27 is 1.00 of retained completions plus 0.27 of the backlog it cannot keep up
with, and 633 + 167 comes to the 800 it was offered, which is a pleasing way for the arithmetic
to close.

That is the design difference measured rather than asserted, and it needed no reading of anyone's
documentation to establish.

**What it does not say.** Both pg-boss and river clean up on a schedule, and the honest reading
is about _when_ cleanup happens rather than _whether_. pg-boss's numbers show its maintenance
firing inside these cells: in the repeated-kills cell its live set goes 41,922 up to 74,467 and
back down to 40,240, so it oscillates between a floor and a peak rather than growing forever.
river's grew monotonically to 210,373 across every cell without a cleanup landing in the window.

So the consequence, stated carefully: steadyq's working set does not depend on a retention job
having run recently, and the other two systems' peak working set is set by their cleanup
interval. Whether that matters to you depends on whether you would rather pay a small cost per
job or a large one occasionally, and on whether anything in your system cares how big that
table gets between cleanups. This document has no opinion on that. It only says which is which.

## Two things about river, so its column is not misread

river is offered 800/s and completes 634/s in every phase of every cell, with its depth and
live tuple count climbing monotonically all the way through. That is not a chaos failure. It is
a system running at capacity from the baseline phase onward, so the chaos phases only add to a
pile that was already growing.

Its published peak in the maintainer's own sweep is 501 jobs/s, so 634 on this box is in the
right neighbourhood and, if anything, better. Asking it for 800 is asking for more than it
gives, and the honest reading of its rows is "the offered load was above its capacity", not
"it fell over".

Its latency is real, though, and not a polling artifact: its fetch interval is 50 ms and its
p99 is 13 seconds, which is a queue it cannot get to rather than a queue it is not looking at.

## A collapse that turned out to be the box, and what it took to find that out

This section is here because the first draft of this document said the opposite, and the way
that got corrected is more useful than the numbers either side of it.

One cell, `chaos_pg_backend_kill`, showed steadyq holding 800 jobs/s for the first forty
seconds of the kill phase and then falling apart: completion down to 233/s, pickup p99 pinned
at 30 seconds, ready depth climbing to 22,754 and the live tuple count to 38,284 with no sign
of recovering after the chaos stopped. Read on its own that says the hot table is only bounded
while the consumer keeps up, which would be a real hole in the central claim of the project.

It was not that. Four things were done before believing it, and each one is worth more than the
original reading.

**Does a backlog slow the claim?** No. Drain 5,000 jobs from a table holding 5,000 rows, from
one holding 100,000, from one holding 100,000 rows plus 200,000 dead tuples at 103 MB, and from
that same table after a vacuum:

| Table state            |    live |    dead |    table | claim index | drain rate |
| ---------------------- | ------: | ------: | -------: | ----------: | ---------: |
| 5k, fresh              |       0 |       0 |   1.6 MB |      0.2 MB |    3,270/s |
| 100k, fresh            |  74,000 |       0 |  32.6 MB |      3.9 MB |    3,485/s |
| 100k, churned          |  99,685 | 200,575 | 102.8 MB |     14.0 MB |    3,402/s |
| churned, then vacuumed | 100,000 |       0 | 102.8 MB |     14.1 MB |    3,459/s |

Within 7% of each other. Row count does not matter, churn does not matter, vacuum changes
nothing. And the drain rate is four times the offered load, so the capacity was never missing.

**Is a backlog self-sustaining under load?** No. Start with 40,000 jobs standing and a producer
offering 800/s: the queue drains at 3,400/s, is empty within fifteen seconds, and settles at
800/s with depth zero.

**Was it the connection pool?** No. Reproducing the harness's own kill statement, 585
terminations and 444 pool errors, `pool.totalCount` stayed at 33 of a maximum 34 and
`waitingCount` stayed at zero throughout. Throughput never left the 766 to 794 band.

**Was it the adapter's own backoff climbing to its cap?** No. Instrumented for exactly that,
the count of workers reaching the five second cap stayed at zero. Failures are not consecutive:
between kills, bodies complete and reset the counter.

**Then the cell was run again, twice.** It did not reproduce:

| Run          | kills phase | recovery phase | recovery depth |  peak live |
| ------------ | ----------: | -------------: | -------------: | ---------: |
| the original |       784/s |      **278/s** |     **22,754** | **38,284** |
| repeat 1     |       791/s |          803/s |              0 |          0 |
| repeat 2     |       788/s |          807/s |              0 |          0 |

And the cell that ran immediately after the original, `chaos_pool_exhaustion`, showed steadyq
collapsed in its **baseline** phase, before any chaos was applied at all. A collapse in a phase
with no chaos in it cannot be a response to chaos. Those two cells ran back to back at 22:23
and 22:28, in the same window where the harness then failed to bring Postgres up inside its
twenty second healthcheck budget. The box was the variable.

So: two contaminated cells, discarded and re-run, and a claim about the project's own thesis
withdrawn. What is left is a note on method rather than on steadyq. A single cell is not a
finding, a collapse that appears in a no-chaos phase is a environment problem wearing a
benchmark's clothes, and the cheapest experiment available is usually to run the thing again.

### What does reproduce, every time

Pickup p99 goes to 30,000 ms in the phase after mass connection termination, in all three runs,
including the two healthy ones. That is not noise and it is not a defect: 30 seconds is the
configured lease. A job claimed by a connection that then dies is invisible until its lease
expires, and the visibility timeout is what makes that safe without a reaper process. The cost
of not having a reaper is that a crashed worker's in-flight jobs wait out the lease.

Worth stating plainly in the library's documentation, because it is the number a reader needs
in order to choose a lease duration, and it is the thing pgmq-style queues trade away against
a job framework that tracks its workers.

## The pickup latency column is not a fair fight, and here is why

steadyq's pickup p99 lands around 17 ms in these cells. pg-boss lands around 490 ms in every
single one of them, in every phase, whatever the load. That is not pg-boss being slow. It is
its poll interval.

Each adapter decides how eagerly to look for work, and the three chose differently:

|         | How it looks for work                              | Pickup floor       |
| ------- | -------------------------------------------------- | ------------------ |
| steadyq | claim loop, 5 ms sleep when the queue is empty     | ~5 ms plus a query |
| pg-boss | `boss.work(..., { pollingIntervalSeconds: 0.5 })`  | 500 ms             |
| river   | `FetchCooldown` and `FetchPollInterval` both 50 ms | 50 ms              |

A pg-boss p99 of 490 ms is a system sitting exactly on its floor, in every phase of every cell,
whatever the load. Nothing about the engine is being measured there. So that part of the
comparison is between integration choices first and engines second, and anyone quoting a
29-fold pickup advantage out of it is quoting 500 against 5.

river is the opposite case. Its floor is 50 ms and its p99 is 13 seconds, so its latency is
real saturation and not a polling artifact.

steadyq's 5 ms is the most eager of the three. That is a genuine latency advantage and a
genuine cost: an idle steadyq worker issues two hundred claim queries a second and finds
nothing, where a pg-boss worker issues two. None of these cells is idle, so that cost does not
show up here, and it would in a cell that was.

What the latency column _does_ support is shape rather than ratio: steadyq's pickup stays flat
across the chaos phases where it has work, and does not drift as the run goes on.

## What the harness cost to use, and what that says about it

Three defects came out of getting one adapter through it, all of them affecting every
Docker-based adapter and none specific to steadyq. They are reported upstream separately.

**A hard kill never reached the container.** `kill-worker` SIGKILLs the process the harness
spawned, which for a Docker adapter is the `docker run` client. `docker run` proxies SIGTERM,
which is why graceful shutdown works and looks clean in the logs, but SIGKILL kills the client
outright and there is nothing left to forward it. Measured before fixing it: client gone,
container `Up 24 seconds`, completions going 3,890 → 4,911 → 6,126 across the eleven seconds
after the kill. In the harness's own output for `chaos_crash_recovery`, the restart phase then
reads 370/s completed against 800 offered, because the replacement worker was splitting the
queue with a worker the harness believed dead. With the container named and reached, the same
phase reads 799/s. Every chaos number in this document comes from a harness patched for that,
and would come from a different reality without it.

**The metrics poller does not reconnect after a Postgres restart.** 357 consecutive
`the connection is closed` errors, and no Postgres-side samples at all from the restart onward,
while adapter samples continued to the end of the run.

**The Postgres healthcheck goes green before TCP is accepting.** `pg_isready` with no `-h` uses
the unix socket, and the entrypoint's temporary init server answers on the socket while
deliberately refusing TCP. So `up --wait` can return before adapters can connect. It bit two
hand-run probes on this box and no scripted runs, which is what a race looks like.

None of that makes the harness a bad instrument. It is the only public one of its kind, its
scenario set is better than anything I would have written, and the third defect is the sort of
thing that only shows up on somebody else's slower disk. But it does mean the published chaos
columns for the Docker adapters are measuring something other than what they say, and that is
worth knowing before comparing anything against them.

## One thing steadyq does that the others do not

steadyq's migration sets per-table autovacuum storage parameters on its hot table:
`autovacuum_vacuum_scale_factor = 0`, `autovacuum_vacuum_threshold = 200`,
`autovacuum_vacuum_cost_delay = 0`. The other two systems run on the cluster defaults that
the harness pins.

This is not a benchmark tweak. It ships in the library, it is in the published schema, and
any consumer of steadyq gets it. It is also a real advantage in exactly the cells above, and
one that pg-boss or river could adopt in their own migrations tomorrow. Read the reclamation
numbers with it in mind: part of what they show is a design decision about vacuum thresholds,
not only a design decision about table shape.

## What is missing

**The pressure scenarios at their real durations.** Upstream runs them for 130 to 370 minutes per
system, which is fourteen hours for one system and beyond what one sitting allows for three. The
held-transaction cell here is fifteen minutes rather than sixty, and `sustained_high_load`,
`active_readers` and the full `long_horizon` were not run at all.

**river measured below its capacity.** Its row in the held-transaction cell is uninterpretable
because it was offered more than it can do, so it entered the phase already collapsing. Re-running
it at around 500 jobs/s would produce a comparable row and has not been done.

**pgmq.** The closest system to steadyq in contract, excluded because the extension needs its
own Postgres image and a separate run means a separate box-state. That is the first gap to
close, and until it is closed the honest statement is that steadyq has not been compared
against its own contract class.

**Any statement about drift over hours.** Everything here is minutes.

**Throughput ceilings.** Nothing here found steadyq's. It was offered 800 jobs/s because that
is the harness default, it delivered 800, and a separate probe drained a standing queue at
3,400/s with 32 workers. Neither number is a ceiling and neither should be quoted as one.

## Reproducing this

`harness-6226cc2.patch` in this directory is every local change to the harness, against the
exact commit these numbers came from. It has been checked to apply cleanly to a fresh clone at
that commit rather than assumed to.

```bash
git clone https://github.com/hardbyte/postgresql-job-queue-benchmarking harness
cd harness
git checkout 6226cc22102f1ebb61e4eaaa647b2f086059bc8c
git apply /path/to/hookrelay/docs/bench/harness-6226cc2.patch

# The adapter itself is not in the patch. Copy apps/bench-adapter into steadyq-bench/ as its
# README describes, generate a lockfile, and build the image.
uv sync --frozen
uv run bench run --scenario chaos_crash_recovery --systems steadyq,pgboss,river
```

The patch is not only the three fixes. It also carries the four registration touchpoints and
the harness README rows, because a patch that leaves the adapter unregistered does not
reproduce anything. The fixes are in `bench_harness/replica_pool.py` (the hard kill reaching
the container), `bench_harness/adapters.py` (the container name it needs to do that) and
`docker-compose.yml` (the healthcheck forcing TCP, and a larger retry budget for a first start
that has to create a dozen databases).

The adapter in the harness tree pins `steadyq` to the published release rather than to this
workspace, so a run resolves the same code from npm that anyone else would get.

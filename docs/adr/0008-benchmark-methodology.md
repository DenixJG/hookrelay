# 8. Benchmark methodology, and success declared before measuring

## Context

This project makes a claim about sustained behaviour. A benchmark written by the author of the
thing being benchmarked, with the target chosen after seeing the numbers, is worth nothing.

## Decision

No benchmark of our own. An adapter is written for an existing third party harness that
already has adapters for pg-boss, river, pgmq, oban and others, with published results and
with scenarios for sustained pressure over hours and for chaos injection.

The success criterion is declared here, before the run: complete the four sustained pressure
scenarios and all of the chaos ones, a band that only three of the eight systems in the
published sweep manage. Peak throughput is reported as data, not as a target.

Separately, the reclamation claim is checked directly in `apps/bench`, because the harness
measures behaviour under load and not whether our access pattern blocks vacuum.

## Consequences

The comparison becomes reproducible by somebody who does not trust us, which is the whole
point. The rival adapters are not ours, the harness is not ours, and the scenarios were not
chosen by us.

The harness names one failure mode for adapters and the adapter is built around avoiding it:
offered load is credited against real elapsed time, not against loop iterations. Our
implementation goes further and computes the debt from a fixed origin rather than accumulating
deltas, because accumulating drifts: ten credits of a tenth of a second sum to
`0.9999999999999999` in floating point, so the tenth job is never owed. That is the same under
metering by a quieter route, and a test caught it.

Percentiles use fixed memory, because an adapter whose memory grows perturbs the thing it is
measuring.

**If the measurement contradicts the claim, the negative result gets published.** A project
that measures and accepts what comes out says more about its author than one that only shows
wins.

At the time of writing the adapter runs correctly against a live database but has not been
offered upstream and the comparison has not been run. The README says so plainly rather than
implying otherwise. If the harness does not accept the adapter, the fallback is to run it
locally and state clearly that the adapter is not upstream.

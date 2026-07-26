import { describe, expect, it } from 'vitest';
import { DEFAULT_RUN_LOOP, errorWaitMs, runLoop, type RunLoopOptions } from '../src/run.ts';

const OPTS: RunLoopOptions = { idlePauseMs: 10, errorBaseMs: 100, errorCapMs: 800 };

/** Collects the waits instead of serving them, so the tests never actually sleep. */
function recorder() {
  const waits: number[] = [];
  return {
    waits,
    sleep: async (ms: number): Promise<void> => {
      waits.push(ms);
      await Promise.resolve();
    },
  };
}

describe('errorWaitMs', () => {
  it('doubles per consecutive failure', () => {
    expect(errorWaitMs(1, OPTS)).toBe(100);
    expect(errorWaitMs(2, OPTS)).toBe(200);
    expect(errorWaitMs(3, OPTS)).toBe(400);
  });

  it('stops at the cap however long the outage runs', () => {
    // An outage lasting hours must not become a wait measured in hours, or recovering is
    // indistinguishable from staying down.
    expect(errorWaitMs(4, OPTS)).toBe(800);
    expect(errorWaitMs(40, OPTS)).toBe(800);
    expect(errorWaitMs(4000, OPTS)).toBe(800);
  });
});

describe('runLoop', () => {
  it('survives a database outage and picks up where it left off', async () => {
    // This is the case a benchmark run found: stop Postgres under a running worker and
    // every claim rejects. The old loop let that reach the top level await and exit the
    // process, and the compose file had no restart policy.
    const outcomes = [
      new Error('terminating connection due to administrator command'),
      new Error('terminating connection due to administrator command'),
      new Error('Connection terminated unexpectedly'),
      { claimed: 3 },
      { claimed: 0 },
    ];
    const seen: unknown[] = [];
    const clock = recorder();
    let ticks = 0;

    await runLoop(
      {
        tick: async () => {
          const outcome = outcomes[ticks];
          ticks += 1;
          await Promise.resolve();
          if (outcome instanceof Error) {
            throw outcome;
          }
          return outcome ?? { claimed: 0 };
        },
        running: () => ticks < outcomes.length,
        sleep: clock.sleep,
        onError: (error) => seen.push(error),
      },
      OPTS,
    );

    expect(ticks).toBe(outcomes.length);
    expect(seen).toHaveLength(3);
    // Backed off while it was failing, then went back to the idle pause once it worked.
    expect(clock.waits).toEqual([100, 200, 400, 10]);
  });

  it('resets the backoff on the tick that works, not on the one that starts', async () => {
    const outcomes = [
      new Error('down'),
      new Error('down'),
      { claimed: 1 },
      new Error('down again'),
      { claimed: 0 },
    ];
    const clock = recorder();
    let ticks = 0;

    await runLoop(
      {
        tick: async () => {
          const outcome = outcomes[ticks];
          ticks += 1;
          await Promise.resolve();
          if (outcome instanceof Error) {
            throw outcome;
          }
          return outcome ?? { claimed: 0 };
        },
        running: () => ticks < outcomes.length,
        sleep: clock.sleep,
        onError: () => undefined,
      },
      OPTS,
    );

    // 100, 200 while failing. The claimed tick resets, so the next failure starts at 100
    // again rather than continuing to 400.
    expect(clock.waits).toEqual([100, 200, 100, 10]);
  });

  it('reports the consecutive count and the wait it is about to take', async () => {
    const reports: Array<[number, number]> = [];
    let ticks = 0;

    await runLoop(
      {
        tick: async () => {
          ticks += 1;
          await Promise.resolve();
          throw new Error('down');
        },
        running: () => ticks < 3,
        sleep: async () => {
          await Promise.resolve();
        },
        onError: (_error, consecutive, waitMs) => reports.push([consecutive, waitMs]),
      },
      OPTS,
    );

    expect(reports).toEqual([
      [1, 100],
      [2, 200],
      [3, 400],
    ]);
  });

  it('pauses only when a tick found nothing', async () => {
    const clock = recorder();
    let ticks = 0;

    await runLoop(
      {
        tick: async () => {
          ticks += 1;
          await Promise.resolve();
          return { claimed: ticks === 2 ? 0 : 5 };
        },
        running: () => ticks < 3,
        sleep: clock.sleep,
        onError: () => undefined,
      },
      OPTS,
    );

    expect(clock.waits).toEqual([10]);
  });

  it('stops without a tick when it is told not to run', async () => {
    let ticks = 0;
    await runLoop(
      {
        tick: async () => {
          ticks += 1;
          await Promise.resolve();
          return { claimed: 0 };
        },
        running: () => false,
        sleep: async () => {
          await Promise.resolve();
        },
        onError: () => undefined,
      },
      DEFAULT_RUN_LOOP,
    );
    expect(ticks).toBe(0);
  });
});

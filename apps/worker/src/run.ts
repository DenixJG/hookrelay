/**
 * The driver around runOnce.
 *
 * It exists because the loop it replaces was `while (running) await runOnce(...)` with
 * nothing around it. A benchmark run that stopped Postgres mid-flight showed what that
 * costs: the claim rejects with "terminating connection due to administrator command", the
 * rejection reaches the top level await, and the process exits non zero. The published
 * compose file had no restart policy either, so the worker stayed dead and deliveries
 * stopped for good after a database blip that Postgres itself recovered from in seconds.
 *
 * A worker is a thing that keeps going. Losing the database is a wait, not an ending.
 */

export interface RunLoopDeps {
  /** One pass over a batch. Whatever it throws is treated as transient. */
  tick: () => Promise<{ claimed: number }>;
  /** False ends the loop, so shutdown stays with the caller. */
  running: () => boolean;
  sleep: (ms: number) => Promise<void>;
  onError: (error: unknown, consecutive: number, waitMs: number) => void;
}

export interface RunLoopOptions {
  /** Pause when a tick found nothing, so an empty queue is not a spin. */
  idlePauseMs: number;
  /** First wait after a failure. Doubles per consecutive failure. */
  errorBaseMs: number;
  errorCapMs: number;
}

export const DEFAULT_RUN_LOOP: RunLoopOptions = {
  idlePauseMs: 1_000,
  errorBaseMs: 1_000,
  errorCapMs: 30_000,
};

/**
 * Backs off exponentially while failures continue, and resets the moment one tick works.
 *
 * The cap matters more than the curve. An outage lasting hours must not turn into a wait
 * measured in hours, or the recovery is indistinguishable from staying down.
 */
export function errorWaitMs(consecutive: number, opts: RunLoopOptions): number {
  const growth = opts.errorBaseMs * 2 ** (consecutive - 1);
  return Math.min(opts.errorCapMs, growth);
}

export async function runLoop(deps: RunLoopDeps, opts: RunLoopOptions): Promise<void> {
  let consecutiveErrors = 0;

  while (deps.running()) {
    try {
      const summary = await deps.tick();
      // Reset on the tick that worked, not on the one that merely started.
      consecutiveErrors = 0;
      if (summary.claimed === 0) {
        await deps.sleep(opts.idlePauseMs);
      }
    } catch (error) {
      consecutiveErrors += 1;
      const wait = errorWaitMs(consecutiveErrors, opts);
      deps.onError(error, consecutiveErrors, wait);
      await deps.sleep(wait);
    }
  }
}

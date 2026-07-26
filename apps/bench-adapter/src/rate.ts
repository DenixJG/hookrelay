/**
 * Credits offered load against real elapsed time.
 *
 * This is the rule the harness singles out, and the failure mode it names. An adapter
 * that assumes each producer iteration takes exactly the nominal period will under
 * meter itself the moment the loop runs slow, and then the comparison against every
 * other system is meaningless: the numbers look fine and describe a load that was never
 * offered.
 *
 * The debt is computed against a fixed origin rather than by accumulating deltas.
 * Accumulating looks equivalent and is not: ten credits of a tenth of a second add up
 * to 0.9999999999999999 in floating point, so the tenth job is never owed. Over a long
 * run that is a steady drift downwards, which is the same under metering by another
 * route.
 */
export interface RateCredit {
  /** How many jobs to enqueue now, given how much real time has passed. */
  take: () => number;
}

export function createRateCredit(opts: {
  targetPerSecond: number;
  now: () => number;
  maxPerTake?: number;
}): RateCredit {
  const origin = opts.now();
  let issued = 0;

  return {
    take: () => {
      const elapsedSeconds = Math.max(0, (opts.now() - origin) / 1000);
      const owed = Math.max(0, Math.floor(opts.targetPerSecond * elapsedSeconds - issued));
      // A cap limits this call, it does not forgive the debt.
      const take = opts.maxPerTake === undefined ? owed : Math.min(owed, opts.maxPerTake);
      issued += take;
      return take;
    },
  };
}

/**
 * The first sample lands on the next wall clock multiple of the period, so plots from
 * different systems line up instead of being offset by whenever each process happened
 * to start.
 */
export function nextSampleBoundary(nowMs: number, periodSeconds: number): number {
  const period = periodSeconds * 1000;
  return Math.ceil(nowMs / period) * period;
}

import { describe, expect, it } from 'vitest';
import { RollingHistogram } from '../src/histogram.ts';
import { createRateCredit, nextSampleBoundary } from '../src/rate.ts';

describe('RollingHistogram', () => {
  it('reports null while the window holds nothing', () => {
    const h = new RollingHistogram(30, 0);
    expect(h.percentile(99, 0)).toBeNull();
  });

  it('estimates percentiles to three significant figures', () => {
    const h = new RollingHistogram(30, 0);
    for (let value = 1; value <= 1000; value += 1) {
      h.record(value, 0);
    }
    // The true p50 is 500 and the true p99 is 990, within the 0.1% bucket width.
    expect(h.percentile(50, 0)).toBeGreaterThan(495);
    expect(h.percentile(50, 0)).toBeLessThan(505);
    expect(h.percentile(99, 0)).toBeGreaterThan(985);
    expect(h.percentile(99, 0)).toBeLessThan(995);
  });

  it('answers several percentiles in one pass with the same values as one at a time', () => {
    const h = new RollingHistogram(30, 0);
    for (let i = 1; i <= 1000; i += 1) {
      h.record(i, 0);
    }

    expect(h.percentiles([50, 95, 99], 0)).toEqual([
      h.percentile(50, 0),
      h.percentile(95, 0),
      h.percentile(99, 0),
    ]);
  });

  it('returns percentiles in the order asked for, not in sorted order', () => {
    const h = new RollingHistogram(30, 0);
    for (let i = 1; i <= 1000; i += 1) {
      h.record(i, 0);
    }

    const [p99, p50] = h.percentiles([99, 50], 0);
    expect(p99).toBeGreaterThan(p50!);
  });

  it('keeps memory flat across a million observations', () => {
    const h = new RollingHistogram(30, 0);
    const before = h.bytes;
    for (let i = 0; i < 1_000_000; i += 1) {
      h.record(1 + (i % 5000), 0);
    }
    // Bounded memory is not a nicety here. An adapter that grows perturbs the very
    // thing it is measuring.
    expect(h.bytes).toBe(before);
    expect(h.percentile(99, 0)).not.toBeNull();
  });

  it('drops observations that fall out of the window', () => {
    const h = new RollingHistogram(30, 0);
    h.record(500, 0);
    expect(h.percentile(50, 0)).toBeGreaterThan(400);

    // Thirty one seconds later that observation is gone.
    expect(h.percentile(50, 31_000)).toBeNull();
  });

  it('keeps observations that are still inside the window', () => {
    const h = new RollingHistogram(30, 0);
    h.record(500, 0);
    expect(h.percentile(50, 29_000)).not.toBeNull();
  });

  it('survives a clock that jumps far ahead', () => {
    const h = new RollingHistogram(30, 0);
    h.record(500, 0);
    expect(h.percentile(50, 10_000_000)).toBeNull();
    h.record(7, 10_000_000);
    expect(h.percentile(50, 10_000_000)).toBeGreaterThan(0);
  });
});

describe('createRateCredit', () => {
  it('credits on elapsed time and not on how often it is called', () => {
    // The rule the harness names, and the failure mode it warns about. Two seconds
    // pass in one call, so two seconds of load is owed.
    let clock = 0;
    const credit = createRateCredit({ targetPerSecond: 100, now: () => clock });

    clock = 2000;
    expect(credit.take()).toBe(200);
  });

  it('does not owe anything when no time has passed', () => {
    let clock = 0;
    const credit = createRateCredit({ targetPerSecond: 100, now: () => clock });
    clock = 1000;
    expect(credit.take()).toBe(100);
    expect(credit.take()).toBe(0);
  });

  it('carries the fraction forward instead of rounding it away', () => {
    let clock = 0;
    const credit = createRateCredit({ targetPerSecond: 1, now: () => clock });

    // Ten calls of a tenth of a second each owe exactly one job, not zero.
    let total = 0;
    for (let i = 1; i <= 10; i += 1) {
      clock = i * 100;
      total += credit.take();
    }
    expect(total).toBe(1);
  });

  it('does not spend credit it was not allowed to take', () => {
    let clock = 0;
    const credit = createRateCredit({ targetPerSecond: 1000, now: () => clock, maxPerTake: 100 });

    clock = 1000;
    expect(credit.take()).toBe(100);
    // The other nine hundred are still owed rather than quietly dropped.
    clock = 1000;
    expect(credit.take()).toBe(100);
  });
});

describe('nextSampleBoundary', () => {
  it('lands on the next wall clock multiple of the period', () => {
    expect(nextSampleBoundary(0, 30)).toBe(0);
    expect(nextSampleBoundary(1, 30)).toBe(30_000);
    expect(nextSampleBoundary(29_999, 30)).toBe(30_000);
    expect(nextSampleBoundary(30_001, 30)).toBe(60_000);
  });
});

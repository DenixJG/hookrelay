/**
 * A rolling latency histogram with fixed memory.
 *
 * The harness requires percentiles computed in bounded memory to three significant
 * figures, and over a thirty second rolling window. Keeping the observations would be
 * simpler and would grow without limit, which is the one thing a benchmark adapter must
 * not do: it would perturb the very thing being measured.
 *
 * Buckets are spaced geometrically, so relative error is constant across the range
 * rather than tiny for small values and useless for large ones. Three significant
 * figures means a step of 0.1%, which is 1.001 per bucket.
 */
const STEP = 1.001;
const LOG_STEP = Math.log(STEP);
/** Enough buckets for one microsecond up to about eleven days. */
const BUCKETS = 21_000;

function bucketOf(valueMs: number): number {
  if (valueMs <= 0) {
    return 0;
  }
  const index = Math.round(Math.log(valueMs) / LOG_STEP) + BUCKETS / 2;
  return Math.min(BUCKETS - 1, Math.max(0, index));
}

function valueOf(bucket: number): number {
  return Math.exp((bucket - BUCKETS / 2) * LOG_STEP);
}

export class RollingHistogram {
  private readonly slots: Int32Array[];
  private readonly totals: Int32Array;
  /** Scratch space for merging the window. Allocated once, never grown. */
  private readonly merged: Int32Array;
  private current = 0;
  private currentSecond: number;

  private readonly windowSeconds: number;

  /**
   * One slot per second of the window, so expiry is dropping a slot.
   *
   * The field is declared and assigned rather than written as a constructor parameter
   * property. Node strips types, it does not transform, and a parameter property
   * generates code, so it fails at load time while the test runner transpiles it
   * happily. erasableSyntaxOnly in the base tsconfig now turns that into a compile
   * error instead of a surprise at start up.
   */
  constructor(windowSeconds: number, nowMs: number) {
    this.windowSeconds = windowSeconds;
    this.slots = Array.from({ length: windowSeconds }, () => new Int32Array(BUCKETS));
    this.totals = new Int32Array(windowSeconds);
    this.merged = new Int32Array(BUCKETS);
    this.currentSecond = Math.floor(nowMs / 1000);
  }

  record(valueMs: number, nowMs: number): void {
    this.rotate(nowMs);
    const bucket = bucketOf(valueMs);
    const slot = this.slots[this.current];
    if (slot === undefined) {
      return;
    }
    slot[bucket] = (slot[bucket] ?? 0) + 1;
    this.totals[this.current] = (this.totals[this.current] ?? 0) + 1;
  }

  /** Returns null when the window holds nothing, rather than a made up zero. */
  percentile(p: number, nowMs: number): number | null {
    return this.percentiles([p], nowMs)[0] ?? null;
  }

  /**
   * Several percentiles in one pass over the window.
   *
   * Every tick wants p50, p95 and p99 together. Asking one at a time re-walked twenty one
   * thousand buckets across thirty slots for each of them, and the adapter's own cost
   * lands inside the measurement.
   */
  percentiles(ps: number[], nowMs: number): Array<number | null> {
    this.rotate(nowMs);

    let samples = 0;
    for (const total of this.totals) {
      samples += total;
    }
    if (samples === 0) {
      return ps.map(() => null);
    }

    this.merged.fill(0);
    for (const slot of this.slots) {
      for (let bucket = 0; bucket < BUCKETS; bucket += 1) {
        const count = slot[bucket] ?? 0;
        if (count !== 0) {
          this.merged[bucket] = (this.merged[bucket] ?? 0) + count;
        }
      }
    }

    // Ascending targets, so one walk of the merged buckets answers all of them.
    const order = ps.map((p, index) => ({ p, index })).sort((a, b) => a.p - b.p);
    const out: Array<number | null> = ps.map(() => null);
    let next = 0;
    let seen = 0;

    for (let bucket = 0; bucket < BUCKETS && next < order.length; bucket += 1) {
      seen += this.merged[bucket] ?? 0;
      while (next < order.length && seen >= Math.ceil((order[next]!.p / 100) * samples)) {
        // Three significant figures, which is what the contract asks for.
        out[order[next]!.index] = Number(valueOf(bucket).toPrecision(3));
        next += 1;
      }
    }

    return out;
  }

  get bytes(): number {
    return this.slots.length * BUCKETS * 4 + this.totals.byteLength + this.merged.byteLength;
  }

  private rotate(nowMs: number): void {
    const second = Math.floor(nowMs / 1000);
    if (second === this.currentSecond) {
      return;
    }
    const elapsed = Math.min(this.windowSeconds, second - this.currentSecond);
    for (let step = 0; step < elapsed; step += 1) {
      this.current = (this.current + 1) % this.windowSeconds;
      this.slots[this.current]!.fill(0);
      this.totals[this.current] = 0;
    }
    this.currentSecond = second;
  }
}

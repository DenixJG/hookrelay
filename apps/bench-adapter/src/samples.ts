/**
 * The lines the harness reads on stdout. One descriptor at launch, then one JSON object
 * per metric per tick. Logs go to stderr, because anything printed to stdout that is not
 * a record corrupts the run.
 */

export interface Descriptor {
  kind: 'descriptor';
  system: string;
  event_tables: string[];
  extensions: string[];
  version: string;
  schema_version: string;
  db_name: string;
  started_at: string;
}

/**
 * The harness checks this against the static manifest and fails the run on drift, so the
 * tables and extensions here have to be a superset of adapter.json.
 */
export function buildDescriptor(opts: {
  system: string;
  eventTables: string[];
  version: string;
  schemaVersion: string;
  dbName: string;
  startedAt: Date;
}): Descriptor {
  return {
    kind: 'descriptor',
    system: opts.system,
    event_tables: opts.eventTables,
    // steadyq needs none, which is the point of it.
    extensions: [],
    version: opts.version,
    schema_version: opts.schemaVersion,
    db_name: opts.dbName,
    started_at: opts.startedAt.toISOString(),
  };
}

export interface Sample {
  t: string;
  system: string;
  kind: 'adapter';
  subject_kind: 'adapter';
  subject: '';
  metric: string;
  value: number;
  window_s: number;
}

export interface Metric {
  metric: string;
  value: number | null;
  /**
   * The window the value describes. Thirty for the rolling latency percentiles, the
   * sample period for the rates, and zero for queue depth, which is a reading rather than
   * an average. The harness lays these on a shared timebase, so a rate labelled with the
   * wrong window is a wrong number and not a cosmetic slip.
   */
  windowSeconds: number;
}

/**
 * A metric with nothing behind it is left out rather than sent as zero. A claim p99 of
 * zero would read as instant pickup, and a plot built on that is worse than a gap.
 */
export function buildSamples(opts: { system: string; at: Date; metrics: Metric[] }): Sample[] {
  const t = opts.at.toISOString();
  const out: Sample[] = [];

  for (const { metric, value, windowSeconds } of opts.metrics) {
    if (value === null || !Number.isFinite(value)) {
      continue;
    }
    out.push({
      t,
      system: opts.system,
      kind: 'adapter',
      subject_kind: 'adapter',
      subject: '',
      metric,
      value,
      window_s: windowSeconds,
    });
  }

  return out;
}

export function writeLines(lines: Array<Descriptor | Sample>, out: (line: string) => void): void {
  for (const line of lines) {
    out(`${JSON.stringify(line)}\n`);
  }
}

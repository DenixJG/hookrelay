/**
 * The lines the harness reads on stdout. One descriptor at launch, then one JSON sample
 * per line. Logs go to stderr, because anything printed to stdout that is not a sample
 * corrupts the run.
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

/**
 * A metric with nothing behind it is left out rather than sent as zero. A claim p99 of
 * zero would read as instant pickup, and a plot built on that is worse than a gap.
 */
export function buildSamples(opts: {
  system: string;
  at: Date;
  windowSeconds: number;
  metrics: Record<string, number | null>;
}): Sample[] {
  const t = opts.at.toISOString();
  const out: Sample[] = [];

  for (const [metric, value] of Object.entries(opts.metrics)) {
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
      window_s: opts.windowSeconds,
    });
  }

  return out;
}

export function writeLines(lines: Array<Descriptor | Sample>, out: (line: string) => void): void {
  for (const line of lines) {
    out(`${JSON.stringify(line)}\n`);
  }
}

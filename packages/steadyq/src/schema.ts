import { assertSchemaName } from './identifiers.ts';

function v1(schema: string): string {
  assertSchemaName(schema);
  return `
CREATE TABLE IF NOT EXISTS ${schema}.steadyq_jobs (
    id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    queue         text        NOT NULL,
    payload       jsonb       NOT NULL,
    attempt       int         NOT NULL DEFAULT 0,
    max_attempts  int         NOT NULL DEFAULT 14,
    available_at  timestamptz NOT NULL,
    partition_key text,
    dedupe_key    text,
    leased_by     text,
    leased_at     timestamptz,
    enqueued_at   timestamptz NOT NULL
);

-- Single purpose: the claim ordering. Nothing else may rely on this index.
CREATE INDEX IF NOT EXISTS steadyq_jobs_claim
    ON ${schema}.steadyq_jobs (queue, available_at, id);

CREATE UNIQUE INDEX IF NOT EXISTS steadyq_jobs_dedupe
    ON ${schema}.steadyq_jobs (queue, dedupe_key)
    WHERE dedupe_key IS NOT NULL;

-- The hot table stays small by construction, so absolute thresholds beat the
-- default relative scale factor.
ALTER TABLE ${schema}.steadyq_jobs SET (
    autovacuum_vacuum_scale_factor  = 0.0,
    autovacuum_vacuum_threshold     = 200,
    autovacuum_analyze_scale_factor = 0.0,
    autovacuum_analyze_threshold    = 200,
    autovacuum_vacuum_cost_delay    = 0
);

-- Append only, partitioned by day. Retention drops partitions instead of
-- deleting rows, which is the whole point: DROP leaves no dead tuples.
CREATE TABLE IF NOT EXISTS ${schema}.steadyq_history (
    job_id      bigint      NOT NULL,
    queue       text        NOT NULL,
    outcome     text        NOT NULL CHECK (outcome IN ('completed', 'failed')),
    attempts    int         NOT NULL,
    enqueued_at timestamptz NOT NULL,
    finished_at timestamptz NOT NULL,
    last_error  text
) PARTITION BY RANGE (finished_at);
`;
}

function v2(schema: string): string {
  assertSchemaName(schema);
  return `
-- Ordered claiming asks whether a partition already has a job in flight. Without
-- this index that question scans the table on every claim.
CREATE INDEX IF NOT EXISTS steadyq_jobs_partition
    ON ${schema}.steadyq_jobs (queue, partition_key)
    WHERE partition_key IS NOT NULL;
`;
}

export const MIGRATIONS: ReadonlyArray<{
  version: number;
  sql: (schema: string) => string;
}> = [
  { version: 1, sql: v1 },
  { version: 2, sql: v2 },
];

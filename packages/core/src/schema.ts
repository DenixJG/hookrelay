/**
 * Unqualified on purpose. The migration sets search_path for the transaction, so
 * the schema name is interpolated once instead of fourteen times, which is where
 * mistakes get in.
 */
const V1 = `
CREATE TABLE IF NOT EXISTS hookrelay_tenants (
    id         text        PRIMARY KEY,
    name       text        NOT NULL,
    created_at timestamptz NOT NULL
);

-- Keys are stored as the sha256 of the presented token, so a table dump hands
-- over hashes rather than working credentials.
CREATE TABLE IF NOT EXISTS hookrelay_api_keys (
    token_sha256 bytea       PRIMARY KEY,
    tenant_id    text        NOT NULL REFERENCES hookrelay_tenants (id),
    label        text        NOT NULL,
    created_at   timestamptz NOT NULL,
    revoked_at   timestamptz
);

CREATE TABLE IF NOT EXISTS hookrelay_subscriptions (
    id          uuid        PRIMARY KEY,
    tenant_id   text        NOT NULL REFERENCES hookrelay_tenants (id),
    url         text        NOT NULL,
    secret      text        NOT NULL,
    event_types text[]      NOT NULL,
    status      text        NOT NULL CHECK (status IN ('active', 'paused', 'quarantined')),
    created_at  timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS hookrelay_subscriptions_active
    ON hookrelay_subscriptions (tenant_id)
    WHERE status = 'active';

CREATE TABLE IF NOT EXISTS hookrelay_events (
    id         uuid        PRIMARY KEY,
    tenant_id  text        NOT NULL REFERENCES hookrelay_tenants (id),
    type       text        NOT NULL,
    data       jsonb       NOT NULL,
    created_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS hookrelay_events_tenant_time
    ON hookrelay_events (tenant_id, created_at DESC);

-- One row per event and subscription pair, carrying the state an operator can
-- query. This exists so the admin api never reads a steadyq table: the queue is
-- a published package and its schema is not our api.
--
-- 'failed' and 'dead' are kept apart on purpose. failed is the receiver
-- rejecting the message, a 404 for instance, and retrying it changes nothing
-- until someone fixes something. dead is having run out of attempts, and that is
-- the natural candidate for a manual retry. Merging them would make the dead
-- letter queue useless.
CREATE TABLE IF NOT EXISTS hookrelay_deliveries (
    id              uuid        PRIMARY KEY,
    tenant_id       text        NOT NULL REFERENCES hookrelay_tenants (id),
    event_id        uuid        NOT NULL REFERENCES hookrelay_events (id),
    subscription_id uuid        NOT NULL REFERENCES hookrelay_subscriptions (id),
    state           text        NOT NULL CHECK (state IN ('pending', 'delivered', 'failed', 'dead')),
    attempts        int         NOT NULL DEFAULT 0,
    last_status     int,
    last_error      text,
    next_attempt_at timestamptz,
    created_at      timestamptz NOT NULL,
    updated_at      timestamptz NOT NULL
);

-- Matches the listing query, cursor included.
CREATE INDEX IF NOT EXISTS hookrelay_deliveries_listing
    ON hookrelay_deliveries (tenant_id, state, created_at DESC, id DESC);

-- The dead letter queue is the query an operator runs most, so it gets its own
-- small partial index.
CREATE INDEX IF NOT EXISTS hookrelay_deliveries_dead
    ON hookrelay_deliveries (tenant_id, created_at DESC)
    WHERE state = 'dead';

-- Append only, partitioned by day. Verbose bodies and errors live here rather
-- than on the row the listing reads.
CREATE TABLE IF NOT EXISTS hookrelay_delivery_attempts (
    delivery_id      uuid        NOT NULL REFERENCES hookrelay_deliveries (id),
    attempt          int         NOT NULL,
    status           int,
    error            text,
    response_snippet text,
    duration_ms      int         NOT NULL,
    attempted_at     timestamptz NOT NULL
) PARTITION BY RANGE (attempted_at);

CREATE INDEX IF NOT EXISTS hookrelay_delivery_attempts_by_delivery
    ON hookrelay_delivery_attempts (delivery_id, attempt);

-- Idempotency records for the ingest endpoint. The lookup key is composite,
-- never the client key on its own.
CREATE TABLE IF NOT EXISTS hookrelay_idempotency (
    tenant_id   text        NOT NULL REFERENCES hookrelay_tenants (id),
    key         text        NOT NULL,
    fingerprint bytea       NOT NULL,
    state       text        NOT NULL CHECK (state IN ('in_flight', 'completed')),
    status_code int,
    response    jsonb,
    created_at  timestamptz NOT NULL,
    PRIMARY KEY (tenant_id, key)
);
`;

/**
 * The circuit breaker needs columns that do not exist yet, and an ALTER cannot be
 * expressed as a repeatable CREATE IF NOT EXISTS. That is what turns this into a
 * versioned list rather than one idempotent blob.
 *
 * Quarantine deliberately does not touch `status`. A status that stops new
 * deliveries would drop events for that subscriber, which is the opposite of what a
 * retry window is for. It defers instead, and the deferral is visible so an operator
 * can decide to pause the subscription on purpose.
 */
const V2 = `
ALTER TABLE hookrelay_subscriptions
    ADD COLUMN IF NOT EXISTS consecutive_failures int NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS quarantined_until    timestamptz,
    ADD COLUMN IF NOT EXISTS quarantine_level     int NOT NULL DEFAULT 0;
`;

/**
 * Retention needs an index to stand on.
 *
 * Purging idempotency records is a DELETE rather than a partition drop, and it cannot be
 * anything else: Postgres refuses a unique constraint on a partitioned table unless the
 * constraint covers the partition key, so partitioning by created_at would mean a primary key
 * of (tenant_id, key, created_at). That allows the same key in two partitions, which is
 * precisely what this table exists to prevent. See ADR 10.
 *
 * Without this index the delete is a sequential scan of a table with no upper bound on its
 * size, which is the opposite of what a retention job should cost.
 */
const V3 = `
CREATE INDEX IF NOT EXISTS hookrelay_idempotency_by_created_at
    ON hookrelay_idempotency (created_at);
`;

export const CORE_MIGRATIONS: ReadonlyArray<{ version: number; sql: string }> = [
  { version: 1, sql: V1 },
  { version: 2, sql: V2 },
  { version: 3, sql: V3 },
];

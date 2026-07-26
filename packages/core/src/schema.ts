/**
 * Unqualified on purpose. The migration sets search_path for the transaction, so
 * the schema name is interpolated once instead of fourteen times, which is where
 * mistakes get in.
 */
export const CORE_DDL = `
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

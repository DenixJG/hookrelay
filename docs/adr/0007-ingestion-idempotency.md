# 7. Ingestion idempotency, and the transactional outbox

## Context

A producer that does not get an answer will retry, and it has no way to know whether the first
attempt landed. Without a way to recognise the retry, one business event becomes several
webhooks.

Separately, accepting an event and queueing its deliveries are two writes. If the second
fails, the event exists and nothing will ever deliver it.

## Decision

`Idempotency-Key` is required on the ingest endpoint, and its semantics follow the IETF
HTTPAPI draft: a completed request replays its original response, a request still in flight
answers `409`, and the same key with a different body answers `422`. Errors are RFC 9457
problem documents.

The event row and one job per matching subscription are written in a single transaction, which
is the outbox pattern rather than a hopeful sequence of writes.

## Consequences

Reserving the key has to be its own committed statement, separate from the work it guards.
Inside the ingest transaction the in flight row would be invisible to everybody until commit,
so the conflict answer could never happen. This is not an optimisation, it is the difference
between the feature working and not.

A process that dies between reserving and finishing would leave that key answering `409`
forever, so a record left in flight for more than a minute is taken over. The `UPDATE` that
takes it over names the old state and timestamp in its `WHERE` clause, so two takers cannot
both win.

The body check comes before the state check, so a key reused with a different payload answers
`422` even if the original request completed. That is what the draft asks for and it is the
right order: the caller has made a mistake worth telling them about.

The lookup key is composite, always including the tenant, so two tenants can use the same
string without colliding.

Making the outbox possible is what forced an addition to `steadyq`: `enqueue` accepts an
optional executor so the insert can join a transaction the caller already owns. A test proves
the window is closed by making the enqueue throw and checking the event is gone.

Retention on idempotency records is 24 hours, published in the documentation because the draft
asks implementations to state it.

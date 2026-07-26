# 4. At-least-once, and what that asks of the receiver

## Context

Between "the receiver processed this" and "we recorded that the receiver processed it" there
are two systems and no shared transaction. A worker can succeed at the delivery and die
before the acknowledgement lands.

## Decision

Delivery is at-least-once, the limit is stated rather than hidden, and the contract with the
receiver is published: deduplicate on `webhook-id`, which is stable across retries.

Exactly-once is not offered, and the documentation says why rather than staying quiet about
it.

## Consequences

A worker that dies between the `POST` and the `ack` will see the job again when its lease
expires, and the receiver will get the event twice. That is a real duplicate, not a
theoretical one, and there is a test that kills a worker in flight to prove the job comes
back.

The same reasoning fixes an ordering question in the worker. The delivery record is written
before the queue operation, deliberately. Dying between the two leaves a duplicate, which is
already the contract. The other order would leave a delivery stuck in `pending` with no job
behind it, and nothing would ever resolve that.

Receivers that cannot deduplicate will see duplicate side effects. There is no version of
this system that avoids that without cooperation from the receiver, so the honest move is to
say so in the README instead of implying a guarantee we cannot keep.

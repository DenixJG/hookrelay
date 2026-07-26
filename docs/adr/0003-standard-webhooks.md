# 3. Standard Webhooks rather than a homegrown signature

## Context

A receiver has to be able to tell that a webhook came from us and has not been altered or
replayed. Every provider solves this, and most of them invented their own header names,
their own signed string and their own tolerance rules.

## Decision

Implement the [Standard Webhooks](https://www.standardwebhooks.com/) specification rather
than a scheme of our own.

Headers are `webhook-id`, `webhook-timestamp` and `webhook-signature`. The signed string is
`id.timestamp.payload` with the timestamp in Unix seconds. The value is `v1,<base64>` from
HMAC-SHA256, and the secret carries a `whsec_` prefix with the key being the base64 decoded
remainder. Several signatures separated by spaces in one header allow a secret to rotate
with no gap.

## Consequences

The important consequence is that conformance is checked by someone else's code. The test
suite verifies our signatures with the official `standardwebhooks` library, so the claim is
not self assessed. That library is a development dependency whose only job is to be an
independent arbiter, which is why those tests live in their own file.

Receivers can use the official libraries in nine languages, or the specification's own web
verifier, instead of reading our documentation and trusting it.

`webhook-id` doubles as the idempotency key the receiver should deduplicate on, so no
proprietary header is needed for that either.

The asymmetric scheme, `v1a` with ed25519, is left out. The reason is verifiable rather
than a matter of taste: the official JavaScript library does not implement it, so there
would be nothing independent to check conformance against. That is documented as a
deliberate omission.

# Architecture decisions

One file per decision, named `NNNN-short-title.md`. A record explains what was
decided, what the alternatives were, and what it costs. Records are not edited
once merged. A decision that turns out wrong gets a new record that supersedes
the old one, so the reasoning stays readable in order.

Planned records, in the order they are expected to land:

| Number | Decision                                                            |
| ------ | ------------------------------------------------------------------- |
| 0001   | PostgreSQL as the only infrastructure, and what makes it viable     |
| 0002   | Visibility timeout instead of an explicit state column              |
| 0003   | Adopting Standard Webhooks rather than a homegrown signature format |
| 0004   | At-least-once delivery, its limit, and the receiver contract        |
| 0005   | SSRF defence, with the DNS rebinding window as the core problem     |
| 0006   | Per partition ordering through advisory locks                       |
| 0007   | Ingestion idempotency following the IETF draft                      |
| 0008   | Benchmark methodology and success criteria declared up front        |
| 0009   | pnpm only, and the supply chain posture                             |

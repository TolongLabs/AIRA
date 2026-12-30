# ADR-0263: Hold Messages While the Core Restarts

- **Date:** 2026-12-30
- **Status:** Accepted
- **Group:** [Deployment](README.md#deployment)

## Decision

The legacy photo helper [holds a message](../trd/system.md#while-the-legacy-photo-route-is-on) that the core has not
answered and asks again, for as long as the gateway retries an ordinary turn. A deploy proceeds with the photo route on
only while [such a helper is live](../trd/deployment.md#corrected-gateway-helper-evidence).

## Rationale

The helper consumed every message that arrived while the core did not answer, and the sender got no reply and no notice.
That loses ordinary messages, not only photo requests, at each restart. Releasing an unanswered message to Hermes
instead could answer it twice, or run the old photo sender without the core's permission.

## Consequences

- The gateway host needs one manual helper update. Until then, a deploy defers.
- A message without an answer is never released. Its sender gets one failure line.
- A killed gateway still loses the messages that it holds, because their text stays in memory only.
- A standalone photo route keeps its earlier behavior.

## Source

[Issue 657](https://github.com/TolongLabs/AIRA/issues/657).

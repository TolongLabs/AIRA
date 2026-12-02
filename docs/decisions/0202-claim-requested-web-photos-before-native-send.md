# ADR-0202: Claim Requested Web Photos Before Native Send

- **Date:** 2026-12-03
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)
- **Extends:** [ADR-0193](0193-claim-standalone-typed-deliveries-once.md)

## Decision

A current member grants a bounded subject-specific preparation before external reading. One authenticated
native event then owns one image claim in the shared delivery ledger. Seal factual reply variants before
the claim and select the reply using the native evidence.

## Rationale

A model declaration or file receipt cannot prove authority or delivery. A lost response after native
invocation cannot establish that nothing was sent. Prefer an honest uncertain outcome over a second
image attempt and ask for clarification instead of guessing an ambiguous subject.
See [issue 361](https://github.com/TolongLabs/AIRA/issues/361) and
[requested photo delivery](../trd/storage.md#requested-photo-delivery).

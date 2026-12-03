# ADR-0204: Use Dedicated Image Search For Photo Delivery

- **Date:** 2026-12-04
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)
- **Extends:** [ADR-0203](0203-execute-grounded-photo-requests-in-code.md)

## Decision

Prefer [dedicated Google Images discovery](https://serpapi.com/google-images-api) through the already configured
SerpApi credential.
Keep Exa page-image discovery as a bounded fallback when dedicated results are absent or ineligible.
Require image-specific title and original source evidence, and retain the guarded download,
format and decode checks. A bounded spelling correction permits comparison only, never new
authority. A clear appearance question implies a photo, as do explicit continuation requests;
support an explicitly requested aerial view.

## Rationale

A live replay of an admitted, pinned public landmark request returned ten Exa page images but no
eligible candidate. Dedicated image search produced relevant original assets, and supplied a
spelling correction for a misspelled landmark. The latest pilot also exposed continuation and
appearance requests that never entered preparation. These are separate failures from native
transport. Keep the existing one-slot budget, consent, receipts and native claim ledger.
See [issue 361](https://github.com/TolongLabs/AIRA/issues/361).

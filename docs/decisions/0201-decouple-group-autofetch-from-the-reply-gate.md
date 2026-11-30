# ADR-0201: Decouple Group Autofetch From the Reply Gate

- **Date:** 2026-11-30
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)
- **Extends:** [ADR-0119](0119-deliver-autofetch-media-in-active-dms-and-groups.md)

## Decision

Offer group messages to the existing autofetch helper once, regardless of whether the mention gate admits a reply.
Keep the authorized DM path and core eligibility rules unchanged.

## Rationale

A group link should deliver its eligible attachments whether or not the sender addresses AIRA.
The old hook ran only when the reply gate dropped the message. See [Autofetch](../trd/media-pipelines.md#autofetch).

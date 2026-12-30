# ADR-0256: Run Only the Pinned Bridge for WhatsApp Pairing

- **Date:** 2026-12-30
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)

## Decision

A standalone owner can link a dedicated WhatsApp account from the dashboard. The
[managed runtime](../trd/whatsapp-runtime.md) is a second container on AIRA's own image. It runs the pinned public
Hermes WhatsApp bridge and nothing else from Hermes. The host downloads the bridge and checks every file by its hash.
Any doubt about the account, the session or the saved state closes the connection until the core has read its record
again.

## Rationale

Until now AIRA paired no account: an owner had to install and pair Hermes first, which is the hardest setup step. A full
Hermes would bring its own commands, pairing codes and fallback model, each of which could answer a stranger. The
bridge alone has none of them. One of its packages is licensed under GPL-3.0, so AIRA does not redistribute it.

## Consequences

- An installation uses the managed runtime or an attached Hermes profile, never both.
- The first preparation needs network access to the public source and the package registry.
- If a wrong account cannot be recorded and the core also restarts, the bridge can start once more until it reports its
  account.
- All evidence is synthetic. Pairing with a real phone is not proven.

## Source

[Issue 608](https://github.com/TolongLabs/AIRA/issues/608).

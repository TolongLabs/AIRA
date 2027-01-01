# ADR-0265: Offer Update Notices That Only the CLI Shows

- **Date:** 2026-12-30
- **Status:** Amended by [ADR-0300](0300-standalone-installs-update-themselves.md)
- **Group:** [Deployment](README.md#deployment)

## Decision

Manual updates stay the default and send nothing. An owner can opt in to notices: one daily systemd user timer per
installation, or a check during `aira status`. A notice only reports a release; `aira update` alone switches the core.

A check compares the `stable` image index with the latest release record over HTTPS. It verifies no signature, and each
notice says so.

## Rationale

The supported host has Python and Docker only. It cannot verify the signed promotion records without a new tool.
A check of our own that reads an attestation and skips its signature would look stronger than it is.

A background service was rejected, because an owner who never opted in would send requests.

## Consequences

- Someone who can write this repository's releases and packages can show a false notice, as they can already move
  `stable`.
- A timer of an owner without lingering runs only while that owner is logged in.

## Source

[Issue 602](https://github.com/TolongLabs/AIRA/issues/602).

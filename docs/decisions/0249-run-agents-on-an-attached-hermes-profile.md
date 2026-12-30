# ADR-0249: Run Agents on an Attached Hermes Profile

- **Date:** 2026-12-30
- **Status:** Accepted
- **Group:** [Deployment](README.md#deployment)

## Decision

A standalone install can run Agents MCP in direct messages through an attached Hermes v0.23.4 profile. The reviewed
legacy helper is reused unchanged behind a small wrapper, as a separate capability that is negotiated and revoked on its
own. Group sharing stays off there. The managed WhatsApp runtime refuses.

`aira agents setup` gives the install its public address through Tailscale Funnel or an HTTPS address the owner runs.
The connector is a separate Compose project that can reach only the agents port.

## Rationale

New owners get a standalone install, where [Agents MCP is refused](https://github.com/TolongLabs/AIRA/issues/615). The
service needs proof of who wrote a message, quoted ids, a filter before Hermes and native ids of sent cards. The typed
adapter has none of these, and it runs after Hermes admits a message. The legacy helper has all of them, is already
reviewed, and the public bridge gives the same evidence once the photo patch is in place.

A new adapter for all three Hermes versions was rejected. It would repeat reviewed security code to serve versions an
owner can upgrade from. Group sharing needs current membership, which has not been proved on this transport.

Funnel is recommended because its relay cannot read the messages and needs no domain. Cloudflare can read them and needs
a Worker that depends on a beta feature. An address run by the maintainers would carry other people's messages.

## Consequences

- An owner on an older Hermes version must upgrade it first.
- The photo files must be installed, even if the owner does not use web photos.
- Other attachment changes wait until the agents generation is removed.
- A core without the capability starts with the service closed, where it used to refuse to start.

## Source

[Issue 615](https://github.com/TolongLabs/AIRA/issues/615).

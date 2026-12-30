# ADR-0261: Let an Ended Session Leave Without a Login

- **Date:** 2026-12-30
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)

## Decision

Accept an unauthenticated `POST /sessions/leave` that ages a session's last-seen time by at most 30 minutes.

## Rationale

A client's exit hook runs outside its MCP connection and holds no key. Its session id is enough for a change that the
next tool call undoes. Moving the last-seen time needs no new column. See [leaving](../trd/agents.md#leaving).

## Consequences

Anyone with a session id can show that session as not active until its next call. The list reads “Seen 30m” for a
session that left just now, and expiry can come up to 30 minutes sooner.

## Source

[Issue #645](https://github.com/TolongLabs/AIRA/issues/645), 30 Dec 2026.

# ADR-0270: Ship Codex and OpenCode Hooks as Files to Copy

- **Date:** 2027-01-01
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)

## Decision

Keep a Codex `hooks.json` and one OpenCode plugin file beside the Claude Code plugin. The person copies them and
writes their AIRA address into the copy.

## Rationale

Neither app asks for a plugin setting as Claude Code does, and each reads these files from its own configuration
folder. Codex reuses the Claude Code end script, so one script holds the address and id checks. A published package
would add a release step for two small files. See [the Codex hooks](../trd/agents.md#codex-hooks) and
[the OpenCode plugin](../trd/agents.md#opencode-plugin).

## Consequences

A copy does not update itself. Codex needs a new trust after a change. Windows is not supported.

## Source

[Issue #676](https://github.com/TolongLabs/AIRA/issues/676), 1 Jan 2027.

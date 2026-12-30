# ADR-0264: Offer an Optional Claude Code Plugin With Shell Hooks

- **Date:** 2026-12-30
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)

## Decision

Publish the plugin from this repository's own marketplace. Its end hook is one POSIX `sh` script that uses `curl`, and
the person sets their AIRA address as a plugin option. The connection never depends on it.

## Rationale

A `SessionEnd` hook can only run a command here: an `mcp_tool` hook does not run on that event in Claude Code 2.1.358.
Claude Code installs without Node or Bun, so the script cannot rely on either. Each installation has its own address,
and Claude Code takes a plugin option only from user or managed settings. See
[the plugin](../trd/agents.md#claude-code-plugin).

## Consequences

Native Windows without Git for Windows is not supported.

## Source

[Issue #645](https://github.com/TolongLabs/AIRA/issues/645), 30 Dec 2026.

# ADR-0235: Keep Timed Video Evidence

- **Date:** 2026-12-30
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)

## Decision

Ask for source times in the existing video description and speech fields. Keep both ends of long speech when
the watcher summarizes it or the prompt has to shorten it. Preserve the separate coverage and gap labels.

## Rationale

A timestamped interval alone cannot locate a specific remark. Removing the end also loses the answer to a question
about the closing words. The watcher can supply this evidence during the existing read. A reply may cite a time
only when the evidence supports it.

## Source

[Issue #560](https://github.com/TolongLabs/AIRA/issues/560) and [Media Watching](../trd/media-pipelines.md#media-watching).

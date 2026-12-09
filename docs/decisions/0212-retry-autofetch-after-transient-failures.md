# ADR-0212: Retry Autofetch After Transient Failures

- **Date:** 2026-12-10
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)

## Decision

A transient autofetch lookup failure (a timeout, HTTP 429, an HTTP 5xx, the job deadline or a reader that threw)
releases the ten-minute repeat reservation for that chat and target. A permanent failure keeps it. Every unsaved
eligible file records a specific download reason.

## Rationale

Issue [#499](https://github.com/TolongLabs/AIRA/issues/499) found a Bilibili yt-dlp timeout on 22 Nov whose
reservation then blocked the same link twice within ten minutes, and two failed downloads (X and a YouTube Short)
recorded with no reason at all. A transient fault says nothing about the post, so a resend should retry it. A
permanent one (not found, access refused) would fail the same way, so the reservation still protects the readers.
See [Autofetch](../trd/media-pipelines.md#autofetch).

## Source

Issue #499 triage of the main team group's autofetch records, 16 Nov to 9 Dec 2026.

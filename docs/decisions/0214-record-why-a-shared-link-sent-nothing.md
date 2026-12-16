# ADR-0214: Record Why a Shared Link Sent Nothing

- **Date:** 2026-12-17
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)

## Decision

Autofetch keeps sending verified native attachments only. It replaces `no_verified_attachment` with a specific reason, records
`gated` for a post its platform hides, and counts links on supported hosts that name no post.

## Rationale

Issue [#499](https://github.com/TolongLabs/AIRA/issues/499) asked whether to accept preview or canonical-owner media.
[ADR-0108](0108-require-verified-native-attachments-for-group-autofetch.md) stands: a preview can be another post's
picture, an avatar or a cropped cover. All four such cases date from 21 to 23 Nov and none has recurred since the readers
gained native evidence. The gap was the shared reason code, which hid whether a post had no media or lost it. A link that
never became a lookup left no row, so those misses could not be counted.
See [Autofetch Rules](../trd/media-pipelines.md#autofetch-rules).

## Source

Issue #499 triage, 16 Nov to 9 Dec 2026, and lookup records to 16 Dec 2026.

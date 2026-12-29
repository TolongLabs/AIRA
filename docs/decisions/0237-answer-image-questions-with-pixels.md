# ADR-0237: Answer Image Questions With Pixels

- **Date:** 2026-12-30
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)

## Decision

Give a capable reply model the validated images on the current request. Keep them out of persistent messages.
Try a capable fallback before asking Gemini for evidence specific to the question. Use the same tool loop.
Keep the dedicated watcher first for video, audio and documents.

## Rationale

In [issue #579](https://github.com/TolongLabs/AIRA/issues/579), a general description listed cap colors but
omitted the position the member wanted. The same pixels with the question yielded the location. Some compatible
endpoints discard image input, so operators must declare support on those routes.

## Consequences

Native reads use the reply role's token budget. Only a declared capable route receives bytes. Existing media
permissions still apply. Keep the fallback evidence bounded and isolated to the turn.

## Source

[Image Input](../trd/models.md#image-input) and [Media Watching](../trd/media-pipelines.md#media-watching).

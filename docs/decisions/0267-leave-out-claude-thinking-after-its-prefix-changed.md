# ADR-0267: Leave Out Claude Thinking After Its Prefix Changed

- **Date:** 2027-01-01
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)

## Decision

The Anthropic client keeps a hash of the system prompt, tools and messages that came before a step. It sends the step's
thinking back only while that hash still matches. Otherwise it sends the step without its thinking.

## Rationale

Claude refuses thinking whose prefix changed with HTTP 400, and accepts the same step without it. This corrects the
rationale of [ADR-0034](0034-keep-provider-turn-state-for-the-turn-only.md). AIRA changes the prefix on purpose: search
results withdraw tools, and text replaces an image that no model could read.

Rejected:

- **One fixed tool list, with refusals at the call:** the model would still see tools that it must not use.
- **Anthropic's `drop_block` setting:** it needs a beta header, which a compatible gateway may refuse.

## Source

The live checks before 1.9.0 ([#693](https://github.com/TolongLabs/AIRA/issues/693)).

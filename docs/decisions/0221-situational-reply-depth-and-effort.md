# ADR-0221: Situational Reply Depth and Effort

- **Date:** 2026-12-19
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)

## Decision

AIRA decides how deep each reply goes and how hard the model thinks from what the member asked and what happened in
the turn, as two separate decisions:

1. Code parses an explicit format request from the speaker's own words: lists, scores, word and sentence limits,
   depth and care, in English, Malay and Chinese. An explicit request always wins. After the model answers, code
   checks the format, repairs it where it can, and records the outcome.
2. The hosted judge request that already asks for the mood asks two more `choice` questions in the same call:
   coverage (`reaction`, `answer`, `explanation`, `comprehensive`) and reasoning (`routine`, `ordinary`,
   `demanding`). No model call is added.
3. Pure code combines the request, the judge, the situation and the settings into a coverage level, which sets the
   reply ceiling and paragraph count, and an effort route (`light`, `normal`, `deep`), which picks the model client
   per role. In a group, only an explicit request unlocks `comprehensive`. `light` runs only on confident reactions
   with no media.
4. Read, watched and lookup answers get character-neutral guidance on how to tell them. A lookup no longer lifts
   every reply to 1,400 characters once coverage applies; it only raises a reaction ceiling to an answer.
5. It ships behind `judge.situational` (`off`, `shadow`, `on`), the `replyLength: auto` setting and
   `features.autoEffort`, and is applied only after an offline holdout, shadow mode and a scripted acceptance test
   pass. `/research` is not coupled to it. `/think` keeps working until a later contract change removes it.

## Rationale

The fixed short, default and long lengths gave "lol same" the same 600 characters as a real question, and missed
"explain to me comprehensively" and "break down how mortgages work". Every lookup was lifted to 1,400 characters,
even a yes-or-no check. Anthropic's effort guidance says effort barely changes visible length, so length must come
from the prompt and effort from the request. Rokabot's format detection and answer guidance were proven on the same
models. Asking the existing judge keeps latency and cost flat, and recording every decision in shadow mode lets each
gate be measured on real turns before any chat changes. See [Reply Depth](../trd/prompt-engine.md#reply-depth) and
[Effort Routes](../trd/models.md#effort-routes).

## Consequences

The turn record gains twelve columns. The judge request grows by two questions under the same timeout. Effort that
changes per turn may lower the prompt cache share on Claude; the monitored rollout measures it. The dashboard length
selector and `/think` are removed after rollout, in their own contract change.

## Source

Owner request, 19 Dec 2026, issue #551, with an independent advisory review of the design.

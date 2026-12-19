# ADR-0220: Shape Replies Like a Person in the Chat

- **Date:** 2026-12-19
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)

## Decision

Code, not the prompt alone, sets six things that make a reply read like a person in the chat:

1. A mood may set `stickerOdds`, the chance a reply carries a sticker. Packs without it keep a sticker on every reply.
2. The reply shape names a paragraph count drawn from the newest message's length, and lists the italic asides and
   openings of the chat's last three replies as phrases not to reuse.
3. A request to draft or rewrite a message, email or letter lifts the length limit, as a request for a list does.
4. The cleaning chain removes stray markup tags and turns a single line break between two prose paragraphs into a
   blank line.
5. A numbered list that the model splits with explanation lines keeps counting from its first item.
6. A chat setting, `context.since`, leaves messages before a time out of the window, so a changed character does not
   copy its old voice. Nothing is deleted.

## Rationale

On 19 Dec 2026 the owner compared Taiga with Roka, a Discord bot on the same Haiku model, which members find natural. On
Haiku, Taiga attached a sticker to 87% of replies, reused the same props and openings, and sometimes ran two paragraphs
together on WhatsApp. The default 600-character limit cut drafted emails mid-sentence, one reply shipped raw citation
markup, and lessons numbered every item "1.". Rokabot's own tuning found that the model copies patterns from its chat
history, so a character change needs a clean window. Roka's code draws a paragraph count per reply and blocks props it
used in its last three replies. Each fix here is deterministic, so it holds for every model, the fallback included. See
[Reply Shape](../trd/prompt-engine.md#reply-shape), [Cleaning Chain](../trd/prompt-engine.md#cleaning-chain) and
[Stickers](../trd/prompt-engine.md#stickers).

## Consequences

A pack author tunes sticker frequency per mood. Block 6 grows by two short lines. A draft may run past the default
length, up to the bubble cap.

## Source

Owner request, 19 Dec 2026, after the Taiga and Roka log comparison.

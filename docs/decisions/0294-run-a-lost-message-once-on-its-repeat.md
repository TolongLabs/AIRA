# ADR-0294: Run a Lost Message Once on Its Repeat

- **Date:** 2027-01-01
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)

## Decision

A managed chat admits a repeated message id again only while its message is unsettled, and marks nothing twice. For ten
minutes from its arrival, a command-shaped message left open is neither claimed nor read by another turn. On a repeat
whose lost turn had committed a change, a command whose own tool committed is answered by code from the receipts.
Everything else runs, and a model that runs is told what was done.

## Rationale

The admission mark is written before the turn, so a crash left the repeat refused and the message lost. A later turn
could claim a crashed `/help`, never run it and mark it answered
([#732](https://github.com/TolongLabs/AIRA/issues/732)). Once that message could be repeated, a model asked again could
set a second reminder. The receipt is written in the transaction of the change, so it is the proof of what happened.
One message can ask for more than one thing, so a receipt answers only for the command that made it. The rules are in
[Repeat Requests](../trd/reliability.md#repeat-requests).

Rejected:

- **Write the mark in the transaction that opens the turn:** admission must write it before anything else.
- **A new column for the state of a mark, or a link from a receipt to its message:** each needs a migration. The
  inbound row and the turn already say it.
- **Answer the whole repeat from the receipts:** it lost the question or the second command beside the committed one.
- **Withhold the tools that had committed:** it also stopped the same tool for another message of the turn.

## Consequences

- A model that ignores the block can repeat the action.
- A receipt does not name its message. In a merged batch the lost turn acted as its newest sender, so the block can
  name an action of another member of the same chat, and another member's repeat gets no block.
- A newer turn that reads a stored message, plain or older than ten minutes, can act on it again. A repeat of a
  message that only such a later turn had acted on can act again too.
- A tool that writes no receipt, such as an external tool, is not covered.
- A command-shaped message that a crash left is not answered unless it is repeated. After ten minutes a newer turn
  reads it, as any stored message.
- The managed runtime asks for a turn once. A lost managed message is answered only if WhatsApp or the bridge delivers
  it again.

## Source

[#732](https://github.com/TolongLabs/AIRA/issues/732).

# ADR-0302: Remove Private Text Before the Archive

- **Date:** 2027-01-03
- **Status:** Accepted
- **Group:** [Data](README.md#data)

## Decision

The retention job removes text that people wrote first, in its own transaction, and then archives and deletes the other
records. Finished reminders, delivered research jobs and stored tool results follow `records.windowDays`. The stored
result of a forget search does not hold the facts it found, and the facts that older releases stored there are cleared.

## Rationale

[Issue #762](https://github.com/TolongLabs/AIRA/issues/762). Nothing deleted these rows, so a forgotten fact lived on in
the result of the search that found it. A low disk paused the archive, and with it all pruning. This text is never
archived, so it has no reason to wait.

## Consequences

- A tool call that is repeated with the same id after the window is refused. It does not run again.
- A research job that was never delivered is dropped `records.retentionDays` after it ended, or after its last update
  when it has no end time. A delivered one stays while its PDF offer is open.
- A quote is cleared when its message is no longer stored with its text, also when the message is only a day old.
- A turn record stays as long as its text, also when `records.retentionDays` is shorter.
- Older snapshots still hold the text until `backup.keepDays` removes them.
- Report files have no expiry. That stays a separate decision.

## Source

[Retention](../trd/records.md#retention).

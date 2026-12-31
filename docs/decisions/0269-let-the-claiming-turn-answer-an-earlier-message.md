# ADR-0269: Let the Claiming Turn Answer an Earlier Message

- **Date:** 2027-01-01
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)

## Decision

A member's turn that delivers a reply after a successful last model call also answers the earlier unanswered member
messages it claimed. Its close marks them dropped, so their repeats get the empty reply. A turn that ends any other way
releases them. Rows that code stored, such as reminders, research findings and jobs, are neither dropped nor released.

## Rationale

After a crash, a newer turn answered the stored message and the gateway's later repeat of it answered it again
([#636](https://github.com/TolongLabs/AIRA/issues/636)). The merged batch already answers a repeat with the empty
reply. The rules are in [Repeat Requests](../trd/reliability.md#repeat-requests).

Rejected:

- **Bind the message to the claiming turn when it opens:** a turn that then failed would close it unanswered.
- **A new column that names the answering turn:** it needs a migration, and the existing states are enough.

## Source

[#636](https://github.com/TolongLabs/AIRA/issues/636).

# ADR-0301: Stop Reading Lemon8 Posts

- **Date:** 2027-01-03
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)
- **Supersedes:** [ADR-0111](0111-use-the-first-party-lemon8-article-page.md), and the Lemon8 part of
  [ADR-0295](0295-read-named-page-pfbid-links-and-record-a-bot-check.md)

## Decision

Lemon8 is no longer a supported platform. AIRA has no reader, switch or live check for it. A Lemon8 link is an ordinary
web link.

## Rationale

[Issue #777](https://github.com/TolongLabs/AIRA/issues/777). The host answers AIRA's reader with a bot check, from the
production host and from a development computer. AIRA does not solve or evade such a check. A platform that is listed
but never read misleads the owner and the members.

## Consequences

- AIRA does not send the photos or video of a Lemon8 post.
- A per-chat Lemon8 switch that an older release stored stays in the database and has no effect.
- Support can return with a reader that the owner approves.

## Source

The owner's decision of 3 January 2027.

# ADR-0253: Share One Overview and Prove Setup by State

- **Date:** 2026-12-30
- **Status:** Accepted
- **Group:** [Site](README.md#site)

## Decision

A standalone installation shows the same Overview cards and navigation as a host-managed one. One strip above the cards
names the next setup step. The core computes [setup progress](../trd/site.md#setup-progress) from its own records, and
only the owner's confirmation that a WhatsApp reply arrived completes it. Completion is permanent.

## Rationale

The standalone Overview was a separate setup page, so a new owner did not see the product that the documentation shows.
A configured model, a connected route or a sent reply does not prove that a person received an answer. Only the owner
can say that.

## Consequences

- A later outage shows on Service Health and never reopens setup.
- An installation that already worked skips setup. One from before this record kept only the length of a reply, so it
  can skip setup although its only reply was not sent.
- Cards without a source in standalone stay in place and name the reason.

## Source

[Issue 605](https://github.com/TolongLabs/AIRA/issues/605).

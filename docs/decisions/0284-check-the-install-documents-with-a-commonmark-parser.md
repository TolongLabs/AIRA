# ADR-0284: Check the Install Documents With a CommonMark Parser

- **Date:** 2027-01-01
- **Status:** Accepted
- **Group:** [Deployment](README.md#deployment)
- **Amends:** [ADR-0251](0251-install-the-published-tag.md), which left wrong commands to review

## Decision

A test in `check` reads the README and `docs/INSTALL.md` with the `commonmark` package, a pinned development dependency,
and judges every `aira` command with the parser of the release that the quick start names.

## Rationale

ADR-0251 rejected a check of the documents because a hand-written reader missed cases in five reviews. A CommonMark
parser reads those cases as a reader's browser does: an indented block in a list, a wrapped line, a tilde fence and a
comment inside a fence.

## Consequences

- `check` fetches one tag from GitHub, so it fails when GitHub does not answer.
- A change that names a new release fails until its tag exists.
- The test proves that a command exists, not that it does what the text says.

## Source

[Issue 648](https://github.com/TolongLabs/AIRA/issues/648).

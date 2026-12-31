# ADR-0251: Install the Published Tag

- **Date:** 2026-12-30
- **Status:** Accepted. [ADR-0284](0284-check-the-install-documents-with-a-commonmark-parser.md) adds a check of the documents
- **Group:** [Deployment](README.md#deployment)

## Decision

The public quick start clones the tag of the latest published release, never the default branch. Its guide names only
commands that this release has, and lists the others as not in it.

The automatic check of this path runs only on a disposable GitHub-hosted runner, and deletes nothing. It follows the
path with steps of its own and does not read the documents. Only review finds a wrong command in them.

## Rationale

The quick start cloned the default branch and named `aira login`, which release v1.8.0 does not have. A new user got a
launcher and a guide that did not match the published image.

A check that cleans up a shared machine was rejected. Docker cannot say which client created a public image reference,
so the cleanup could remove what another client pulled.

A check that reads the documents was rejected. Markdown has many forms, and review kept finding ones that hid a wrong
command from it.

## Consequences

- Each release needs a change to the version in the quick start and the guide.
- The guide inside an existing tag cannot be corrected.
- The check cannot run on a developer machine. A change to it is proven by unit tests and the hosted run.

## Source

[Issue 597](https://github.com/TolongLabs/AIRA/issues/597).

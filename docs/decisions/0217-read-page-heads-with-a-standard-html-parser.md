# ADR-0217: Read Page Heads With a Standard HTML Parser

- **Date:** 2026-12-17
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)

## Decision

Read a page's head tags (Instagram `og:` metadata and the Facebook canonical link) from the tree that parse5, a
WHATWG HTML parser, builds from the page's first 256 KiB. The hand-written head scanner is removed.

## Rationale

Two independent merge reviews (#510 post-merge, #520) each found new ways page text could pose as a head tag in the
hand-written scanner: a `>` inside a quoted value, `</head>` inside a script or comment, a bare `<` in the title,
bogus comments, `--!>`, end tags with longer names, and a quote after a repeated `=`. Each fix exposed the next case.
A spec-compliant parser builds the same head a browser does, so text in a comment, script, title, quoted value or the
body never becomes a head tag, and character references arrive decoded. parse5 has no runtime dependencies. See
[Reader Chains](../trd/media-pipelines.md).

## Consequences

One new production dependency, `parse5`.

## Source

Post-merge review of #510 and merge review of #520, 17 Dec 2026.

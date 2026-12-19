# Markdown Style Guide

The rules every Markdown document in this repository follows. They condense the
[Google Markdown style guide](https://google.github.io/styleguide/docguide/style.html), which explains the reasons and
gives examples. Where the two differ, [`docs/CONVENTIONS.md`](../CONVENTIONS.md) wins: lines run to 120 columns and
headings use Title Case.

## Content

- Keep documents small, current and accurate. Delete stale text in small batches.
- Keep the original capitalization of products, tools and binaries.

## Layout

- Start with one H1 heading, the same or nearly the same as the file name.
- Follow it with an introduction of 1 to 3 sentences.
- Add a numbered contents list after the introduction when the document runs past one screen.
- Start every other heading at H2.

## Lines

- Wrap prose at the line limit. Links, tables, headings and code blocks may run past it.
- Leave no trailing whitespace. Break a line with a trailing backslash, and only when needed.

## Headings

- Use ATX headings (`#`), with a space after the `#` and a blank line before and after.
- Give every heading a unique, complete name, so its anchor is clear. Write `### Foo Summary`, not `### Summary`.

## Lists

- Use lazy numbering (`1.` on every item) for long lists that may change. Number short, stable lists in full.
- Indent wrapped text and nested lists by 4 spaces.

## Code

- Put code, field names, commands, paths and fake URLs in backticks.
- Use fenced code blocks, never indented ones, and declare the language.
- End each line of a multi-line shell command with a backslash.
- Indent a code block inside a list so that it does not break the list.

## Links

- Link to Markdown files by path, not by full URL. Use a relative path only within the same directory.
- Write the sentence first, then link its most informative phrase. Never link "here", "link" or a bare URL.
- Use reference links for long URLs, in tables, and for a target used many times. Define each one at the end of the
  section that first uses it, or at the end of the document if many sections use it.

## Images And Tables

- Use images sparingly, and give each one alt text that describes it.
- Use a table only for data that is uniform across two dimensions. Otherwise use a list.
- Keep table cells short. Move long links out of cells into reference links.

## HTML

- Prefer standard Markdown to HTML. Use HTML only for a big table that Markdown cannot express.

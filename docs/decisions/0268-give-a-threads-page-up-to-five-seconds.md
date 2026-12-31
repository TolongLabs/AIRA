# ADR-0268: Give a Threads Page up to Five Seconds

- **Date:** 2027-01-01
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)

## Decision

The Threads page reader gets twice the HTTP reader limit, up to 5 seconds. A larger configured limit is kept. A
`/post/<code>` link is read at the `/t/<code>` address of the same post, with no second redirect hop.

## Rationale

Threads has one reader, and normal reads came close to the 2.5-second limit. Eight loads of one public post from one
host took 1.9 to 2.2 seconds, and another lookup of it timed out at 2,503 milliseconds. The whole lookup may take
12 seconds. There is no next reader to keep time for.

`/post/<code>` redirects to `/t/<code>`, which redirects again to the post, and the reader follows one redirect.

## Source

[#700](https://github.com/TolongLabs/AIRA/issues/700). The rule is the one FxTwitter has in
[ADR-0236](0236-bound-social-reads-by-evidence.md).

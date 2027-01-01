# ADR-0272: Tell an Unreadable Post Page From a Missing Post

- **Date:** 2027-01-01
- **Status:** Accepted, partly superseded by [ADR-0297](0297-alert-only-when-an-unreadable-page-costs-the-member.md)
- **Group:** [Architecture](README.md#architecture)

## Decision

A page reader that gets no post from a page holding two or more objects with the post's id records
`unrecognised_layout` and raises an operator alert that names the platform and link type.

## Rationale

A parser bug and a deleted post both recorded `no_post_data`. The page data tells them apart. On 1 Jan 2027, public
posts of an institution gave 14 such objects for a Facebook photo, 22 for a Facebook reel, 4 for an Instagram reel and
2 for a Threads post. Made-up ids gave 0, 1, 0 and 0. One object is therefore not enough.

## Consequences

A link whose id the page data never repeats, such as a `pfbid` Facebook post, still records `no_post_data`.

## Source

[#702](https://github.com/TolongLabs/AIRA/issues/702).

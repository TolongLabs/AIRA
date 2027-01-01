# ADR-0296: Give the Plain Reason a Post Sends Nothing

- **Date:** 2027-01-01
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)

## Decision

A later reader's positive answer that a post is gone or removed replaces an earlier timeout or rate limit. For X that is
an HTTP 404 or 410 from vxTwitter. For Reddit it is the archive marking the post removed, which also stops yt-dlp. A
repost has its own `repost` reason.

## Rationale

[Issue #739](https://github.com/TolongLabs/AIRA/issues/739). A member was asked to share again a post that no longer
exists. vxTwitter answers an unknown post with an HTTP 200 page that names several possible causes, so that page proves
nothing.

## Consequences

vxTwitter was not seen to answer 404 for a post, so a deleted X post can still end as a timeout.

## Source

[Reader Chains](../trd/media-pipelines.md#reader-chains).

# Social Account Access Research

Can a user's own social account, or their own provider key, read shared posts better than the public readers do today?
This page compares the routes for all 13 platforms and recommends what to offer. It is research for
[issue #583](https://github.com/TolongLabs/AIRA/issues/583) and changes no contract.

Contents:

1. [Answer](#answer)
1. [How to Read the Evidence](#how-to-read-the-evidence)
1. [Access Matrix](#access-matrix)
1. [Media Rights](#media-rights)
1. [Measured Baseline](#measured-baseline)
1. [Provider Keys](#provider-keys)
1. [Session Cookies](#session-cookies)
1. [Recommended Choices](#recommended-choices)
1. [Failure Rules](#failure-rules)
1. [Isolation](#isolation)
1. [Follow-Ups](#follow-ups)
1. [What Is Unproven](#what-is-unproven)
1. [Sources](#sources)

## Answer

- **Do not build account login for reading posts now.** On Instagram, TikTok and LinkedIn, a normal connected account
  does not open another person's post from a link. For Facebook and Threads no such route was found.
- **X is the one strong candidate.** Its API reads a post by its id for $0.005, plus $0.005 for each picture or video
  it lists. An API key does this; a user login is not needed.
- **Keep the public readers as the default and the provider key as the optional second route.** This is what AIRA does
  today.
- **The hypothesis is unproven.** No account or key was used, so nothing here measures an authenticated read.

## How to Read the Evidence

All pages were read and all requests were made on 1 Jan 2027, without a login, a key or a paid call. Each result has
one of these marks:

- **Measured:** AIRA's own reader opened real public posts.
- **Documented:** the platform's own page says so. Nobody tried it.
- **Unsupported:** the platform's own page rules it out.
- **Blocked:** the page did not open, or it did not answer the question.

## Access Matrix

"Someone else's post" means an ordinary public post, opened from a pasted link.

| Platform  | Someone Else's Post With an Account                             | Account and Approval                                        | Official Cost and Limit                        | Mark        |
| --------- | --------------------------------------------------------------- | ----------------------------------------------------------- | ---------------------------------------------- | ----------- |
| Instagram | No. Business Discovery finds an account by name, not a link     | A professional account at both ends                         | Not found                                      | Unsupported |
| X         | Yes, by post id                                                 | An API key, or OAuth 2.0; no post ownership rule found      | From $0.005 a post, prepaid; 3 million a month | Documented  |
| Threads   | Not found. Approved apps can search public posts by keyword     | App review for keyword search                               | 2,200 searches in 24 hours                     | Blocked     |
| Facebook  | Not found. A public video needs a page or user token            | Not found                                                   | Not found                                      | Blocked     |
| TikTok    | No. The Display API checks that the video belongs to the user   | The Research API is for approved non-commercial researchers | Not found                                      | Unsupported |
| YouTube   | Yes, details only, no video file                                | An API key is enough                                        | 1 unit a read, 10,000 units a day              | Documented  |
| Reddit    | Likely, with OAuth                                              | OAuth token; commercial use needs written approval          | 60 requests a minute (an archived page)        | Documented  |
| Bluesky   | Yes, and no account is needed                                   | None for public posts                                       | Not found                                      | Measured    |
| LinkedIn  | No. Reading a member's posts is for approved users only         | Otherwise a listed role on the organization's page          | Tokens last 60 days                            | Unsupported |
| Bilibili  | Not found. The developer page shows only a title without script | Not found                                                   | Not found                                      | Blocked     |
| RedNote   | Not found, same reason                                          | Not found                                                   | Not found                                      | Blocked     |
| Douyin    | Not found, same reason                                          | Not found                                                   | Not found                                      | Blocked     |
| Lemon8    | No official developer service found                             | Not found                                                   | Not found                                      | Blocked     |

A post that the connected account owns is easier. Instagram, TikTok and LinkedIn documents all describe that case. It
does not help a chat where people share other people's posts.

**What each route returns:**

| Platform  | Text | Photos            | Video File                                                       | Replies                        |
| --------- | ---- | ----------------- | ---------------------------------------------------------------- | ------------------------------ |
| Instagram | Yes  | Yes, `media_url`  | Sometimes. Left out for licensed audio or when downloads are off | A count; text not found        |
| X         | Yes  | Yes, a direct URL | Yes, `variants`, MP4 in the example                              | Not found on the pages read    |
| Threads   | Yes  | Not found         | Not found                                                        | Not found                      |
| Facebook  | -    | -                 | `source`, a playable file, when the token may read the video     | A `comments` edge              |
| TikTok    | Yes  | Cover image only  | No, an embedded player                                           | A count                        |
| YouTube   | Yes  | Thumbnail only    | No                                                               | Not checked                    |
| Bluesky   | Yes  | Yes               | Yes, a stream playlist                                           | Yes, the thread was read       |
| LinkedIn  | Yes  | Not checked       | `downloadUrl`, for the owner or a page administrator             | With the restricted permission |

An embedded player or a thumbnail is not a video that AIRA can watch or send.

## Media Rights

AIRA does two things with a post: a model reads it, and the bot can send its media into a WhatsApp chat. No platform
page that we read allows both in clear words. This is a reading of the documents, not legal advice.

| Platform              | A Model Reads the Post                                                    | AIRA Sends the Media to WhatsApp                                                                      |
| --------------------- | ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| X                     | Training is prohibited. Reading to answer a question is not named         | Not clear. Rendering a post directly is allowed; it must be removed within 24 hours when X removes it |
| Instagram oEmbed      | Prohibited: the data may only show the post, not be extracted or kept     | Prohibited, same rule                                                                                 |
| Other Meta interfaces | Not named                                                                 | The app needs all rights from the rights holders                                                      |
| YouTube               | New or derived data from API data is prohibited                           | Prohibited without written approval: no download or stored copy                                       |
| Reddit                | Training needs the rights holders' permission. Other use must be approved | Only within the approved use                                                                          |
| TikTok                | Not named                                                                 | Not clear. Data is for the app's own users                                                            |
| LinkedIn              | Not named                                                                 | Prohibited: other people's network content may not be shown to third parties                          |
| Bluesky               | Not named                                                                 | Not named                                                                                             |
| The other four        | Not found                                                                 | Not found                                                                                             |

X, YouTube and LinkedIn also prohibit collection outside their API. AIRA's public readers work that way today. The
owner accepted that use for this deployment ([Platform Mirrors and Readers][mirrors]). Account access would tie a real
person's account to those terms, and X names permanent suspension as the penalty.

## Measured Baseline

Public readers without a login, one read of each link, from a developer's computer. A platform can treat the serving
host differently. The links are public posts of institutions.

Two runs of the same list on 1 Jan 2027, before and after the fixes of issues #696 to #701. Made-up posts are not
counted here. The second run used yt-dlp 2026.08.19, the image's version; the first used 2026.03.17.

| Platform  | Links | Before | After | Slowest After | What Failed After the Fixes                                       |
| --------- | ----- | ------ | ----- | ------------- | ----------------------------------------------------------------- |
| X         | 5     | 5      | 5     | 5.5 s         | None. FxTwitter was too slow for 3 posts; vxTwitter read them     |
| Bluesky   | 6     | 6      | 6     | 1.1 s         | None                                                              |
| YouTube   | 4     | 1      | 4     | 2.4 s         | None                                                              |
| TikTok    | 1     | 1      | 1     | 1.5 s         | None                                                              |
| Bilibili  | 3     | 1      | 3     | 3.4 s         | None, but a `b23.tv` link can fail on a cold connection ([#719])  |
| Threads   | 6     | 5      | 6     | 1.9 s         | None                                                              |
| Instagram | 3     | 3      | 3     | 2.2 s         | None                                                              |
| Facebook  | 5     | 3      | 4     | 6.8 s         | A `pfbid` link of a named page ([#719])                           |
| Lemon8    | 1     | 0      | 0     | 0.1 s         | A bot check answers in place of the post ([#719])                 |
| LinkedIn  | 0     | -      | -     | -             | Paid reader only; not run                                         |
| Reddit    | 0     | -      | -     | -             | The feed answered 404 for a public post, and the archive was down |
| RedNote   | 0     | -      | -     | -             | Paid reader only; not run                                         |
| Douyin    | 0     | -      | -     | -             | Paid reader only; not run                                         |

[#719]: https://github.com/TolongLabs/AIRA/issues/719

Repeat it with:

```bash
bun run live:social
```

The command and its cases are described in [Social Link Check][check]. It prints every case, also when a later reader
rescues an earlier failure. It holds no simulated result.

## Provider Keys

A user can bring a key for a third-party reader (BYOK). AIRA already supports Apify for some platforms. These are
public list prices for 1,000 results; no actor was run.

| Platform  | Example Actor                           | Price          | Price Seen On                |
| --------- | --------------------------------------- | -------------- | ---------------------------- |
| Instagram | `apidojo/instagram-scraper`             | $0.47          | Actor page                   |
| X         | `apidojo/tweet-scraper`                 | $0.40          | Actor page                   |
| Reddit    | `trudax/reddit-scraper`                 | $0.10          | Actor page                   |
| TikTok    | `clockworks/tiktok-scraper`             | $1.70          | Actor page                   |
| YouTube   | `streamers/youtube-scraper`             | $2.40          | Actor page                   |
| Facebook  | `apify/facebook-posts-scraper`          | $2.00 or $5.00 | Actor page, which gives both |
| Lemon8    | `maximedupre/lemon8`                    | $1.25          | Actor page                   |
| Threads   | `getanyapi/threads-posts-scraper`       | $1.90          | Search result                |
| Bluesky   | `chris_elder/bluesky-scraper`           | $0.50          | Search result                |
| Bilibili  | `rt-solutions/bilibili-scraper`         | $1.50          | Search result                |
| Douyin    | `rowfinch/douyin-scraper`               | $1.00          | Search result                |
| RedNote   | `edgy_dock/xiaohongshu-rednote-scraper` | Not found      | -                            |
| LinkedIn  | None found in this search               | Not found      | -                            |

Some actors charge a start fee or a minimum for each run. One shared link can then cost much more than a thousandth of
the list price. Check that before choosing an actor.

A provider key does not give rights to the media. The provider collects the same public pages.

## Session Cookies

A browser cookie is not a delegated API credential. It gives the whole account, has no scope, and the user cannot
limit it.

- X prohibits access without its API and names permanent suspension.
- Meta says an app must not collect a user's login credentials.
- YouTube and LinkedIn prohibit access by other technology than their API.
- No platform page that we read offers a session cookie as a supported way for an app to read posts.

**Do not offer cookies on any platform.**

## Recommended Choices

| Platform                          | Offer                                                     | Why                                                          |
| --------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------ |
| X                                 | Public reader, then the user's own X API key as an option | The only official route that opens a pasted link to any post |
| Reddit                            | Public reader. Ask Reddit for approval before OAuth       | The terms need approval for the use                          |
| YouTube                           | Public reader. An API key is an option for details only   | The key gives a reliable title and length, never the video   |
| Bluesky                           | Public API only                                           | It already reads everything without an account               |
| Instagram, Threads, Facebook      | Public reader, then a provider key                        | No official route was found for a pasted link                |
| TikTok, LinkedIn                  | Public reader or a provider key                           | The official route is limited to the user's own posts        |
| Bilibili, RedNote, Douyin, Lemon8 | Public reader or a provider key                           | No usable official document was found                        |

## Failure Rules

These rules apply to any account or key that a user adds later.

- **Expired access:** refresh once when a refresh token exists. An X access token lasts 2 hours and needs
  `offline.access` for a refresh token. If the refresh fails, mark the connection as expired and tell its owner in
  private.
- **Revoked access:** stop at once, delete the tokens and the cached results read with them, and do not retry.
- **Quota or credit used up:** stop that route until the quota returns. Say so in the reply. Never charge another
  user's key.
- **Fallback:** a failed account read ends there by default. The link may go to a public reader or a provider only
  when the user switched on that named fallback before. The reply says which route failed.
- **Records:** keep the platform, the route, the result and the time. Never keep the token or the link in a log.

## Isolation

One user's access must never serve another user or group by accident.

- **Key by person:** store a connection for one person, resolved by code from the gateway request. A model never picks
  it.
- **Use by the sender only:** a link uses the connection of the person who sent it. In a group, that person must first
  allow use in that group, because everyone there sees the result.
- **Separate cache:** the cache key includes the connection. A result read with an account never enters the shared
  public cache, and it is deleted with the connection.
- **Secrets:** encrypt tokens at rest, keep them out of prompts, tools, logs, snapshots that leave the host in clear,
  and the owner site.
- **Permissions:** request read scopes only. Never request a scope that can post.

## Follow-Ups

None of these is started. Each needs its own issue when the owner wants it.

1. An optional X API key, with a spend limit, as a reader after the public one.
1. An optional YouTube API key for title and length.
1. A request to Reddit for approval of this use.

## What Is Unproven

- **Authenticated reads:** success, speed and real cost. This needs a person with an X developer account and a few
  cents of credit. One run of the X cases in `live/social.yml` would answer it.
- **Meta:** whether an approved app can open a pasted Facebook or Threads link. The Facebook and Threads embed pages
  answered 404 or 500.
- **Chinese platforms:** their developer pages need a browser with script, and some documents may need an account.
- **Region limits and app review time:** not found on the pages read, except for TikTok's Research API.
- **Reliability over time:** each link was read once or twice, on one day, from one address.

## Sources

All read on 1 Jan 2027.

- **X:** [get a post by id][x1], [prices][x2], [developer guidelines][x3], [agreement][x4], [OAuth 2.0][x5]
- **Meta:** [platform terms][m1], [Business Discovery][m2], [Instagram oEmbed][m3], [Threads keyword search][m4],
  [video object][m5]
- **TikTok:** [video query][t1], [Research API][t2], [developer terms][t3]
- **YouTube:** [`videos.list`][y1], [quota][y2], [developer policies][y3]
- **Reddit:** [Data API terms][r1], [archived API rules][r2]
- **LinkedIn:** [Posts API][l1], [Videos API][l2], [API terms][l3], [token lifetime][l4]
- **Bluesky:** [terms][b1], and direct requests to `public.api.bsky.app`
- **Prices:** the [Apify Store](https://apify.com/store) page of each actor

[mirrors]: ../trd/media-pipelines.md#platform-mirrors-and-readers
[check]: ../trd/harness.md#social-link-check
[x1]: https://docs.x.com/x-api/posts/get-post-by-id
[x2]: https://docs.x.com/x-api/getting-started/pricing
[x3]: https://docs.x.com/developer-guidelines
[x4]: https://docs.x.com/developer-terms/agreement
[x5]: https://docs.x.com/fundamentals/authentication/oauth-2-0/authorization-code
[m1]: https://developers.facebook.com/terms/
[m2]: https://developers.facebook.com/docs/instagram-platform/instagram-api-with-facebook-login/business-discovery
[m3]: https://developers.facebook.com/docs/instagram-platform/oembed
[m4]: https://developers.facebook.com/docs/threads/keyword-search/
[m5]: https://developers.facebook.com/docs/graph-api/reference/video
[t1]: https://developers.tiktok.com/doc/tiktok-api-v2-video-query
[t2]: https://developers.tiktok.com/products/research-api/
[t3]: https://www.tiktok.com/legal/page/global/tik-tok-developer-terms-of-service/en
[y1]: https://developers.google.com/youtube/v3/docs/videos/list
[y2]: https://developers.google.com/youtube/v3/determine_quota_cost
[y3]: https://developers.google.com/youtube/terms/developer-policies
[r1]: https://redditinc.com/policies/data-api-terms
[r2]: https://github.com/reddit-archive/reddit/wiki/API
[l1]: https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/posts-api
[l2]: https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/videos-api
[l3]: https://www.linkedin.com/legal/l/api-terms-of-use
[l4]: https://learn.microsoft.com/en-us/linkedin/shared/authentication/authorization-code-flow
[b1]: https://bsky.social/about/support/tos

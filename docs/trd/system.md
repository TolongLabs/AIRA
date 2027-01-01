# System Architecture

How the processes fit together, what the gateway and the core promise each other, and one turn from message to reply.

The separate listener, gateway key and six adapter routes are defined in [Agents MCP](agents.md#gateway).

## At a Glance

| Item         | Value                                                                                   |
| ------------ | --------------------------------------------------------------------------------------- |
| Core         | One TypeScript service on Node 24, in one container                                     |
| Transport    | Hermes Agent gateway and its WhatsApp bridge, on the host, unchanged                    |
| Attach Point | OpenAI-compatible HTTP endpoint on `127.0.0.1:9881`                                     |
| Store        | One SQLite file on a mounted data volume                                                |
| Model Loop   | Google Agent Development Kit (API runner) or the `claude` program (subscription runner) |
| Judge Model  | A hosted small model for mood, memory admission and memory verification                 |

## Processes

![System overview: WhatsApp reaches the Hermes gateway, which calls the AIRA core; the core uses one SQLite file and the model services; the owner site calls the core's API](../diagrams/system-overview.svg)

- **Gateway:** receives and sends WhatsApp messages, keeps its sessions, and runs its cron. It calls the core as its
  model. Its fallback provider list is empty.
- **Core:** owns the turn. It resolves the chat, builds the prompt, runs the loop, cleans the reply and returns it.
- **Feedback Apps Script:** the core's only feedback integration is an outbound TLS POST while an open report exists.
  The Apps Script cannot call the host. It receives only the shared secret, cursor and limit, and returns form rows;
  the member's WhatsApp identity and conversation never leave AIRA.
- **Host Runner Service:** exists only when the subscription transport is selected. It runs the `claude` program on
  the host with the owner's login and exposes it to the core on a loopback port. See [Models](models.md).
- **Owner Tools:** market alerts, news digest and file sending keep running as they do today.

## Standalone Service Readiness

The legacy gateway contract below is unchanged. A standalone install separates the service being available
from the chatbot accepting model work. Once storage, recovery, packs and service construction pass, the
gateway health endpoint returns HTTP 200 with the existing `status: ready`, `activeTurns` and snapshot fields,
plus `schemaVersion: 1`, `installationMode: standalone`, `configuration`, `chatbot` and `chatbotReason`
(null when ready). Initial values are `setup_required`, `inactive`, `model_setup_required`, respectively.
If the server is draining or not initialized, health retains HTTP 503. While the core shuts down, `chatbotReason` is
`service_unavailable`, not a Hermes disconnection.

While the standalone chatbot is inactive, gateway POST entry points return HTTP 503, with
`error.code: model_setup_required` for the chat-completions endpoint, before parsing, admission, or model calls.
No auxiliary, scheduled, or autofetch request bypasses this gate.

An installation with the [managed WhatsApp runtime](whatsapp-runtime.md) is `ready` when a model is applied and runs,
the [access state](access-requests.md#request-record) can be read, and the link's binding is `ready`. That readiness
is reported only. The gateway turn, media, claim, reminder and photo routes still open for a connected Hermes route
alone, and refuse as before with `hermes_disconnected` while there is none. `hermes_disconnected` stays the reason
when neither way to WhatsApp is there.

An authenticated standalone adapter contract
must be proven before enabling any standalone transport; the legacy scope-marker contract is not relaxed.

## Standalone Hermes Transport

The legacy pinned patched gateway and OpenAI-compatible scope-marker path remain unchanged. The portable text
contract admits only the following exact public Hermes Agent source revisions in a local independent profile.
These are testable candidate compatibility targets; neither synthetic tests nor this contract alone extend
the published compatibility or live account claim.

| Adapter Version  | Exact Public Source Revision                                                                                                             |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `hermes-v0.23.2` | [`ae2a81ccc00e9b7c06301523e5bb09608397149c`](https://github.com/NousResearch/hermes-agent/tree/ae2a81ccc00e9b7c06301523e5bb09608397149c) |
| `hermes-v0.23.3` | [`caafe5389ae585ef77387a962aee05b1bcf17029`](https://github.com/NousResearch/hermes-agent/tree/caafe5389ae585ef77387a962aee05b1bcf17029) |
| `hermes-v0.23.4` | [`8fc0374447313e276f6b9a2764bfc750190c966a`](https://github.com/NousResearch/hermes-agent/tree/8fc0374447313e276f6b9a2764bfc750190c966a) |

The host and core validate the same finite adapter-version registry; a structural version range, unknown
commit or modified source never grants compatibility. The original consumer digest below is identical at the
three revisions. Render the reviewed helper with only its adapter-version constant selected for the exact
source; preserve the existing v0.23.4 helper bytes and v1 marker format. Test each exact source, profile
probe, attach transaction and synthetic stock delivery independently.

The public `post_gateway_admission` hook runs after identity and sender admission and supplies a routed
profile snapshot, but intentionally fails open if a plugin raises or is unhandled. A plain custom provider
also loses trusted event identity. The minimal pinned adapter under `deploy/gateway/` therefore inserts a
small selective branch in `gateway/run_inbound_consumer.py` inside its routed profile scope. The base
file SHA-256 is `792de0590d946b1dc1b3232af0e00c53988ba5cd1bee44b28195326e71a58489`.
An absent AIRA profile marker leaves the original hook unchanged; an attached WhatsApp profile consumes
an ordinary admitted event even if the adapter, marker, request or response fails. It never falls through
to the ordinary Hermes model. The pinned source and synthetic tests verify this before attachment.
Unrelated, internal and explicit Hermes command paths are not AIRA model turns.

The selected profile stores `aira-transport.json` (0600) with schema version 1, profile ID, canonical
profile home, mapped loopback core port and a separate random 256-bit gateway credential. The marker
is valid only in its recorded profile home (a named profile must match `profiles/<profile>`).
The core generates
`<data>/standalone/gateway.token` once with the same private-file rules as its owner credential; neither
credential can stand in for the other. The adapter uses direct loopback HTTP with no redirect or proxy.
It takes chat kind, chat ID, sender ID and message ID from the trusted normalized event/source
(`event.sender_id()`, not text or a guessed sender); a conflicting non-empty source sender is refused.
Missing or merged ambiguous identity, media metadata, broadcasts, explicitly unaddressed or unsupported
events yield no reply. Stock Hermes's WhatsApp `_build_message_event` calls `_should_process_message`
before constructing the admitted group event, so the configured mention and group policy remains Hermes's
authority. Text is untrusted payload, never parsed as a scope marker. Limit structured input and output
to 32,768 text characters and 256 KiB JSON. The adapter uses a bounded 120-second local request and never
retries a turn after an ambiguous failure. A core-produced reply is not a confirmed WhatsApp delivery receipt.

| Endpoint                     | Contract                                                                                                                                                                                                                                              |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| POST `/v1/aira/attach-check` | Bearer gateway credential; strict `{schemaVersion:1, adapterVersion, profile, action:'connect'\|'disconnect'}` with one of the three exact version IDs above; records or clears the verified route and returns safe status. No turn or model request. |
| POST `/v1/aira/turn`         | Same credential, exact attached profile; strict `{schemaVersion:1, profile, platform:'whatsapp', kind:'dm'\|'group', chat, sender, mid, text}`; one normal core turn on trusted structured metadata.                                                  |
| Turn result                  | HTTP 200 `{schemaVersion:1, disposition:'reply'\|'no_reply', reply:string\|null}`; null means nothing delivered. Refused, unknown or failed response never invites a second Hermes model.                                                             |

Reject missing/wrong gateway credential with 401, unsupported version/profile with 400 or 403, malformed
typed input with 400, inactive chatbot with 503 and a safe reason. No standalone legacy-marker path can
admit turns even when models are configured; standalone attachment does not enable legacy autofetch,
jobs, file/sticker delivery, voice or media hooks. Text-only output is the initial supported capability.
The core retains its usual per-chat isolation, message deduplication, pending-chat admission and explicit
character binding. Route verification is not account pairing or real delivery.

The private route receipt `<data>/standalone/hermes.json` contains version 1 and explicit `connected` or
`disconnected` state; a connected receipt includes adapter version, selected profile ID and verification
timestamp. Authenticated owner health reports `hermes: {state, adapterVersion, profile, verifiedAt}`;
an invalid or unsupported receipt is separately reported as `invalid` or `unsupported` and never enables turns.
A connect for the same selected profile may replace its version during an explicit host reattach; a different
profile, or a disconnect using a different version from the connected receipt, is a conflict and leaves that
receipt unchanged. Invalid, unsupported or disconnected receipts can still be cleared with an accepted version.
The readback reports the exact connected version, never a default version substituted for a supported receipt.
A verified receipt reports connected (authenticated stateless route, not a persistent socket or proof of a
running upstream process). Without that receipt it is disconnected, also when an earlier receipt was lost: the core
keeps no other record of an attachment, so it cannot tell that from a first setup. CLI doctor independently checks the
installed source, helper, marker and selected profile's service liveness using a private host attachment record.
Hermes upgrades outside AIRA may remove the pinned insertion; the operator must verify the supported version
and rerun dry-run before using an upgraded gateway. The effective chatbot is ready only when
an applied model revision and the verified route exist; the actual model provider call is proven by
a deterministic or explicitly configured test turn, not a health probe.

### Standalone Typed Delivery

Protocol version 2 is a separate, explicitly selected candidate transport. Version 1 retains its exact marker,
receipt, text endpoints and default attach. The version 2 route negotiates exactly `['text']`,
`['text', 'document']`, or the ordered direct-media candidate
`['text','document','receive-image','receive-audio','receive-video','receive-pdf']`.
An independently selected scheduler generation appends `'scheduler'` to that exact ordered list.
Document delivery enables only core-owned report documents, not arbitrary file sends. The direct-media
candidate is defined in [Standalone Direct Media](media-pipelines.md#standalone-direct-media).
Stickers, reactions, location and polls are not inferred from any list. The scheduler capability is
limited to [standalone reminders](#standalone-reminders).
Each requires its own reviewed adapter operation, core capability and acceptance evidence. This contract does
not expand the published support matrix before the installed adapter and separately approved live gate pass.

Use the same gateway credential and exact reviewed adapter-version IDs. A version 2 connected receipt includes
the selected profile, adapter version, negotiated capabilities, verification time and core-generated random route
ID. An identical reattach keeps the route ID. Detach or changing version/protocol/capabilities invalidates it.
A different profile conflicts. A version 2 route admits only version 2 turns; version 1 has no silent fallback.
Downgrade explicitly names the current typed route ID; a version 1 attachment request cannot overwrite it.
Typed attachment requests carry an absolute millisecond deadline at most ten seconds ahead of the core clock,
shorter than the adapter's HTTP timeout. Expired requests refuse before route persistence begins.
Unknown protocol, stale route, unsupported capabilities or malformed data refuse without an ordinary Hermes turn.

| Endpoint                       | Contract                                                                                                                                                                                                 |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| POST `/v2/aira/attach-check`   | Strict gateway-authenticated connect with adapter version, profile, deadline and exact capability list. Disconnect and explicit downgrade name the current route ID. Returns the verified route.         |
| POST `/v2/aira/turn`           | Version 1 structured identity/text fields with `schemaVersion:2` and the current `routeId`. Returns `schemaVersion:2`, disposition and typed delivery IDs, not file paths or send directives in text.    |
| POST `/v2/aira/media-turn`     | Same typed turn and result with one bounded direct-media payload; requires the explicit inbound capability and applied media role. See [direct media](media-pipelines.md#standalone-direct-media).       |
| POST `/v2/aira/delivery/claim` | `schemaVersion:2`, route/profile, chat, inbound message ID and delivery ID. Atomically claim one unexpired pending item. Return bounded text or a document payload. Duplicate, stale or foreign refuses. |
| POST `/v2/aira/delivery/ack`   | Same binding and ID plus `outcome:confirmed\|failed\|unknown`. Only an existing claimed item may finish; repeating the identical outcome is idempotent.                                                  |

The core rechecks the captured ingress route after the awaited turn for both protocols. Any v1 return of a
v2-issued turn returns no reply, including concurrent fresh returns; unchanged v1 replay behavior is retained.
The [private ledger](storage.md#standalone-delivery-ledger) owns durable issuance and one-time claims. Claims
recheck the current route and active chat; the existing reply
mute/quiet rule is unchanged. A disabled or pending chat has no claim. Delivery text is the bounded clean reply,
not `MEDIA:` directives or an arbitrary path. The adapter calls only the selected runner's delivery adapter for
the originating message's chat, then consumes the event with no default reply. Successful `SendResult` with a
nonempty message ID confirms the send; raw provider IDs and errors are not forwarded as receipt content.
A lost claim or ambiguous send may omit delivery, but cannot retry or resend it. A new route or detach prevents
new claims, not a send already in flight under a previously valid claim. A stored core reply is never
proof of a WhatsApp delivery. See [the private ledger](storage.md#standalone-delivery-ledger).

The optional `document` descriptor has only `id` and `kind:document`. A claim returns exactly `id`, `kind`,
`mime`, `filename`, `sha256` and `base64`. The fixed MIME/name pairs are `application/pdf`/`report.pdf` and
`text/markdown`/`report.md`; the core supplies at most 5 MiB of verified bytes, not a host path, URL or
destination. The host independently checks size, canonical base64, fixed type/name and content hash, writes a
private temporary file and calls the selected stock `send_document` for the originating chat. Remove its
temporary file/directory after the attempt, including failure or cancellation. At most one text and one
document descriptor, ordered by item position. Neither a missing reply nor ambiguous send triggers a fallback.
Direct inbound
attachments must be selected-profile owned cache files with a reviewed normalized event type, size, content
and lifetime. A retained remote URL, quoted workspace file, other profile or special file is not direct media.

### Native web photo delivery

A separately negotiated native photo revision supports an authenticated structured post-admission
inbound event, resume, claim and acknowledgement, with its own route generation and outbound
image capability. The legacy owner hook and standalone revision use separate route authority and
the same [private ledger](storage.md#requested-photo-delivery). Existing completion/SSE and earlier
standalone schemas do not acquire photo authority.

Bind event provenance, admitted sender, internal chat, native MID and active route at first receipt.
A gateway can continue its prior conversation path only on an explicit pass. Owned events,
ambiguous response loss and malformed/time-out replies never fall through. Resume the same bound
event. Completion ingress for an already owned event returns no reply. Check route, chat, sender
and readiness on every operation. Historical untyped media must not replay on uncertain evidence.
The owner legacy adapter executes the pinned runner's existing pre-dispatch hook body on the
individual admitted event before batching, with the same skip/rewrite/allow outcomes and exact
sender authorization. An ordinary pass records that the hook already ran; mixed preflight and
non-preflight batches retain the ordinary hook path. Operational prompts and unfamiliar rewrites
defer to the old gateway without granting a photo.
Accept a native mention when the bridge-owned and native mentioned JIDs differ only by a numeric
linked-device suffix (including the bridge’s `user@device@domain` encoding). Compare the canonical
user and domain, never the bare user across domains; malformed and unverified mentions still cannot
grant authorship.

An owned result returns either prepared image IDs or final text/report IDs, never arbitrary
paths or media directives. Claim releases bounded canonical bytes only once and only for the
original event. The adapter verifies bytes, size, MIME, signature and digest, uses the original
chat's native image method, and confirms only with a returned native message ID. Definite
pre-native refusal is failed; ambiguous invocation or lost evidence is unknown. Acknowledgement
retries never repeat the native call. Final text is sent as trusted ordered bubbles once, with
an independently recorded outcome. A partial native bubble send is unknown, not retried.
The v3 `ack` accepts the existing binding, item `id`, `outcome`, and optional image `nativeId`.
`nativeId` is valid only for a confirmed image item, including on repeated acknowledgements.
For a confirmed final text item it also accepts optional `textReceipts`: one to 32 ordered
objects with `nativeMid`, zero-based `bubbleIndex` and lowercase SHA-256 `textSha256` of the
exact UTF-8 bubble sent. IDs are distinct and use the bounded native identifier format.
The array must cover the complete claimed text in order; no receipt identifies an image,
document or sticker. A failed or unknown send supplies no text receipts. Older helpers may
confirm without receipts: delivery settles but no assistant quote identity is established.
The reviewed WhatsApp bridge adds a prefix in self-chat mode and may split at its configured
message limit. Only emit receipts for the selected bot-mode profile with a known unchanged
text projection and one native message per claimed bubble. Otherwise confirm without identity.
The core binds the evidence to the claimed text and same-chat assistant window row atomically
with acknowledgement, refuses conflicting repeats, and never restores identity after forget
or window expiry. A native text receipt is not a new send or claim authority.

Ordinary owner-legacy pass-through replies retain their existing delivery path. A separate
authenticated `POST /v3/aira/photo/ordinary-text-receipt` records a successful single-bubble
native text send for an explicitly passed, unmodified, unmerged inbound. It carries the v3 event
binding, `bubbleIndex`, `nativeMid`, `sourceSha256` (the pre-transport-format source bubble),
`textSha256` (the exact native text), and `previewSha256` (the trimmed first 500 Unicode code
points of that native text). The helper emits receipts only for a proven native single-message
success in the selected bot-mode profile. Receipt processing is independent of ordinary send
success and never retries the send. The core verifies the single answered inbound, its delivered
assistant row, unchanged source hash, route and forget epoch; it stores the native identity and
digests in a separate receipt table, rejects collisions and conflicting repeats, and prunes it
with the same history barriers as owned quotes. No historical messages are mapped by text guess.
The ingress evidence binds an assistant quote's native MID and bot authorship independently of
the displayed body, because the ordinary marker carries at most 500 characters. A receipt-linked
quote must match its full native body or supported preview digest. Subject evidence is recovered
from the retained source, never from the untrusted quoted body. Ordinary pass receipt identity
has no photo, claim, or dispatch authority. Older helpers may pass and send unchanged without it.
An owner-legacy route may explicitly negotiate `stickerReplies: true` after the compatible helper
is installed. Its final text claim may carry one separate, validated persona WebP sticker (digest
and bounded bytes), selected once by the core, sent after the text and before any report. It is
not a web photo, does not authorize another photo claim, and never changes the photo outcome.
The adapter attempts the sticker once within the existing text claim; failure cannot resend text.
An older marker or standalone route has the original text-claim shape with no sticker.
Use only fixture-proven adapter revisions and outbound MIME types. Activation follows paired
installation, pinned source verification and the [route checks](harness.md#web-photo-route-and-model-checks).

Only a bridge-proven native event timestamp at or after the selected generation's activation cutoff
can authorize an image. Missing, old or implausibly future timestamps can never grant image authority.
The public route's separate activation marker is local to the live data lineage and is not included
in the portable backup. Restoring a backup requires explicitly connecting a new photo generation.
An authenticated stale generation with the same verified typed parent may receive a durably recorded
explicit pass for a new ordinary event. A previously owned or conflicting MID still cannot fall through.

## Gateway Contract

The gateway calls `POST /v1/chat/completions` on the core. The shapes below were measured on the pinned, patched
gateway with a fake bridge and a fake core (spikes S-1 to S-3, 16 Nov 2026).

| Direction | Field                        | Meaning                                                                                                                                                                                                       |
| --------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Request   | Headers                      | OpenAI client headers only. No chat, sender or message id travels in a header.                                                                                                                                |
| Request   | Scope marker                 | `[HERMES-SCOPE v1 platform= kind= chat= sender= mid=]` before each user message's text, with `qid=` added when the message quotes another                                                                     |
| Request   | `messages`                   | The gateway's transcript. The core reads only the newest user content from it.                                                                                                                                |
| Request   | `stream`                     | `true` for a chat turn, with `stream_options.include_usage`. The core answers in the shape asked for                                                                                                          |
| Request   | `tools`, system message      | The gateway's own prompt and tool schemas. The core ignores both, except that `tools` tells a turn from a chore                                                                                               |
| Response  | `choices[0].message.content` | The cleaned reply text, with bubble breaks and attachment lines, or `NO_REPLY`. See below                                                                                                                     |
| Response  | HTTP status                  | 200 with a deliverable reply or `NO_REPLY`. A request the core cannot parse gets 400. A turn that throws before headers go out gets 500, and after headers go out the connection drops so the gateway retries |     |

Each request is one of four kinds, decided in this order (measured on the staging gateway, 16 Nov 2026):

| Kind      | Recognised By                                                | The Core Does                                                                |
| --------- | ------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| Auxiliary | No `tools`, whatever the text holds                          | Fixed short text. No model call, no turn record                              |
| Chat turn | `tools` and a scope marker in the newest user content        | Runs a turn                                                                  |
| Scheduled | `tools`, no marker, and the core's scheduled tag in the text | Runs a scheduled turn. See [Scheduled Turns](#scheduled-turns)               |
| Unmarked  | `tools`, no marker and no tag                                | `NO_REPLY`, no model call, a `gateway_unmarked` record and an operator alert |

![One gateway request and its reply: parse the scope marker, route the four request kinds, and return JSON or SSE](../diagrams/gateway-request.svg)

- **Code lives in `src/gateway/`.** `server.ts` serves the endpoint, `request.ts` parses the request, and
  `response.ts` writes the reply.
- **Body limit.** The core reads at most 20 MiB per request, 1 MiB for autofetch, and destroys the connection past
  that limit. An autofetch body over 64 KiB within that limit gets a 400. The limit
  is an injectable server option.
- **Health.** `GET /health` reports readiness and the active turn count. It returns 503 while the core is not ready.
  `POST /v1/aira/autofetch` (with `/claim` and `/complete`) serves [Autofetch](#autofetch), and
  `POST /v1/aira/context` serves [Group Context](#group-context). Standalone adds its own typed, photo and agent
  routes. Any other route returns 404.
- **`stream` is literal.** Only `stream: true` with `stream_options.include_usage: true` enables streaming and the
  usage event. Any other value gets plain JSON or no usage event.
- **Reply shape.** The model name is `aira`. A stream sends an assistant chunk, a stop chunk, an optional usage
  chunk, then `DONE`. Missing token counts are sent as zero. Blank content is sent as `NO_REPLY`.
- **Auxiliary default.** A chore with no configured answer text gets the fixed text `Chat`.

- **Identity comes from the scope marker.** The gateway's scope stamp patch writes it when `WHATSAPP_SCOPE_STAMP=1`.
  Cutover switched it on. The marker's `mid` is the gateway message id
  that keys `inbound_message` in [Persistence](storage.md).
- **Earlier unanswered messages ride along.** After a failed turn the gateway keeps the user's message, with its own
  marker, and puts it before the next one, separated by a blank line. The text after each earlier marker is an
  earlier message from the same sender that got no reply.
- **Gateway notes are removed.** On a chat's first message the gateway appends a `[System note: ...]` block to the
  user text. The core strips every such block before the text enters a turn.
- **A group message names its sender before the marker.** Measured on the live gateway, 17 Nov 2026: a group
  message reads `[<display name>] [HERMES-SCOPE ...]` and then its text. The bracket right before a marker is the
  sender's display name, not text. The core stores it on the sender's identity, so the model can call members by
  name. Identity still comes from the marker alone. In DMs and groups, a bridge placeholder such as
  `[document received]` immediately before the marker supplies no name. It must never set a DM label or
  overwrite a sender's stored name. Keep the same words in the message body.
- **Mentions are WhatsApp ids.** WhatsApp writes `@<number>` in the text for a mention. Before the text enters a
  turn, the core writes `@<display name>` for a known member, the bound character's name for an id listed in
  `gateway.selfIds`, and `@member` for any other number, so no WhatsApp id reaches the model or a reply.
- **Name call.** The gateway decides which group messages reach the core: a mention of the bot, a reply to it, a
  message that starts with `/`, a chat with free response on, or one of the chat's names while its `nameCall` setting
  is on. The core answers every group message it receives. The gateway removes the bot's own mention from the text, so
  the core cannot tell a mention from a name and does not try. The names are the chat's `nameCall.names` when set,
  else the bound card's display name and its `aliases` (`AIRA` for the default pack). A name matches as a whole word in
  any case, so `aira`, `Aira` and `AIRA` all match and `airasia` does not. Typo matches are not used: they would wake
  on ordinary words and other people's names.
- **The gateway wakes on the chat's names.** The core writes each name-call chat's names into `chats.json` (see Chat
  Flags File). The patch `name-call-from-core` makes the gateway's group check also wake on those names for that
  chat. It also wakes on every message in a chat whose entry has `free: true`. The patch `name-call-only-from-core` stops
  the global `mention_patterns` from waking a WhatsApp chat, so a chat with name call off never shows typing for a name.
- **A leading timestamp is removed.** With `message_timestamps` on, the gateway starts each message with
  `[Tue 2026-11-17 05:45:50 -05] `, on the same line as the first note. Measured on the live gateway, 17 Nov 2026:
  the core then missed that note, a quote or a file, and stored the timestamp as an earlier message. The core
  removes a bracketed timestamp of that form at the start of any line before a marker, before it reads the notes.
- **Quotes and media are notes before the marker.** The gateway writes what it knows about a message as bracketed
  notes just before that message's marker. The core takes them out of the message text and keeps what they carry:

  | Note Starts With                                                           | Carries                                                                   |
  | -------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
  | `[Replying to: "`                                                          | The quoted text, at most 500 characters. `qid` is its id                  |
  | `[Replying to your previous message: "`                                    | The same, for a message AIRA sent                                         |
  | `[The user sent an image~`, `[The user sent an image but`                  | The picture's path on the host, after `image_url:`                        |
  | `[The user sent a voice message`                                           | The voice note's path on the host, when the gateway did not transcribe it |
  | `[The user sent an audio file`, `a video`, `a document`, `a text document` | The file's path on the host, after `saved at:`                            |

  An image can also arrive inline. When the gateway judges the model able to see, it sends the newest message as
  content parts: one text part, then one `image_url` part per picture. The text part ends with one line per picture,
  `[Image attached at: <host path>]`, after the message text. The core reads those lines as image attachments and
  removes them from the text. It takes them only from the end of the text, and at most one for each `image_url` part
  in the request: those lines stand where a member's own text stands, and a member cannot add a content part. The
  `image_url` parts themselves are not read; the file is read from its path like any other.

  The quote is stored with its message in `session_message` (`quote`, `quote_mid`, `quote_of_aira`), never in the
  message text: memory and mood read the text only, so a quoted member's words never count as the sender's. The
  model sees it as a labelled block before that message, `<quoted from="aira|member" untrusted="true">...</quoted>`.
  Social link intake may follow up to three stored user-message quote ids in the same chat.
  A voice note the gateway transcribed arrives as one quoted line, `"<transcript>"`, before a marker followed by no
  text. That line is the message text. The image description the gateway writes is the core's own auxiliary answer,
  so the core ignores it. Media is read by the core at intake, and only from a path under the gateway's media cache
  folders: a note is text, and an earlier message's text could imitate one. See [Models](models.md#media-watching).

- **Auxiliary requests.** The gateway also calls the same endpoint for its own chores: a session title, a context
  summary, a picture description. Such a request has no `tools`. Its text can hold markers, because a title or a
  summary request quotes the transcript. The core answers it with a short fixed text, makes no model call and writes
  no turn record.
- **Unmarked requests.** A request with `tools` and no marker comes from the gateway's own background work, such as
  its skill review, or from a gateway with the scope stamp off. The core sends nothing to the chat and records it, so
  a stamp that is off shows in the records and alerts on the first turn. At cutover the gateway's skill review is
  switched off (`skills.creation_nudge_interval: 0`).
- **Attachments are lines in the content.** Each attachment is one `MEDIA:<path>` line at the end of the content. The
  path is the file's path on the host, under `gateway.hostDataDir`, because the gateway reads it there. The gateway
  sends attachments after every text bubble. Stickers are in [Prompt Engine](prompt-engine.md#stickers).
- The core keeps its own conversation window in SQLite. It does not trust the gateway's transcript for history,
  because the gateway compresses and rewrites it. A user message is stored in the window, with its message id, in
  the transaction that records its arrival. A turn claims the messages it answers when it opens, and its reply is
  ordered after them. So a message that arrives while a turn runs is answered by the next turn, and a turn that was
  interrupted leaves its messages for the turn that runs again. A turn claims only unanswered rows up to its newest
  message id. Rows of an interrupted turn can be claimed again, but a member's command-shaped message only by its
  own repeat. Later rows stay for a later turn. A repeat of a
  message that another turn claimed follows [Repeat Requests](reliability.md#repeat-requests).
- **A marker in message text changes nothing.** Message text is the user's, so it can hold a forged marker. When
  the newest user content holds more than one marker, all of them must name the same platform, kind, chat and
  sender, or the request is refused. A forged marker can then change only the forger's own message id.
- **No reply is `NO_REPLY`.** When a turn ends with nothing to send (a sender who is not allowed, a muted scheduled
  turn, a chat that is not switched on, a merged request whose reply went with the newest one), the content is
  exactly `NO_REPLY`. The gateway sends nothing for it. Empty content is never returned: the gateway reads it as a
  failed model, asks 3 more times, then sends its own "No reply" notice to the chat. Measured.
- **Group addressing is the gateway's.** The request does not say whether a group message mentions AIRA or replies
  to it. The gateway forwards a group message only when it mentions AIRA, replies to AIRA, or the chat is set to free
  response, and only from an allowed group. So the core treats every group message it receives as addressed.
  Measured with all five cases.
- The core returns an error status only as a deployment signal: 400 for a request it cannot parse, 500 for a turn
  that throws, and 503 while it is not ready. It also returns 401 when `gateway.requireToken` is `on` and the bearer
  is missing or wrong. Model and tool failures inside a turn become an in-character line.

### Scheduled Turns

In legacy, reminders are jobs the gateway's schedule fires. The core never calls the gateway to make one: it writes the jobs
it wants to a file, and a host reconciler makes the gateway's schedule match.

- **The core writes the wanted jobs.** At start-up and after every reminder change, the core writes its active
  reminders to `gateway/schedule.json` on the data volume, atomically: per reminder its id, the chat's WhatsApp id and
  its next due time. The file also carries completed or failed research jobs with no delivery time, tagged as research
  rather than as reminders. Code lives in `src/gateway/schedule.ts`. The reminder's text is never in the file or in a
  gateway job.
- **The reconciler makes them so.** `deploy/gateway/schedule.py` runs every minute on the host, in the gateway's own
  environment, and changes jobs only through the gateway's `cron.jobs` functions and their lock. Each wanted reminder
  is one one-time job named `aira:<reminder>:<due>`, whose text is the tag
  `[AIRA-SCHEDULED v1 kind=reminder id=<reminder> due=<due>]`, with the due time in UTC as `YYYYMMDDTHHMMSSZ`. A wanted
  research row becomes one one-time job with the text `[AIRA-SCHEDULED v1 kind=research id=<job>]`. It creates the
  missing ones and removes `aira:` jobs no longer
  wanted. A missing, unreadable or invalid file changes nothing: the whole file is rejected and no job changes. A job
  due now or within one minute is scheduled one minute after the reconciler's current time.
- **A set or cancel takes effect within a minute.** A job that still fires after a cancel finds its reminder
  cancelled and sends nothing.

When a job is due, the gateway calls the same endpoint. Measured with a one-time job, 16 Nov 2026:

- The request has `tools`, is not streamed, and carries **no scope marker**: the scope stamp runs only on incoming
  WhatsApp messages.
- The newest user content is the gateway's `[IMPORTANT: You are running as a scheduled cron job. ...]` block, a blank
  line, then the job's text unchanged.
- The gateway delivers the reply to the job's chat. `NO_REPLY` or `[SILENT]` sends nothing.
- The gateway wraps a delivered reply in a "Cronjob Response" header and footer unless `cron.wrap_response` is
  `false`. It is `false` on the live gateway. Cutover checks it.

The core then does this:

- **Only an unmarked request can be scheduled.** The tag is honoured only in a request with tools and no scope
  marker, which only the gateway's schedule sends. A member who types a tag sends an ordinary message.
- **Identity comes from the reminder row.** The tag names a reminder and the firing's due time, nothing else. The
  chat, the owner and the target come from the core's row. A tag whose reminder is not `active`, or whose due time is
  not the row's, is an unmarked request: a job left over from a cancel or an earlier time sends nothing.
- **A firing is used up once.** The transaction that stores the firing as an inbound message, keyed by reminder and
  due time, also marks a one-time reminder `fired` or moves a repeating one to its next due time. A repeated request
  is answered from that row. A turn that fails is not tried again: a late reminder would come out of order.
- The scheduled turn's user message is written by code from the row: the tag, then the reminder's text.
- The core applies mute and quiet rules to a scheduled turn like any other turn. See [Reliability](reliability.md).

### Standalone Reminders

The explicit `scheduler` candidate uses core-owned self-reminder rows, not a host cron service.
The selected route and profile at creation bind the row. A different route (even with the same
profile label) cannot send it; replacement or detachment leaves earlier rows dormant. The core
preserves the bound route across ordinary restarts.

All endpoints require the gateway credential and exact active scheduler route. Poll and claim also
require a ready chatbot. The adapter never supplies a destination, due time, owner or text.

| Endpoint                        | Request and result                                                                                                  |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| POST `/v2/aira/reminders/poll`  | `{schemaVersion:2,profile,routeId}`; returns `{schemaVersion:2,delivery:null\|{id,kind:'text'}}`.                   |
| POST `/v2/aira/reminders/claim` | Same scope plus `id`; one atomic claim returns `{schemaVersion:2,delivery:{id,kind:'text',chat,text}}`.             |
| POST `/v2/aira/reminders/ack`   | Same claim scope plus `outcome:confirmed\|failed\|unknown`; terminal acknowledgement, identical outcome idempotent. |

Poll returns valid unclaimed pending work first, otherwise selects the earliest due active scoped
reminder of an active, feature-enabled chat, with `due_at <= now`. The existing scheduled turn
atomically consumes the exact occurrence and marks fired or advances repeat before model work.
Use the row's chat/owner/target/text; recheck authority at execution. Portable reminder turns run alone,
offer no tools and never parse their text as a direct command. A reminder can produce a character
reply, not a delayed side effect. Its pending input contains only the exact occurrence, never an
unanswered ordinary message. After interruption, abandoned occurrence ingress is diagnostic-only:
mark it dropped at startup and never merge it into another turn or its prompt.
Reserve the portable occurrence message-ID prefix from ordinary
standalone input; legacy schedule IDs are unchanged.

Self reminders retain the existing quiet/mute rules: quiet is bypassed; the owner's mute consumes the
occurrence without delivery. Disabled/pending/detached reminders stay dormant; repetition skips missed
intervals. A lost poll after issuance can return the same opaque pending ID; a lost claim or ambiguous
native send is never retried. A crash after consumption but before issuance may omit delivery.
Claim rechecks the row, current route, chat, cancellation, feature and mute/quiet, and derives the
destination from the stored chat. Refused pending obligations expire permanently; claimed sends may
finish despite later route changes, but no new claim may proceed. See the [ledger](storage.md#standalone-delivery-ledger).
An attached scheduler uses the exact owning native adapter and bounded local polling without inbound traffic;
no broader scheduling or live delivery claim follows.

### Gateway Jobs

The owner's routines (a daily lesson, a commute check) are jobs set up in the gateway's schedule, outside the core.
The core runs them as turns in their chat, with the bound character and the chat's tools.

- **A job is listed, then tagged.** `gateway.jobs` in the host's `config.yml` lists each job the core runs: the job's
  id and the WhatsApp id of the chat it belongs to. The repository's file lists none. `deploy/gateway/jobs.py --tag`
  puts the line `[AIRA-SCHEDULED v1 kind=job id=<job id>]` first in each listed job's text, through the gateway's
  `cron.jobs` functions and their lock; `--untag` takes it out. Cutover tags, rollback untags. Tagging also removes
  any `HERMES-SCOPE` marker from the job's text: a job made from a chat keeps that chat's marker, and a request with a
  marker is a member's message. Untagging does not bring it back; rollback restores the gateway's job file.
- **Site-created jobs.** The authenticated owner endpoint registers an opaque schedule tag against one active
  internal chat before the gateway can fire it. A site-created routine always delivers to that chat. A new
  destination requires a separate routine. The registered chat is resolved again on firing. Paused chats do
  not reply. Updating the prompt preserves the tag.
- **Identity comes from the list.** A job tag is honoured only in an unmarked request, like a reminder's. The chat
  comes from `gateway.jobs`, never from the text. An id that is not listed, or whose chat is not active, is an
  unmarked request and sends nothing.
- **The turn.** The job's text, without the gateway's block and the tag, is stored in the chat's window as an
  instruction from the schedule, sender `routine`, behind the tag. Memory never reads it as a member's words. The
  reply is a `routine` delivery: mute and quiet hours hold it back.
- **One firing, one turn.** The firing's message id is the job id and the 10-minute window it arrives in, so the
  gateway's repeated requests for one firing are answered from the stored reply. No job of the owner's runs more
  often than hourly.

### When the Core Is Slow or Down

| Case                           | What the Gateway Does (Measured)                                                                                                          |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Connection refused             | Retries the identical request, 6 attempts in two rounds of 3, then sends the failure line. About 22 s                                     |
| Connection dropped mid-request | Same: 6 identical requests with the same `mid`, then the failure line. About 35 s to 50 s                                                 |
| Error status 500               | 3 identical requests, then the failure line                                                                                               |
| No answer                      | Waits up to its read timeout of 1,800 s. The core's own turn deadline must end the turn long before                                       |
| Every attempt failed           | Sends one line from the helper module `brain.failure` (see [Gateway Helper Modules](#gateway-helper-modules)), quoting the user's message |

- A restarted core that is back within the retry window receives the same request again and answers it once, by the
  rules in [Persistence](storage.md#interrupted-turns).
- The core never sends a late reply on its own. The bridge's loopback `POST /send` route would allow it, but by then
  the gateway has sent the failure line, and a late reply would arrive out of order.

#### While the Legacy Photo Route Is On

`gateway/aira_legacy_photo.py` asks the core about each message of an authorized sender before Hermes sees it. An
unanswered question must not lose the message.

- **Asking:** the helper repeats the identical `ingress` once a second, with 5 seconds for each attempt. The core keeps
  one decision for each chat and message id, so a repeat changes nothing. The gateway's poll loop waits at most
  1 second.
- **Deadline:** 22 seconds from arrival. No attempt starts after it, and a `pass` that arrives after it releases
  nothing. An `owned` answer still counts.
- **Order:** while a chat has a waiting message, each later event of that chat queues behind it, whatever its sender
  identity, author or preflight result. Other chats continue.
- **Release:** `pass` releases the message to Hermes once. `owned` keeps it in the core. A redelivery of a waiting or
  released message is consumed while the route is active, for the life of the gateway process and for the last 4096
  messages.
- **At most once:** a message whose stock dispatch fails after a `pass`, or a sender's without authority whose release
  from behind a waiting message fails, is not released again on a redelivery, so that sender loses a second pairing
  attempt.
- **Two exceptions need no `pass`:** an event for which the journal has no room, and an event whose preflight defers
  to the runner, both go to Hermes without `ingress`, as does any event the helper never asks about. Behind a waiting
  message they keep their place and are released in turn, without a deadline.
- **Line:** without an answer the message is never released. The chat gets the `brain.failure` line, quoting the
  message. One line covers all the messages that had arrived before it was sent. The helper keeps asking for
  10 minutes, so a photo request is still delivered after the line. A sender without authority, a bot and the owner's
  own message get no line.
- **A failed release:** a dispatch or a line that ends in an error or a cancellation leaves the queue, which goes on.
  The message counts as not released and gets the line.
- **Gateway stop:** the helper takes at most 11 seconds. What has started, an unanswered `ingress` included, has 5
  seconds to finish. An answer that arrives is recorded, so an `owned` photo request gets no line, but a `pass` releases
  nothing. Each waiting chat then gets one line. A dispatch cut off at the limit counts as not released: the line wins,
  although Hermes may have begun to act on the message. Each message taken during the stop gets its own line.
- **What stays silent:** the message text is held only in memory, so a killed gateway loses a waiting message without
  a line. A line that the bridge refuses is not sent again.
- A standalone photo route does not wait or queue. Its helper consumes an unanswered message as before.

### Chat Flags File

The gateway still owns two per-chat behaviours: voice notes and passive emoji reactions. The core owns the settings
and declares them in `<hostDataDir>/gateway/chats.json`, which the gateway reads:

```json
{
  "version": 1,
  "chats": {
    "<whatsapp chat id>": { "voice": "all", "reactions": true, "reactionChance": 0.33, "names": ["Taiga"] }
  }
}
```

- The core writes the file at start-up and after every change to a chat's status, its `features.voice`, `reactions`
  or `reactions.chance` setting, through a temporary file and a rename. A chat that is not active, or has nothing on,
  is left out.
- `voice` is `all` when `features.voice` is on, else the chat is absent and gets no voice note.
- `reactions` is `true` when `reactions` is on and the chat is not muted, accompanied by `reactionChance` (`0` to `1`,
  from `reactions.chance` divided by `100`). While the chat is muted, the core leaves `reactions` and `reactionChance`
  out.
- `names` is present for a group with `nameCall` on: the chat's resolved names, as in Name call above. The file is
  also written after a change to `nameCall`, `nameCall.names` or `character`.
- `free` is `true` for a group with `freeResponse` on; the gateway then answers every message there, as the site shows.
- `autofetch` is `true` for an active DM or group with `features.autofetch` on that is not muted. See [Autofetch](#autofetch).
- `context` is `true` for an active group with `features.contextChaining` and `features.context` on and
  `context.maxMessages` above 0. See [Group Context](#group-context).
- The gateway reads the file again when its modification time changes, so a change on the site applies to the next
  reply without a restart. A missing or unreadable file means no voice and no reactions anywhere.
- **Code lives in `src/gateway/chat-flags.ts` and `deploy/gateway/brain/chatflags.py`.** The reader caches the parsed
  chats map and reloads it only when the file's size or modification time changes. No function raises.
- The same write refreshes `<hostDataDir>/gateway/unavailable.txt` when the global default character changes.

![Declared files between the core and the gateway: the schedule file, the chat flags file, and the helpers that read them](../diagrams/gateway-files.svg)

### Autofetch

See [Media Pipelines](media-pipelines.md#autofetch).

### Group Context

The gateway drops a group message that does not address AIRA. For a chat whose `chats.json` entry has `context: true`,
`brain.context` first hands a copy to the core, so a later turn can use it
([Context Chaining](prompt-engine.md#context-chaining)). It never starts a turn and never changes the reply gate.

- **What is sent.** `POST /v1/aira/context` with `{ chat, sender, mid, name, text, addressed, receivedAt }`. `receivedAt`
  is when the helper took the message; the core uses it as the row's time when it is at most 5 minutes old and not in
  the future, and otherwise uses its own clock. `name` is sent only when it is at most 40 characters (code points),
  never cut. A message that passed the gate is sent with `addressed: true` and empty text: it only marks the trigger's
  place in the order. Messages the bridge marks as the bot account's own (`fromMe` or `fromOwner`), broadcasts, direct
  chats, messages with no text and commands that start with `/` are not sent.
- **Order.** The helper sends one request per chat at a time, in arrival order, with a 3 s timeout and at most 50 waiting
  per chat, on its own two-thread pool. A failed copy is lost with every copy waiting behind it in that chat, so nothing
  arrives out of order or minutes late. It never delays, blocks or repeats a reply.
- **What the core keeps.** Only for an active group with chaining on. A message from a sender outside `allowedSenders` is
  not kept, and nothing about that sender is stored. Text is cut at 500 characters, mentions are rewritten as in a turn,
  and a repeated message id changes nothing. A kept message sets the sender's display name only when it fits the rule
  of the gateway's group prefix (1 to 40 characters, with no `[`, `]`, `:`, `"` or line break), and stores it as is, so
  every chat's window label matches what an addressed message gives. A stray line shows the name cleaned of brackets,
  colons, quotes, angle brackets, control and format characters and cut at 40 characters. A message received before
  the chat's last forget is refused.
  Rows live in `group_context`, apart from the window, at most 50 rows a chat ([Persistence](storage.md#group-context-rows)).
- **Answer.** 200 with `{ "accepted": true | false }`, 400 for a bad body, at most 64 KiB, 503 while the core is not ready.
- **Standalone.** Stock Hermes drops an unaddressed group message before AIRA's reviewed insertion runs, so there is
  nothing to keep. The endpoint answers 503 while the standalone chatbot is inactive and 403 `capability_unavailable`
  otherwise, the site hides the two settings, as it does for free
  response and name call, and a turn's prompt is the same as with chaining off. A standalone core deletes any kept rows
  at start-up and on every settings write.
- **Code lives in** `src/turn/group-context.ts`, `src/gateway/server.ts` and `deploy/gateway/brain/context.py`.

### Gateway Helper Modules

Gateway patches import a small Python module by name from `HERMES_HOME/scripts`. AIRA ships its versions in
`deploy/gateway/brain/`. Cutover installed them over the old core's, keeping the originals for rollback.

| Module            | Used By Patch                                                                        | AIRA's Version Does                                                                                                                                     |
| ----------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `brain.bubbles`   | `aira-bubbles`, `aira-bubble-interrupt`                                              | Splits the content at the core's bubble breaks only, returns the typing pause per bubble, and keeps the "wait" or "stop" check                          |
| `brain.failure`   | `aira-failure-line`                                                                  | Returns the unavailable line the core last wrote to `<hostDataDir>/gateway/unavailable.txt`, or a fixed neutral line                                    |
| `brain.chatflags` | `voice-from-core`, `name-call-from-core`                                             | Reads `chats.json` with a size and time cache and answers voice, reaction, name and free-response checks                                                |
| `brain.reactions` | `aira-reactions`, `passive-reactions`                                                | Decides and posts a passive emoji reaction to a member's message in a chat with `reactions: true`, using per-chat odds, deduplication and bounded state |
| `brain.autofetch` | `autofetch-from-core`, `autofetch-dm`, `autofetch-all-groups`, `autofetch-addressed` | Asks the core for the media of a post link in a chat with `autofetch: true`, and sends it and any failure notice. See [Autofetch](#autofetch).          |
| `brain.context`   | `context-from-core`                                                                  | Hands a group message to the core as context in a chat with `context: true`. See [Group Context](#group-context).                                       |

- **Only these files are replaced.** `brain.autofetch` is new; the old core's plugin it replaces stays on disk for
  rollback. The other `brain` modules some patches import stay as they are. The patches
  call `for_chat`, `typing_pause`, `is_interrupt` and `receipts_of` in `brain.bubbles`, and `for_failed_turn` and
  `for_exception` in `brain.failure`. Each name keeps its signature.
- **Bubbles do not depend on the chat.** After cutover the core answers every chat and splits every reply itself, so
  `for_chat` reads no binding. A reply with no break line is one message.
- **An interrupt drops the rest.** When a member writes only "wait" or "stop" while bubbles go out, the bubbles not
  yet sent are dropped, receipt lines included. The turn record keeps every receipt.
- **The failure line finds the data volume by `AIRA_HOST_DATA_DIR`** in the gateway's `.env`, set at cutover. Unset,
  or with no readable line, the chat gets the fixed neutral line. Raw error text never reaches a chat. An interrupted
  turn or a content-policy block is not a failure and gets no line. The line is cut at 500 characters.
- **Passive reactions are hardened in `brain.reactions` and `brain.chatflags`.** `chatflags.reaction_chance` reads
  `reactionChance` from `chats.json` (clamped `0` to `1`, default `0.33`), and `AIRA_REACTION_CHANCE` is only the
  fallback when the file has none. `brain.reactions` keeps a bounded 512-entry LRU of decided message ids so two call
  paths never react twice, bounds per-chat cooldown and last-face state to 256 chats, and skips `@broadcast`/`status@`
  chats, the bot's own messages, empty text, and `/` commands. Sends time out after 5 s and retry once after 1 s on a
  connection error or 5xx. Every outcome logs one line on `aira.reactions` (`debug` for decisions, `warning` for failed
  sends with error class and HTTP status only — never message text, an emoji key, or any id), and no function raises.
- **The picker matches fixed categories in order.** The first matching rule wins: love, laugh, night, sad, worry,
  food, win, then thanks. It strips links before matching, so a shop link earns no reaction. It never picks the same
  emoji twice in a row for one category in one chat.
- **The bridge send is loopback.** It posts to `http://127.0.0.1:<port>/react` with a 5 s timeout. The port comes from
  `AIRA_BRIDGE_PORT` and defaults to 3000. Only ports 1 to 65535 are used.
- **Reaction switches.** `AIRA_REACTIONS` enables the picker unless it is `0`, `off`, `no` or `false`.
  `AIRA_REACTION_COOLDOWN` sets the per-chat quiet seconds and defaults to 180. `AIRA_REACTION_CHANCE` is only the
  fallback when a chat has no valid chance and defaults to `0.33`.
- The modules are Python's standard library only, for the gateway's Python 3.11. Their tests run in `bun run test`.

Both versions were run on the staging gateway code with a fake bridge: three bubbles went out in order with typing
pauses, and a refused connection produced the fixed line.

## Tech Stack

| Layer           | Choice                                                       |
| --------------- | ------------------------------------------------------------ |
| Language        | TypeScript, strict mode, ES modules                          |
| Runtime         | Node 24                                                      |
| Package Manager | Bun (**Assumption A-1**)                                     |
| Model Loop      | `@google/adk` for the API runner                             |
| Validation      | Zod for every config file, card, tool schema and model reply |
| Store           | SQLite through `better-sqlite3`, WAL mode                    |
| HTTP            | A small server for the gateway endpoint and the site API     |
| Logs            | Structured JSON lines with redaction                         |
| Tests           | Vitest, in the layers defined in [Test Harness](harness.md)  |
| Lint and Format | Biome and Prettier, commit messages checked by commitlint    |
| Analytics       | DuckDB, for report and benchmark scripts only                |
| Off-Host Backup | An encrypted, deduplicated backup tool on a timer            |
| Site            | React, Vite and Tailwind, as the site uses today             |

## Repository Layout

```
config.yml              deployment settings, reviewed in git
.env.example            names of every secret, no values
characters/example/     one example character pack; real packs live on the data volume
prompts/                harness prompt blocks shared by all characters
src/
  gateway/              the OpenAI-compatible endpoint and delivery mapping
  turn/                 turn context, admission, the turn pipeline
  character/            pack schema, loader, validator
  prompt/               block assembly, mood detection, reply shape
  format/               cleaning chain, WhatsApp renderer, bubble splitter
  tools/                registry, handlers, command parser, MCP client
  memory/               items, write queue, judge calls, recall, forget
  models/               runners, transports, routing, spend
  records/              turn records, failure records, logger
  settings/             hierarchy resolver, validation, change log
  storage/              database, migrations
  api/                  site API for chatbot pages
site/                   the revamped owner site
scripts/                migration, replay, benchmark, operator tools
tests/                  unit tests and the harness
docs/                   PRD, TRD, runbook, decisions, guides
deploy/                 Dockerfile, compose file, host units
```

## One Turn

![Message path: resolve the chat, build the turn, run one agent loop, clean and format, then reply](../diagrams/message-path.svg)

1. **Receive.** The gateway posts the request. The core assigns a turn id and writes the opening turn record.
2. **Resolve.** Code maps the session id to a chat, resolves its settings through the hierarchy, and loads the bound
   character pack. A broken binding stops the turn with a record and an operator alert. See [Data](data.md).
3. **Admit.** One turn runs per chat. Mute, quiet hours, permissions and the spend cap are checked here. See
   [Reliability](reliability.md).
4. **Command Check.** A command can stand anywhere in the message. A single direct command is answered by code and
   skips to step 8. Any other named command runs through the model loop with only its tool offered. See [Tools](tools.md).
5. **Build.** The core reads the window, recalls memory, detects the mood, draws the reply shape and assembles the
   prompt. See [Prompt Engine](prompt-engine.md) and [Memory](memory.md).
6. **Run.** The selected runner runs the loop. The model may call the tools offered for this chat. Retries and the
   fallback model stay inside the turn deadline. See [Models](models.md).
7. **Clean.** The cleaning chain runs, the reply is rendered for WhatsApp and split into bubbles, and a sticker is
   chosen when the pack has one. See [Prompt Engine](prompt-engine.md).
8. **Return.** The core returns the reply and attachments and closes the turn record with the stored assistant reply.
   The window rows were stored when the request arrived, not here. See
   [Records](records.md).
9. **After.** Memory extraction is queued. It never delays the reply.

## Gateway Patches

The pinned gateway carries 68 local patches (67 applied, one manual) and seven unregistered edits. Once the core
owns replies, tools and failures, each one falls in one group below. Classified from the patch inventory and the
spike runs, 16 Nov 2026.

| Verdict              | Count | Patches                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| -------------------- | ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Still needed         | 44    | Gateway: `session-guard-orphan`, `merge-quotes-newest`, `followup-quotes-followup`, `followup-quotes-followup-base`, `aira-queue-merge`, `whatsapp-group-allowed-chats`, `aira-failure-line`, `aira-failure-line-base`, `no-bg-review-chatter`. Adapter: `scope-stamp`, `whatsapp-forward-caption-window`, `aira-bubbles`, `aira-batch-quiet`, `aira-bubble-interrupt`, `whatsapp-log-reply-quote`. Bridge: `bridge-groups-not-dm-allowlist`, `quoted-media`, `bridge-groups-endpoint`, `bridge-resolve-lid`, `bridge-reaction-helpers`, `bridge-react-and-sticker`, `bridge-live-wa-version`, `bridge-companion-reg-refresh`, `bridge-atomic-creds`, `bridge-send-timer-at-dequeue`, `bridge-typing-presence`, `bridge-presence-route`, `bridge-media-retry-helpers`, `bridge-media-retry`. Cron: `cron-unresolved-origin-is-a-failure`, `cron-bare-platform-keeps-origin` and its test, `cron-failure-not-into-the-chat` and its two tests, `cron-failure-keeps-the-job`, `cron-repeat-limit-resets-completed`, `cron-delivery-visible` and its test. Voice: `tts-quiet-skip`, `tts-quiet-skip-gateway`, `tts-chat-id`, `tts-stderr-on-success`, `voice-after-text`                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Unregistered, keep   | 4     | Standalone-send whitespace, inbound sticker as photo, view-once unwrapping, the edit jitter. Each has an entry in `deploy/gateway/patches.py`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| New                  | 15    | `sticker-media-type`: a `.webp` under a `stickers/` folder goes to the bridge as `sticker`, not `image`. In `deploy/gateway/patches.py`. See [Prompt Engine](prompt-engine.md#stickers). `reply-to-bot-ids`: a reply to the bot in a group counts as addressed to it; the bot's own ids keep a device suffix, so the check compares the user part only, as the mention check does. `voice-from-core`: the gateway's voice mode for a WhatsApp chat comes from `chats.json` (see Chat Flags File), read again when it changes. `cron-tick-10s`: the gateway's cron ticker polls every 10 s instead of 60 s, so a reminder fires within about 10 s of its time. `name-call-from-core` and `name-call-only-from-core`: see Name call. `passive-reactions`: hands an unaddressed group message to `brain.reactions.react_to` before `_should_process_message` returns `False`, without changing its return value. `autofetch-from-core`: the old `whatsapp-autofetch` hook, kept, loads `brain.autofetch` instead of the old core's plugin. `autofetch-dm` offers authorized direct messages through that helper. See [Autofetch](#autofetch). `context-from-core`: hands each group message to `brain.context` with the reply gate's decision, without changing it. See [Group Context](#group-context). `autofetch-addressed`: passes the same decision to `brain.autofetch`, so the core can explain a failed link. See [Failure Notice](media-pipelines.md#failure-notice). `autofetch-all-groups`, `agents-first`, `bridge-mentions` and `legacy-photo`: see `deploy/gateway/patches.py`. The last three are applied only by name (`--only`) |
| Replaced by the core | 21    | Agent loop: `aira-quiet-fallback`, `aira-quiet-fallback-declined` and its test, `aira-fallback-max-tokens`, `aira-primary-error` (the fallback list is empty and the core never fails a request). Gateway tools the core no longer calls: `send-photo-media-extract`, `send-photo-history-dedup`, `send-photo-attachable`, `send-photo-visible`, `make-report-attachable`, `ddgs-japanese-region`, `ddgs-test-fake-kwargs`, `web-search-depth`, `web-search-mode`, `whatsapp-no-session-search`, `cron-deliver-alias`, `cron-media-attach`, `cron-provider-error`, unregistered Tavily. Logging: `busy-ack-logging`, `no-leading-blank-lines` (the cleaning chain trims)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Owner tools only     | 2     | `cron-origin-in-summary`, `channel-directory-group-names`. Their fate follows the decision on the owner tools (PRD pending input 6)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Remove               | 3     | `whatsapp-passive-reactions` (manual, never applied), unregistered `aira-trace` (writes the start of every outgoing message to `/tmp`), the unregistered reply-prefix test edit (expects a quote order no code writes, and fails; the upstream test is restored)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

- **AIRA's own patches** are in `deploy/gateway/patches.py`: the new patches, the four kept edits and the two
  removals marked as AIRA's (`aira-trace`, the reply-prefix test). The older patches stay in the old core's reapply
  script, which runs first. The script follows the same rules: every anchor found exactly once before a write, a mark
  that makes it idempotent, and a syntax check and tests with the backup restored on failure. Run with `--check`
  first. Proven on a copy of the staging tree: the four kept edits came out byte for byte as on staging.
- A "Replaced" patch is harmless while it stays. It is dropped the next time the gateway is re-pinned, not at
  cutover, so cutover changes as little as possible.
- `scope-stamp` counts as needed only because `WHATSAPP_SCOPE_STAMP=1` was set at cutover. See
  [Gateway Contract](#gateway-contract).

## Assumptions And Spikes

| ID   | Kind       | Statement                                                                                                                                                                                                           | Affects               |
| ---- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- |
| A-1  | Assumption | Bun manages packages and runs scripts. Node 24 runs the service in the container.                                                                                                                                   | Tech stack            |
| A-3  | Assumption | The judge model is reachable from the host network with acceptable latency for the mood override.                                                                                                                   | Prompt engine, memory |
| A-9  | Assumption | The old fact files keep a group member as `about_id` in bare digits, which are a LID: the memory reader writes `<digits>@lid`. To check in the real dry run against the senders the new database knows.             | Memory migration      |
| A-10 | Assumption | An old binding written as a phone number names the DM `<digits>@s.whatsapp.net`. The live gateway names most DMs by their LID, so such a binding may not match: the settings migration reports each one for review. | Settings migration    |
| S-5  | Spike      | Build the shadow tap: copy real requests to the new core without sending its replies. Tracked in [#29](https://github.com/TolongLabs/AIRA/issues/29).                                                               | Cutover               |

## Short Links

When `links.baseUrl` and `LINKS_SECRET` are set, AIRA creates footer links by sending the selected public
URLs to `POST /api/links` on a Cloudflare Worker. Calls run in parallel and share the `links.timeoutMs` budget
(default 800 ms), bounded by the remaining turn time. AIRA builds each displayed link from the configured
base and the returned code. The Worker redirects each code to its URL and retains it for 365 days. With either
setting empty, the footer displays domains alone.

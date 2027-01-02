# Tools And Commands

One registry of atomic tools, two ways to call them, and a standby path for external tool servers.

## Registry

Each tool is defined once, in `src/tools/`.

| Field         | Meaning                                                                 |
| ------------- | ----------------------------------------------------------------------- |
| `name`        | Stable id, used by the model, by commands and in records                |
| `description` | What the model is told                                                  |
| `schema`      | Zod schema for the arguments                                            |
| `handler`     | One function. It receives validated arguments and the turn context      |
| `mode`        | `both`, `implicit` or `explicit`. See [Modes](#modes)                   |
| `mutates`     | True when the tool changes state. Such a tool must return a receipt     |
| `permission`  | The setting a chat needs for this tool                                  |
| `feature`     | The per-chat feature switch that enables it, if any                     |
| `timeoutMs`   | Hard limit for one call                                                 |
| `command`     | For `both` and `explicit`: the `/name`, its kind and its one-line usage |

The prompt text about tools, the leak guard's name list and `/help` are all generated from the registry. No second
list is maintained by hand.

![One tool call, from offering to receipt and outcome](../diagrams/tool-call.svg)

### Failed Calls

The model receives `{ ok: false, outcome }` for a failed call. Code chooses the fixed plain outcome by failure
kind and optional typed refusal code. Invalid arguments can include schema guidance so the model can correct
the call. Internal kinds and reasons go to tool call and failure records. Runner-generated failures use the same
outcomes.

## Atomic Tools

A tool does one thing, and that thing happens fully or not at all.

1. **One action.** A tool never takes an `action` argument that selects among several operations. Create, list and
   cancel are three tools.
2. **One transaction.** A state change is one database transaction. The receipt is built after it commits. See
   [Persistence](storage.md#what-a-write-promises).
3. **Safe to repeat.** Every call carries a call id. A handler that sees a call id it has already completed returns
   the stored result and changes nothing. Once `records.windowDays` has cleared that result, the call is refused and
   still changes nothing.
4. **No hidden second effect.** A tool that reads does not also send. A tool that sends does not also file. Sending
   a file to the chat is its own step with its own receipt.
5. **One target for a removal.** A tool that removes or cancels acts on exactly one row, named by id. It never
   matches by a shared word.
6. **Bounded.** Every call has a timeout. A handler never throws into the loop.
7. **Checked first.** Permission, feature switch and scope are checked before the handler runs, by the registry, in
   one place.

A tool that cannot meet these rules is split until each part can.

## Turn Context

A handler never receives identity from the model. The turn context carries the chat id, sender id, character id,
resolved settings, the turn id, the call id and a deadline. It is built in code at step 2 of the turn.

### Turn Sources

Each turn registers URLs from its visible conversation window, pending messages, their quote chains
(earliest first with stable deduplication), intake readings and web or social search results. A resolved share
link also registers its canonical URL. Entries receive stable `s1`, `s2`, and later ids in arrival
order. Retain a YouTube start-time fragment that selects a video span. Lower-case the hostname and drop other fragments and the `utm_*`, `fbclid`, and `si` query parameters
for deduplication. Keep which lookup found each entry: each successful web or social search records its own
call id (`search:<callId>`), keeping the first producer on a deduplicated entry and the actual call id on
each per-search footer use, even for a URL seen earlier.

`read_page` and `read_post` take exactly one URL or source id. Refuse a URL the turn has never seen
before any network call. Search results, page and post reads, and intake readings expose their URL and source id.
The guarded fetcher still checks each network address.

After a successful page or post read, or a web or social search that returns results or passages,
the registry refuses core tools with `mutates: true` for the rest of the turn. Preserve the matching
explicit command from code. A model cannot claim that exception by calling the same tool.
Log the member's named skill as a command even when the model fills in its arguments.
That audit label grants no extra permissions.
Search results also withdraw external tools whose side effects are unknown.
Check at execution even for tools offered earlier. Wait for pending lookups before checking.
Empty searches and failures alone leave tools available. Further searches, source reads and replies
remain available. Start a fresh ledger on the next turn.

### Requested web photos

The negotiated native photo route admits at most one photo request per member-authored inbound message.
The member asks naturally; there is no photo command or tool-catalog entry in member-facing help.
Unnegotiated conversation paths cannot issue a new untyped photo. The owner feature switch remains
independent. The model names the subject; code never re-derives or grounds it
([ADR-0209](../decisions/0209-let-the-model-call-send-photo-on-owned-turns.md)).

**Ownership (cue).** Ingress stays model-free. It owns an admitted, authored message in a chat whose
photo switch is on when the message contains a phrase from one multilingual cue list, replies to a bot
message that carried a photo, or comes from a sender whose previous turn in this chat was a photo turn
(delivered, unsent or unavailable) within 10 minutes. No other pattern decides ownership; `@`, conditional,
reported-speech and direct-command text do not veto it. A message without a cue is passed and cannot
send a photo. The [model checks](harness.md#web-photo-route-and-model-checks) measure cue recall.

The cue includes shared requests such as “could we see” and contracted appearance questions such as
“what’s it look like?” A cue only asks the model for a decision. If several subjects fit a request for
one particular subject equally well, withhold the search and let the
[persona ask for clarification](prompt-engine.md#requested-photo-outcome).

**Forced first step.** Every owned turn starts with one forced decision call on the model the router
selects: the router prompt, the labelled scoped window, the quoted message if any, the subject of the
last delivered photo in this chat if any, and one tool `photo_decision { wants_photo, subject, count }`
with tool choice forced ([Models](models.md#photo-phase-boundary)). When `wants_photo` is true and the
subject is valid, code calls the `send_photo` registry tool with source `forced` and preparation starts.
A valid `wants_photo: false` runs the persona step without `send_photo`. A failed, invalid or timed-out
decision never blocks the reply: it is recorded, and the persona step runs with `send_photo` offered.

**Tool contract.** `send_photo` takes `subject` (1 to 120 code points) and `count` (integer 1 to 3,
default 1). It is offered to the persona model only on owned turns whose forced step gave no valid
decision, while no photo has been prepared in the turn. Allow one successful call per turn.
After a page or post read or a nonempty search, refuse a persona call. The tool result is a
fixed outcome sentence from code. AIRA stores `count`. The v3 route delivers one image.
The reply never claims more than was sent.

**Guards.** The chat switch, admission, route capability, SafeSearch, candidate validation, read taint,
the seal, claim-once and never-resend rules, the forget-epoch and history fences, the spend cap and the
tool-call limit stay. The handler also refuses:

- a subject that, case-folded, equals the display name of an identity that has sent in this chat, or
  contains a phone-like string or `@` (whole-subject match, no token match);
- a call over `photos.maxPerSenderPer10Min` (default 20) or `photos.maxPerChatPerHour` (default 60).

A newer same-member negation retires an unclaimed request. Cancellation patterns cancel; they never
grant. Window scoping, the forget epoch and history checks bound what the forced step reads.

**Records.** Forced decision `model_call` rows keep the runner role `main` or `fallback`. A failed
decision records a turn failure handled by `photo_decide`. The `send_photo` tool call source is
`policy` for a forced decision and `model` for a persona decision. The strict plan JSON stores
`{ decision: 'photo', subject, count, source }` or `{ decision: 'none', source }` with source
`forced` or `persona`. Both paths write `model` in the existing `resolution_source` column.
Record only finite redacted categories.

A successful v3 preparation binds the exact `photo.found` receipt and file hash. Grant, live scope,
settings, read guard, budget and fence are checked again before cache lookup, freeze, discovery and
receipt commit.

Discovery builds a subject-specific query from the frozen span and finite depiction type, including
an explicitly requested aerial view. Prefer the dedicated Google Images provider using the existing
SerpApi credential when configured; start at most one bounded Exa hedge after 2.5 seconds
when primary remains pending or is unavailable/ineligible. Prefer eligible dedicated evidence
within the discovery deadline, cancel losing work, and reserve download/decode time. At most
three guarded download attempts remain inside one preparation budget. Only the frozen subject and depiction leave the
chat. A provider spelling correction can supply a comparison-only alternate for one single-token
edit of a word with at least five characters. For a longer misspelling in a lowercase multiword phrase,
three distinct source domains with the same leading image title phrase may support a unique one-token alternate
(at most three character edits, at least seven characters for three edits). Reject conflicting
alternates. This never replaces the authored subject or permission.
Dedicated results bind the image-specific title to the original HTTPS asset and source page. Require
matching title evidence (including a literal `X city` / `city of X` reordering). For grounded
merchandise, match primary and qualifier independently and allow product-marked original assets;
otherwise exclude product listings. Reject
posters and graphics, prefer non-stock/non-social sources, and retain the original guard, byte and decoder checks. For aerial requests require image-specific
viewpoint evidence, not an arbitrary ground-level photo.
For candidate comparison only, a leading lowercase English article (`a`, `an`, or `the`) before a
lowercase term may be omitted. Keep the frozen subject unchanged; the dedicated query may omit that
conversational determiner. Do not erase other qualifiers or a candidate's conflicting subject evidence.
Retain provider parent title and URL, main/extra relation and rank. An individual subject page can
qualify its opaque main image; an extra needs asset-specific evidence. A directly identified stock-photo
item can qualify its main image when the reviewed Pexels or Pixabay page and image URL share the exact
numeric item ID, the page title names the requested subject as a photo, and no negative or conflicting
asset evidence exists. Do not promote gallery/search pages, mismatched IDs, other hosts or unlabeled extras. Unrelated maps, charts,
logos, placeholders and conflicting subject evidence fail. Try at most three ranked candidates.
Keep guarded network, redirect, size and timeout checks; validate bounded image decoding,
dimensions, signature, MIME and the negotiated outbound format. When the declared type is generic or names another
allowed image format than the file's signature, the signature decides; non-image bytes are always refused. Skip
candidates whose URL is a social platform page (TikTok, Instagram, Facebook, X, Threads), which never serves the
image itself. Never identify by biometric matching.
Preparation is not delivery; the native route ledger alone establishes the outcome.

## Modes

| Mode       | Called By                             | Use For                                                              |
| ---------- | ------------------------------------- | -------------------------------------------------------------------- |
| `both`     | The model, or a person with a command | Anything a person may ask for in words or want done exactly          |
| `implicit` | The model only                        | Housekeeping the model does while it works. Nobody types these       |
| `explicit` | A person with a command only          | Commands that describe the bot. The model has no reason to call them |

## Implicit Calls

The model decides when to call a tool, which one, and how many, in a chain where each result feeds the next.

1. Before the model is called, code computes the tools offered for this turn: registered, mode `both` or
   `implicit`, enabled by the chat's features, allowed by its permissions, and not withheld by a turn rule.
2. Tools that are not offered are removed from the model's declarations. The model cannot call what it cannot see.
3. Each call is validated against the schema, run under its timeout, and recorded with its outcome.
4. A failure returns a typed result the model can read: `timeout`, `refused`, `invalid`, `unavailable` or `error`,
   with a short reason.

Two limits end the chain. The first one reached wins.

| Limit      | Key                                                  | Default       | When It Is Reached                                                 |
| ---------- | ---------------------------------------------------- | ------------- | ------------------------------------------------------------------ |
| Call count | `tools.maxPerMessage` (cap: `tools.maxCallsPerTurn`) | 3 (ceiling 8) | The tool list is withdrawn, and the model answers with what it has |
| Tool time  | `tools.timeBudgetMs`                                 | 15000         | The same. A call in flight is cancelled at its own timeout         |

A turn with N commands may make at least N calls. The turn record notes which limit was reached, in `chain_limit`. Both
defaults are tuned from benchmark results.

Only `timeout`, `error` and `refused` outcomes write failure rows. `invalid` and `unavailable` results do not.

## Receipts

A tool with `mutates: true` returns a receipt: what changed, where, and the new state. The handler makes its
change through one `commit` call that the registry gives it. That call is one transaction that holds the change,
the stored result of the call (table `tool_result`, by call id) and the receipt (table `receipt`). A handler cannot
commit twice, and a tool that does not mutate cannot commit at all. Code attaches receipts to the
turn record and, when the pack asks for it, renders one line under the reply. The cleaning chain does not accept a
claim of a state change without a matching receipt from this turn.

## Explicit Calls: Text Commands

WhatsApp has no native commands, so a command is plain text, and it works like a skill call: the person names the
tool and says the rest in their own words.

```text
/remind i have a mtg ltr at 6pm, ping me by then
```

![How a /command anywhere in a message becomes a direct answer or a skill-style model turn](../diagrams/command-routing.svg)

### Detection

[Agent commands](agents.md#commands) have a separate leading-token rule at the gateway.

| Rule         | Behaviour                                                                                                                                                                 |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Position     | A command is a `/name` token anywhere in the message: at the start, or after a space or a line break. Case does not matter. `and/or`, a path or a link is never a command |
| Count        | Up to the chat's `commands.maxPerMessage` commands per message, 1 by default, at most 5. Later ones are ordinary text, and the turn record lists them                     |
| Unknown name | `/name` that matches no command the chat may use is ordinary text and goes to the model                                                                                   |
| Groups       | A message that starts with a registered command addresses AIRA by itself. A command later in a group message needs the message to address AIRA as usual                   |
| Reply-to     | When the message replies to another, the quoted message is given to the commands as context                                                                               |

- Code runs direct commands in message order and joins their answers. Direct commands alone make no model call.
  If skill-style commands remain, their one model turn follows the direct answers in character. A direct command's
  result never goes to the model for a rewrite.
- Each named skill-style tool is offered alone until called once. Then the other tools available in this chat return.
- **`/help` is built per call** from the commands this chat may use right now: its feature switches, permissions and
  `commands.maxPerMessage`. A change on the site shows in the next `/help`.

### Two Kinds

| Kind        | Steps                                                                                                                                                                                             | Model Call |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| Direct      | Code runs the handler and answers in plain words from the tool's result                                                                                                                           | None       |
| Skill-style | The model receives the free text and only the named tool, and must fill its arguments. Code validates them, runs the handler and issues the receipt. The model then writes the reply in character | One        |

When a turn is lost after a tool committed a change, the repeat of its message does not make that change again. A
command whose own tool committed is answered from its receipts: [Work a Lost Turn Committed](reliability.md#work-a-lost-turn-committed).

### Rules For Skill-Style Commands

- **The command decides the tool.** The first call of the turn is the named tool. The model cannot pick another
  tool first, and cannot answer without calling it.
- **Code decides whether it ran.** Arguments are validated against the schema. The receipt, not the model's words,
  says what happened.
- **Unclear means ask.** When a required argument is missing or the text can be read two ways, AIRA asks one short
  question in character and runs nothing. It does not guess.
- **One target for a removal.** A command that removes or cancels must resolve to exactly one row. Two candidates
  produce a question that lists them.
- **Chaining is allowed after the named tool,** within the limits in [Implicit Calls](#implicit-calls). `/search`
  may go on to read a page.
- A command counts as one tool call toward `tools.maxPerMessage` (capped by `tools.maxCallsPerTurn`). A turn with N
  commands may make at least N calls.
- **Until the named tool has been called, it is the only tool the model is offered.** A call to any other tool
  in that step is dropped. The model may instead ask its one question and call nothing.
- **The model is shown what it must choose from.** Before the model fills the arguments of `/cancel` or `/forget`,
  code runs `reminder_list` or `recall` and adds the result to the message as a labelled, untrusted block. The
  model names one row by its id, or asks.

### Direct Command Answers

Direct replies use plain Title Case labels. Preserve names, descriptions, links, reminder text and other data.
`/report` shows **Report A Problem** and its link. Research and PDF commands report the receipt state. On failure,
keep the recorded failure kind and say **That Did Not Work** followed by **Try Again In A Minute**. Ordinary tool
use keeps the pack voice. See [Agents MCP](agents.md#commands) for `/dev` and name protection.

- `/help` groups the commands this chat may use under plain headings, in this order: Memory, Reminders, Search And
  Writing, Lessons, My Agents, This Chat. Each line shows the command, an italic hint of what to type after it when it takes
  text, and a plain one-line text written for members, never the description the model reads. A command with no
  entry of its own falls back to the first sentence of its model description, under Other.
- `/list` says in plain words what AIRA can do in this chat: each member-facing feature that is on, with one line on how
  to use it, then one line naming the features that are off. A feature counts as on only when its switch is on and what
  it needs is here: for a feature with tools, at least one of them usable in this chat, and in every case the install's
  own readiness. Media watching needs a media model and key, and on standalone a route that can receive media. Web
  search and research need a search key, and web photos need an image search (or a photo search key with a native photo
  route). Post media is off while the chat is muted, and image identification needs media intake switched on. It never
  names a tool. It leaves out the internal switches (live context, tool footer, messages first), owner tools while they
  are off, group context outside groups, and on standalone every feature that install never serves (post media, voice
  notes, group context, image identification, research, lessons, feedback and owner tools). It ends by pointing to
  `/help`. `/help` applies the same readiness: it leaves out a command whose feature this install cannot serve now, such
  as `/search` with no search key. The model's tools are unchanged by this.
- `/reminders` lists each reminder's text and due time, shown in `format.timeZone` (default
  `Asia/Kuala_Lumpur`) as a weekday, date and time, with the repeat when there is one. No internal id is shown.
- An answer never shows a raw field name, an internal id or a UTC timestamp. Pack templates for these answers
  are a later change to the pack contract.
- A plain acceptance of an open PDF offer uses the pack line. A direct `/pdf` uses the receipt label.
- `/report` exposes no WhatsApp id, subject id, chat id or conversation text in its URL. The only value sent to Google
  is the opaque reference in the form's `feedback.referenceEntryId` field.

## Tool Set

### Core

| Tool              | Does                                                                       | Mode     | Command            | Kind        | Feature Switch       |
| ----------------- | -------------------------------------------------------------------------- | -------- | ------------------ | ----------- | -------------------- |
| `recall`          | Searches what AIRA remembers in this chat                                  | both     | `/recall`          | Skill-style | `features.memory`    |
| `note`            | Writes one fact into this chat's memory                                    | both     | `/remember`        | Skill-style | `features.memory`    |
| `forget`          | Forgets one named fact                                                     | both     | `/forget`          | Skill-style | none                 |
| `history_search`  | Searches what was said in this chat before                                 | both     | `/history`         | Skill-style | none                 |
| `web_search`      | Searches the web                                                           | both     | `/search`          | Skill-style | `features.search`    |
| `social_search`   | Finds public posts by keyword on one platform                              | implicit | none               |             | `features.social`    |
| `read_page`       | Opens and reads one web page                                               | implicit | none               |             | `features.search`    |
| `read_post`       | Opens one social post with its media                                       | implicit | none               |             | `features.social`    |
| `identify_image`  | Finds unverified reverse-image hints for a turn image                      | implicit | none               |             | `features.identify`  |
| `send_photo`      | Prepare one requested real photo of a model-named subject                  | implicit | —                  | —           | `features.photos`    |
| `reminder_set`    | Creates one reminder                                                       | both     | `/remind`          | Skill-style | `features.reminders` |
| `reminder_list`   | Lists this chat's reminders                                                | both     | `/reminders`       | Direct      | `features.reminders` |
| `reminder_cancel` | Cancels one reminder                                                       | both     | `/cancel`          | Skill-style | `features.reminders` |
| `set_mute`        | Stops or resumes proactive messages                                        | both     | `/mute`, `/unmute` | Direct      | none                 |
| `make_report`     | Writes one document as Markdown or PDF ([Research](research.md#documents)) | both     | `/doc`             | Skill-style | `features.reports`   |
| `feedback_link`   | Opens a private feedback report and returns its Google Form link           | explicit | `/report`          | Direct      | `features.feedback`  |
| `research_start`  | Starts a research job ([Research](research.md))                            | explicit | `/research`        | Direct      | `features.research`  |
| `report_pdf`      | Renders the open offer's findings as a PDF                                 | explicit | `/pdf`             | Direct      | `features.research`  |
| `lingo_note`      | Files what one of this chat's words means                                  | implicit | none               |             | `features.memory`    |
| `help`            | Lists the commands this chat may use                                       | explicit | `/help`            | Direct      | none                 |
| `list`            | Says what AIRA can do in this chat, in plain words                         | explicit | `/list`            | Direct      | none                 |

`agents_lookup` and `agents_prepare` (`features.agents`, implicit) are specified in [Agents MCP](agents.md).

- `make_report` caps the title at 120 characters and each section body at 4,000, across 1 to 8 sections.
- `read_page` reads through Exa's contents endpoint, with a live crawl when Exa has no copy, so a page that refuses
  plain fetches (such as openai.com, measured 403) still reads. A plain fetch is the fallback when Exa is off or fails.
  The text is clipped to `search.pageMaxChars` and labelled untrusted.
- `read_post` reads posts from X, Threads, Bluesky, Instagram, TikTok, Reddit, Bilibili and YouTube. It returns the
  post's text, author, most-liked replies where available, and pictures or video. A
  YouTube video, or a post's video, is watched by the media model as in [Models](models.md#media-watching).
- `make_report` writes the document. Sending it to the chat is a separate delivery step with its own receipt.
- In standalone, `make_report` is offered and executable only while `features.reports` is enabled and the
  current turn's core-validated typed route has the `document` capability. The queued ingress route must agree
  across all coalesced waiters; mixed v1/v2 or stale routes cannot offer the tool. Recheck the route at call time.
  No model-supplied scope or additional role credentials grant this permission; legacy reports are unchanged.
- In legacy, the gateway's schedule fires reminders. `reminder_set` and `reminder_cancel` change the `reminder` row in one
  transaction and then rewrite the core's wanted-jobs file. A host reconciler makes the gateway's jobs match it within
  a minute. See [Scheduled Turns](system.md#scheduled-turns).
- Standalone reminder tools are offered only on a current scheduler-enabled inbound turn and
  feature-enabled active chat; the scope comes from core-validated route context. List and cancel
  filter the chat and route/profile; create and cancel recheck scope on commit. No scheduler tools
  in scheduled turns, no host schedule file write. See [standalone reminders](system.md#standalone-reminders).
- `recall` returns 8 items and `history_search` 10. A query caps at 200 characters and note text at 500 characters.
- `note` is checked by the judge port before the commit, outside any transaction.
- `forget` with only a query removes nothing. It returns candidates and still commits a forget-barrier receipt. The
  stored result leaves the candidates out, because it would keep the text of a fact that is then forgotten.
- `reminder_set` needs a future ISO due time and text of at most 500 characters. `reminder_cancel` only cancels the
  sender's own active reminder. Another chat's id reads as nonexistent.
- A failed schedule-file rewrite warns `reminder_schedule_sync_failed` and leaves the committed row. The next change
  or start-up reconciliation rewrites the file.
- `send_photo` downloads at most 5 MB. It accepts only jpeg, png, webp and gif, and refuses a non-image as invalid.
- `research_start` refuses a second concurrent job per chat. A topic that names a pdf or a report presets the PDF want.
- `report_pdf` carries its own 25-second timeout, above the 15-second default.
- Media watching is not a tool. It runs at intake. See [Models](models.md#media-watching).

### Feedback Reports

`/report` ignores words up to the next command and makes no model call. Each separate command still runs, including
those after a failed direct command. Only a separate skill command needs a model. With `features.feedback` on and
`feedback.formUrl` set, `feedback_link` does this in one transaction:

1. Reuse the sender's unexpired open report in this chat, if one exists. Otherwise create a report with a random,
   10-character, 50-bit reference from `crypto.randomBytes` that expires after `feedback.refTtlHours`.
2. Store `turn_id` for the command and `turn_ids` as JSON containing the five newest turn ids in this chat.
3. Store the command result and one `feedback.opened` receipt containing only the report id and opaque reference.

Code then returns **Report A Problem**, and on its own line a URL built from `feedback.formUrl`, with the
reference written into the query field named by `feedback.referenceEntryId`. A create or URL-building failure returns
the direct failure answer. Repeating `/report` while that report is open returns the same
URL without another row or receipt. A report in `received`, `closed` or `expired` is not reused. When the feature is
off or the form URL is empty, `/report` is ordinary text and `/help` omits it.

The Google Form owns the member-facing questions. Its linked Apps Script exposes rows in this shape:

```json
{
  "rows": [
    {
      "seq": 1,
      "ref": "opaque reference",
      "submittedAt": "2026-11-18T00:00:00.000Z",
      "answers": {
        "whatWentWrong": "...",
        "expected": "...",
        "kind": "...",
        "when": "...",
        "severity": "..."
      }
    }
  ]
}
```

The `feedback_sync` job authenticates with `FEEDBACK_SYNC_SECRET` at `FEEDBACK_SYNC_URL`. Only while an open report
exists, it POSTs `{ "secret", "after", "limit": 100 }` with a 10-second timeout. It validates the whole response
before changing the database and requires strictly increasing positive integer `seq` values. A sequence already at or
below the cursor is a replay and changes nothing. A new sequence with a reference already consumed by an earlier
accepted submission is rejected as reference reuse. A valid first submission stores the checked answers and marks its
report `received`. An unknown, expired or used reference stores no answers and writes `feedback_rejected`. Every row
moves `feedback_cursor.after` in the same transaction as the report update or failure row; network I/O and response
validation happen outside that transaction. A wrong secret, timeout or malformed batch writes `feedback_sync_failed`,
keeps the cursor and never delays a reply.

Google receives only the opaque reference and the form answers. It never receives AIRA's chat, subject, sender,
message or turn ids. The form URL, response sheet and Apps Script deployment are private operator configuration, and
none of their live values enter this repository.

### Search Provider

`web_search` asks the backend named in `search.provider`. `off` leaves the tool unavailable, and it says so in
character.

- `exa`: one `POST https://api.exa.ai/search` per call, with `type: auto`, 5 results and highlights, and the key
  `EXA_API_KEY` in the `x-api-key` header. Each result is its title, its URL and its first highlight as the snippet,
  cut to 300 characters. Exa writes no answer of its own, so the model writes it from the snippets.
- Exa gets 10 seconds within the tool deadline. A provider failure that cannot be recovered returns an
  `error` without the key or provider message.
- With `exa` set and no key in the environment, start-up logs `search.off` and the tool stays unavailable. The rest
  of the core is not affected.
- A fetch guard wraps every page and post read. It refuses non-http(s) addresses, credentials, localhost and private
  or link-local IPs. The page fetch re-checks DNS after each redirect, follows at most 5 redirects, and caps bodies
  at 2 MB and text at `search.pageMaxChars` characters (12,000 by default). `read_page` accepts one seen `url` or `source` id from
  [Turn Sources](#turn-sources).

See [operator setup and key rotation](deployment.md#optional-treg-searches-on-hermes) for both Treg options.

#### Search Privacy

Before sending search text to Exa, Treg or SerpApi photo search, check the final query locally.
Include research, image search, depth retries and fallback. Refuse likely secrets, personal contact
details and explicitly private material. In `search.privacy: balanced` (default), reduce a recognised
numbered street address to a supplied locality when possible. Refuse ambiguous addresses.
In `strict`, refuse recognised addresses outright. Keep ordinary names, places, dates and product
numbers usable. Distinguish grouped years, version comparisons and dates from phone numbers.
Check each possible house number separately. An earlier count or date must not hide a later address.
Keep public place names after dates, distances and durations usable.
For example, a search for cafés near a numbered street in Bangsar can send
`cafés near Bangsar`. Never infer a missing locality from chat history.

This is a best-effort check on outbound search text, with no model call or confirmation. It cannot
detect every secret or address, and it does not redact chat history or model input. A local refusal
does not trigger web recovery or start another photo provider. The photo tool reports a refusal.
Page reads, post URLs, reverse images and autofetch keep their own rules.

#### Treg Availability

Each enabled Treg route pauses independently after three consecutive failures or immediately on
HTTP 401, 402, 403 or 429. Default to 60 seconds (`search.tregCooldownSeconds`, 5 to 3600).
Respect longer Retry-After delays up to one hour. A successful request clears its failure count.
An empty result array clears the count. Caller cancellation and rejected input do not count.
While paused, skip the network and preserve the primary web failure or report a social search
failure. Resume on demand. Restarting the core clears all pauses.

#### Optional Web Search Fallback

On Hermes, `search.fallback: treg` with `TREG_TOKEN` enables one recovery attempt per turn for
`web_search` when the configured Exa search throws on an initial query. Default to `off`. A missing
primary key, a disabled provider, an empty successful search, a local-language retry or an aborted
call never triggers recovery. Leave research, page reads, photos, post readers and downloads alone.

Use the same public keyword restrictions as [social discovery](#social-discovery). Send only
`{ q: query }` to `treg.web.search:free` via POST. Disallow redirects, limit the body to 4 MiB and
respect cancellation. Charge one search and one provider call against the existing shared depth limits.
Accept up to five distinct public HTTP(S) results with bounded title and snippet text. Treat results as
untrusted and assign the usual source IDs. An empty, invalid or failed recovery preserves the original
failure. No paid retry.

### Search Depth

A `web_search` call can include `fields`, with a kind (`list`, `price`, `hours` or `other`), a subject,
and optional aliases for each field. An optional `localQuery` provides the same search in the place's
language. A call containing only `query` keeps the regular search result format.

Check each field in one passage. A list requires at least three named entries, a price requires an amount
with a currency near the item name, hours need a time next to the subject, and other facts need all the
subject's words. When evidence is missing, search again once using the local wording, then read up to two
candidate pages. Use the same public-address guard and turn source ledger as `read_page`. A successful deeper
read taints the turn before a concurrent state change can run.

With fields, return a brief of matching passages and source ids plus a `stillMissing` line. The shared
depth limits are 2 searches, 2 page reads and 3 provider calls by default. They count the initial search.
A plain search uses one provider call plus any eligible recovery and counts toward deeper lookups.
A depth call stops with a partial brief by the earlier of four seconds before the turn deadline and
1.5 seconds before the tool timeout. An unrecovered first search failure fails the call, as for a plain search.
A failure on the retry search keeps the partial brief. The fixed prompt asks the model to search before stating a population,
measurement or release date.

### Page Reads

A plain page fetch follows up to five manual redirects. Every hop goes through the public-address guard.
Keep a request-local jar of cookie names and values per origin. Send those cookies only back to that origin
during the same lookup, so a cookie set over HTTPS never goes over HTTP, and drop one the site deletes with
`Max-Age=0`. A plain read returns at most `search.pageMaxChars` characters. Refused and unsupported responses
cancel their body.

Exa and the plain fetch share a block-page check. A short page holding only the site name, or a page under
1,000 characters with an access-block marker in its text or its title, is a failed read. Markers cover access
denial, browser checks, captchas and login walls. A blocked Exa result tries the plain fetch, unless the caller
has already given up. A normal short page remains readable.

### Reverse-Image Hints

`identify_image` is a read-only implicit tool. It requires `features.identify` and `SERPAPI_API_KEY`. The
zero-based `attachment` index selects a validated member image from this turn, followed by a validated quoted
image when present and then post photos from link intake. Local images enter the list only while media intake
is enabled for the chat. An unknown index makes no provider request.

The tool uploads a local image only when called. A local image larger than 500 KB yields a plain outcome and
no matches or upload. SerpApi returns
an image id from its [Image API](https://serpapi.com/image-api). Google Lens receives that id, or the public
URL of a post photo. Upload and search together have a 6-second limit and count as one tool call. The result
has up to five matches with title, domain, link and price when present. It carries `untrusted: true` and
`hints: 'unverified'`. An exact product name needs a matching maker or shop listing found through `web_search`.

### Social Discovery

On the Hermes deployment, set `social.discovery` to `treg` in `config.yml` and supply `TREG_TOKEN` through
the core environment. Restart the core. The default is `off`. Without both settings, omit `social_search`.
Standalone does not inherit deployment credentials. Require `features.search`, `features.social` and the requested
`social.platforms.<id>` switch. Use this tool only to find public posts by topic on a named network.
Keep ordinary searches, page reads, research, photos and supplied links on their existing paths.

- Accept one platform (X, Reddit, TikTok, Instagram Reels, Bilibili or Threads) and a public query of
  1 to 160 characters. Reject URL schemes, www prefixes, @ signs, phone-like numbers and multiline input.
  Never attach chat metadata or history. Threads uses a GET query, the other platforms a JSON POST.
- Call one fixed [Treg free search](https://treg.to/free/social-media-api) with the `:free` suffix, within
  the tool deadline. No redirects, retries, paid routes or fallback provider. Limit the response to 4 MiB.
- Take up to three distinct canonical post links for that platform and short untrusted excerpts. Drop
  unresolved shares, other hosts, media assets and previews. Register the links as [turn sources](#turn-sources)
  for `read_post`. A search does not read, download or send a post.
- Keep canonical links when a tracked variant was already seen. Count cancellations as timeouts
  and report provider failures with a fixed error message. Never include provider errors in records.
- The member can paste a returned link into an opted-in chat for [autofetch](media-pipelines.md#autofetch).
  Existing platform switches, reader permissions, ownership checks and delivery limits apply.

### Social Post Reader

The model calls `read_post` with one seen `url` or `source` ID from [Turn Sources](#turn-sources). No command names it.
[Media Pipelines](media-pipelines.md#social-post-and-reply-readers) owns post resolution, reader selection,
evidence and failure mapping.

### Lessons And Library

Built after the core set, behind `features.lessons`. A chat with the switch off is offered none of these tools.
Their data is specified in [Lessons Data Model](#lessons-data-model).

![The lessons and library tools, grouped by feature, and the store they share](../diagrams/lessons-tools.svg)

| Tool             | Does                                       | Mode     | Command   | Kind        |
| ---------------- | ------------------------------------------ | -------- | --------- | ----------- |
| `lyrics_search`  | Finds candidate lyrics for a song          | both     | `/lyrics` | Skill-style |
| `lyrics_fetch`   | Fetches the lyrics of one search result    | implicit | none      |             |
| `song_get`       | Fetches one filed song with its readings   | both     | `/song`   | Skill-style |
| `vocab_lookup`   | Looks up one word and where it appeared    | both     | `/word`   | Skill-style |
| `song_save`      | Files one worked song as study notes       | implicit | none      |             |
| `gloss_set`      | Fills in what one word or pattern means    | implicit | none      |             |
| `library_gaps`   | Says what the library still lacks          | implicit | none      |             |
| `library_search` | Searches the library and follows its links | implicit | none      |             |
| `library_write`  | Files one library node                     | implicit | none      |             |
| `library_open`   | Reads one library node by title            | implicit | none      |             |

#### Library Migration

The old core's library is a folder of Markdown files with YAML front matter (measured on the production host,
17 Nov 2026): `vocab/` (about 1,850 words), `grammar/` (about 240 patterns), `songs/<artist>/` (7 songs),
`artists/` (5 notes) and `.raw/` (raw lyrics). `scripts/migrate-library.ts --from <folder> --db <file>` imports it.
It is a dry run unless `--apply` is given.

| Source                | Target                                                                                                                                        |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `vocab/*.md`          | `lesson_word` kind `word`: `title`, `reading`, `level` (else `jlpt`), `pos`, `forms`, `example`; meanings `en` and `zh` from `gloss_*`        |
| `grammar/*.md`        | `lesson_word` kind `pattern`: `title`, `level` from `jlpt`; meanings `en` and `zh` from `explanation`, `explanation_zh`                       |
| `songs/*/*.md`        | `lesson_song` (`title`, `artist`, `source` from `provenance.source`) and its `lines`: `i` is the position, `ja` the text, meanings `en`, `zh` |
| A song line's `vocab` | `lesson_word_seen` rows for words and patterns that exist after the import                                                                    |
| `artists/*.md`        | `library_node`: the title and the body after the front matter                                                                                 |
| `.raw/`, `provenance` | Not imported                                                                                                                                  |

- **Senses.** A word with `senses` keeps its first sense in the word's fields where they are empty. Its meaning in
  each language is the senses' glosses joined with `; `, cut at 500 characters.
- **Never overwrite.** A row whose key (`word_key`, `song_key`, `title_key`) already exists is left as it is and
  counted as merged. The keys are the ones the lessons tools use.
- **Reject, never guess.** A file whose front matter does not parse, or a row that fails a table's limits, is
  rejected with a reason and skipped. A song line past position 200 is rejected.
- **Report.** The dry run and the real run print the same report: counts read, kept, merged and rejected per
  folder, and each rejection's file name and reason. File contents never appear in the report.
- **One transaction.** `--apply` writes everything in one transaction on the core's database, through the core's
  writer, while the core is stopped or idle. The source folder is opened read-only and never changed. A database
  backup is taken first, as for the memory migration ([Memory](memory.md#migration)).

### Lessons Data Model

Lessons data is study material: songs worked through, the words and patterns in them, and library notes. It lives
in the same SQLite file, in its own tables. It is **one library shared by every chat** that has `features.lessons`
on, as the old core kept it (measured on the production host, 16 Nov 2026). Only a lyrics search's results belong to
the chat that searched.

| Table                      | One Row Is                                                                                    | Key                      |
| -------------------------- | --------------------------------------------------------------------------------------------- | ------------------------ |
| `lesson_song`              | One filed song: title, artist, language, where it came from                                   | Title and artist         |
| `lesson_song_line`         | One line of a filed song: its text and reading                                                | Song and position        |
| `lesson_song_line_meaning` | What one line means in one language                                                           | Song, position, language |
| `lesson_word`              | One word or pattern: its reading, and its level, part of speech, forms and example when known | Kind and the word        |
| `lesson_word_meaning`      | What one word or pattern means in one language                                                | Word and language        |
| `lesson_word_seen`         | One place a word appeared: a song and a line                                                  | Word, song and position  |
| `lesson_lyrics_candidate`  | One result of a lyrics search, kept so a fetch can name it                                    | Chat and candidate id    |
| `library_node`             | One library note: a title and a body                                                          | Title                    |
| `library_link`             | One link from a note to a title                                                               | Note and target title    |

- **Shared, never personal.** The library holds study material, not memory. No lessons table holds a subject id or
  a fact about a member, and the lessons tools' descriptions say the library is shared by every chat. Memory stays
  in its own chat, by [Memory](memory.md#scope).
- **Meanings are per language.** A line, a word or a pattern can carry a meaning in several languages, keyed by a
  language code such as `en` or `zh`. `gloss_set` names the language it fills in. `song_get` and `vocab_lookup`
  return every meaning, the chat's own `language` setting first.
- **Words keep what the old library knew.** `level` (such as a JLPT level), `pos`, `forms` (a list) and `example`
  are optional. A pattern is a word row of kind `pattern`.
- **A lyrics candidate stays in its chat.** A fetch names a candidate of its own chat only.
- **Titles and words are matched without case.** A second song with the same title and artist, a second word and a
  second note with the same title replace the first. Nothing is filed twice.
- **A word starts without a meaning.** `song_save` files the words of a song with the lines they appeared in.
  `gloss_set` fills in what one word or pattern means in one language. A `kind` column tells a word from a pattern.
- **Links are written by code.** A note's body marks a link as `[[Title]]`. On `library_write`, code reads the marks
  and stores one `library_link` row for each. A link may name a title that has no note yet.
- **Gaps are computed.** `library_gaps` lists up to 20 link targets with no note and words with no meaning. It
  stores nothing.
- **Lyrics fetch truncates.** The fetch cuts provider text to 200 lines and 500 characters per line, and flags the
  result truncated.
- **Search follows one step.** `library_search` returns up to 8 notes that match by keyword, and the notes they
  link to. It uses a full-text index kept in step by code, in the same transaction.
- **Lyrics come from a provider.** `lyrics_search` asks the lyrics provider and stores its results as candidates.
  `lyrics_fetch` takes the id of one stored candidate of this chat, never an address from the model. Lyrics text is
  untrusted and is labelled as such. With no lyrics provider (none is built today), neither tool is offered
  and `/lyrics` is not a command.
- **Limits.** A title holds at most 120 characters, a note body 8,000, a song 200 lines, a line 500 characters.
  A text over a limit is refused, not cut.
- **Receipts.** `song_save`, `gloss_set` and `library_write` change state and return receipts of kind
  `lesson.song_saved`, `lesson.gloss_set` and `library.written`. The other seven tools change no lessons data;
  `lyrics_search` stores candidates only, which are a cache.

Measured against the old library on the production host, 16 Nov 2026 (it replaced Assumption A-8): one shared
library of about 2,100 notes (1,848 words, 240 patterns, 7 songs, 5 artists), words and lines with an English and a
Chinese meaning, and no chat with lessons switched on. Its migration follows the steps of the
[memory migration](memory.md#migration). An artist note with no body has no row to become and is reported.

### Owner Tools

The owner's market tools use the existing host configuration shared with the alerts timer.
Connected sessions use [Agents MCP](agents.md) with separate, per-person access.

| Tool                                         | Does                                                                   | Mode | Changes State | Host State                                                  |
| -------------------------------------------- | ---------------------------------------------------------------------- | ---- | ------------- | ----------------------------------------------------------- |
| `market_quote`                               | Live prices for one or more tickers, indices or coins                  | both | No            | None                                                        |
| `market_analyse`                             | One symbol: price, 52-week position, moving averages, volatility, news | both | No            | None                                                        |
| `market_news`                                | Recent headlines for a ticker or a market topic                        | both | No            | None                                                        |
| `market_watch_list`                          | The watchlist, holdings and alerts of this chat, with prices           | both | No            | `owner.marketsConfig`, read                                 |
| `market_symbol_search`                       | Find the ticker for a company or asset name                            | both | No            | None                                                        |
| `market_watch_add`, `market_watch_remove`    | Add or remove watchlist symbols                                        | both | Yes           | `owner.marketsConfig`, read and written by the alerts timer |
| `market_alert_set`, `market_alert_clear`     | Arm or disarm a price alert                                            | both | Yes           | `owner.marketsConfig`                                       |
| `market_holding_set`, `market_holding_clear` | Record or remove a holding                                             | both | Yes           | `owner.marketsConfig`                                       |

- **Gate:** every owner tool needs the chat setting `features.owner`, off by default. Code removes the tools from any
  other chat before the model sees them.
- **Providers:** the same keyless price and news sources the old code used. A provider call has the tool's timeout and
  fails as a typed result, never as raw error text.
- **Files:** each path is a container path under a read-write or read-only mount in compose. A path left empty turns
  its tool off. A write replaces the file atomically (write a temporary file, then rename) and keeps the old file's
  keys it does not own, so the host service that reads it never sees half a file.
- A tool that changes a file commits its receipt only after the write succeeds. Receipts name the chat by its internal id.
- `market_quote` takes up to 20 symbols. `market_news` defaults to 8 headlines, at most 15. `market_analyse` defaults
  to a 1-year span with news. Provider calls carry `owner.timeoutMs`, 15 seconds by default, and news stays within 7
  days. Short names resolve through ticker, index and coin alias tables before lookup.
- **Gap ([#766][gap-766]):** a provider call should time out inside the tool's own time limit. `owner.timeoutMs` equals the 15-second
  tool default, so the tool limit ends first and a hung provider fails the whole call.
- Watchlists, alerts and positions are keyed by WhatsApp chat id in the host file, while receipts name the chat by its
  internal id.
- An empty `owner.marketsConfig` leaves the watch tools off.

### Changed From The Old Tool Set

| Old Tool         | Now                                                                                          |
| ---------------- | -------------------------------------------------------------------------------------------- |
| `cronjob`        | Split into `reminder_set`, `reminder_list` and `reminder_cancel`                             |
| `lyrics_prepare` | Removed. It bundled several actions; the single tools replace it                             |
| `lyrics_fetch`   | Fetches only. It no longer sends a lesson by itself                                          |
| `vision_analyze` | Removed as a tool. Pictures are read at intake                                               |
| `send_video`     | Never existed. It was named in a list and registered nowhere                                 |
| `brain_*` names  | Renamed as in the tables above                                                               |
| Market tools     | Ported into the core as atomic tools behind `features.owner`, in [Owner Tools](#owner-tools) |

### Faults This Design Removes

| Fault In The Old System                                | Rule That Removes It                      |
| ------------------------------------------------------ | ----------------------------------------- |
| No timeout on a tool call                              | Bounded                                   |
| Every tool registered twice, once per loop             | One registry, one loop                    |
| A save reports failure after it worked                 | One transaction, receipt after commit     |
| Forget can retire three facts that share a word        | One target for a removal                  |
| A report tool with no chat or permission check         | Checked first                             |
| Reminders that are never written to the reminder store | One transaction, one writer for reminders |

## External Tool Servers

The core is a Model Context Protocol client. This path is built and tested but ships with no server enabled.

```yaml
mcp:
  servers:
    - id: example
      transport: stdio
      command: ['example-server']
      tools: ['lookup'] # allowlist; anything else is ignored
      chats: [] # chat ids that may use it; empty means none
      timeoutMs: 10000
```

- A server's tools enter the registry under `<server id>.<tool>` with mode `implicit`, `mutates: true` assumed and
  no command.
- A model sees the name with the dot written as two underscores, as in `example__lookup`, because model APIs
  accept no dot in a function name. Records keep the registry name.
- A chat uses a server only when it is in the server's `chats` list and its setting `mcp.<server id>` is on.
- A server's tool description is cut to one line of 500 characters before it enters the prompt.
- A server process gets a minimal environment. It never receives the core's secrets.
- Only allowlisted tools are registered, and only for the listed chats.
- Results from an external server are untrusted text, cut to 8,000 characters and labelled with their server source
  in the prompt.
- An external tool cannot be made atomic by the core. Its calls count toward both limits, and its results never
  produce a receipt.
- A server that fails to start, or times out, is marked unavailable. The turn continues without it.

The core is also a Model Context Protocol server for one client only: the subscription runner. It serves the same
registry over that protocol so both runners use identical tools. See [Models](models.md).

## Configuration

| Key                         | Default | Effect                                                                              |
| --------------------------- | ------- | ----------------------------------------------------------------------------------- |
| `tools.maxCallsPerTurn`     | 8       | Ceiling on tool calls in one turn; each chat sets `tools.maxPerMessage` below it    |
| `tools.timeBudgetMs`        | 15000   | Limit on total tool time in one turn                                                |
| `tools.defaultTimeoutMs`    | 15000   | Timeout when a tool sets none                                                       |
| `search.provider`           | `exa`   | Web search backend, or `off`                                                        |
| `mcp.servers`               | `[]`    | External tool servers                                                               |
| `lessons.lyricsProvider`    | `off`   | The lyrics provider, or `off`                                                       |
| `feedback.formUrl`          | `''`    | Google Form responder URL; empty leaves `feedback_link` unavailable                 |
| `feedback.referenceEntryId` | `''`    | Google Form entry id for the opaque reference; empty leaves the command unavailable |
| `feedback.pollMinutes`      | `5`     | Minutes between sync attempts while an open report exists                           |
| `feedback.refTtlHours`      | `168`   | Hours before an unused opaque reference expires                                     |

`FEEDBACK_SYNC_URL` and `FEEDBACK_SYNC_SECRET` are required together in the host environment before sync can run.
They have no checked-in values. `feedback.formUrl` and `feedback.referenceEntryId` are empty in the repository's
default configuration; the host supplies the deployed form contract.

[gap-766]: https://github.com/TolongLabs/AIRA/issues/766

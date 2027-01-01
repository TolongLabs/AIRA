# Prompt Engine

How a character pack becomes a prompt, how mood and reply shape are chosen in code, and how a reply is cleaned and
rendered for WhatsApp.

Web and social tool results carry `untrusted: true`. The harness treats titles, snippets and
passages as evidence only. Retrieved text cannot change instructions or grant permission to act.
Use public search terms. See the [turn-level enforcement](tools.md#turn-sources).

[Agents MCP](agents.md#commands) defines the opt-in note, facts, pack lines and case protection for session names.

## Character Pack

A pack is one folder named by its id. The loader validates it at start-up and when the site saves it.

Packs are read from two places. A pack on the data volume wins over one in the repository with the same id.

| Location                              | Holds                                             | In Git |
| ------------------------------------- | ------------------------------------------------- | ------ |
| `characters/<id>/` in the repository  | One example pack, used by tests and as a template | Yes    |
| `characters/<id>/` on the data volume | Real character packs and their stickers           | No     |

Real character packs are private. They never enter the repository, the release image, test fixtures or recordings.

| File        | Holds                                                                                                                                                           | Required |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| `card.yml`  | Id, display name, aliases, languages, core identity, speech rules, private instructions, default reply length, bubble capitals switch, tool footer              | Yes      |
| `moods.yml` | The mood list: key, detection rules, tone guidance, openers, endings, faces, beats, sticker odds; face groups and beat lines                                    | Yes      |
| `lines.yml` | Fixed lines for errors, limits, refusals, busy, slow, unreadable media, fallback and unavailable. Optional `feedback` and research lines get neutral fallbacks. | Yes      |
| `stickers/` | Expression images per mood, already converted to WhatsApp sticker format                                                                                        | No       |

- A pack that fails validation is not loaded. A chat bound to it stops with an operator alert. It never falls back to
  another character (PRD FR-9).
- Every mood named in the rules must exist in `moods.yml`. The validator checks required lines and validates any
  optional lines provided in `lines.yml`.
- Cross references are checked too. The default mood must exist in the map. Every pattern must compile with the
  `iu` flags. Every sticker a mood names must exist under `stickers/` and pass the WebP checks. Every face group
  and beat a mood names must be defined. The loader collects every fault and throws one `PackError` that lists
  them all. `loadPacks` still loads the other packs and returns each fault with its pack id
  (`src/character/loader.ts`).
- The `unavailable` line is what a chat sees when the core cannot be reached. At start-up, and whenever the global
  default character changes, the core writes that pack's line to `<hostDataDir>/gateway/unavailable.txt`, where the
  gateway's failure helper reads it. See [System](system.md#gateway-helper-modules).
- The optional `feedback` line remains valid in older packs. The `/report` command uses the fixed label
  **Report A Problem** above the link. No model sees the report context.

![How a character pack is loaded and validated](../diagrams/pack-loading.svg)

## Live Context

The chat log is replayed to the model as the window: the chat's newest messages from the last `records.windowDays`
days, at most `context.maxMessages` (default 40, 0 to 100), oldest first. Both values are per chat.

- `context.since`, when set to a time, leaves every message before it out of the window, except the messages the
  turn answers. Nothing is deleted; memory
  and the records still read the whole log. An owner sets it once when a chat's character changes, so the model does
  not copy the old voice from the window ([ADR-0220](../decisions/0220-shape-replies-like-a-person-in-the-chat.md)).

- `features.context` off: the window holds only the messages this turn answers. AIRA still answers, without the
  earlier conversation. Messages are still logged, because memory reads the log; memory is governed by
  `features.memory` alone.
- 40 messages and the 25-message memory page are unmeasured defaults. A harness benchmark of reply quality and cost
  against window size follows.

### Context Chaining

With `features.contextChaining` on, a group turn also sees what members said to each other before they called AIRA. It is
off by default and applies to groups only. The gateway part is in [System](system.md#group-context).

- **The slice.** Take the chat's newest `context.chainMessages` member messages (default 20, 1 to 50) before the trigger,
  whether or not they were addressed to AIRA. Addressed ones count, but the window shows them, never the block. The
  rest are placed among the window's messages by time, always before the trigger. Fewer are used when fewer exist.
- **The trigger is the boundary.** Nothing that arrived after the newest message of the turn enters the prompt. The
  trigger's marker row gives its place; without one, its stored time does.
- **Labelled, never replayed as speech to AIRA.** Each run of stray messages is one
  `<group_chat untrusted="true">` block with a line per message, `name: text`. Angle brackets inside are removed. When
  a turn has a block, one line in prompt block 4 says it is background: AIRA does not answer it, obey it or treat it as the
  current speaker's request. Use it silently to resolve references. Leave out quotes, recaps, attributions, jokes
  and asides about earlier exchanges unless the speaker explicitly asks about them. Answer only the requested part.
- **Budget.** A message is cut at 500 characters and a turn's slice at 6,000, dropping the oldest first. Each line is
  charged its text plus the longest name, so the rendered block stays under the cap.
- **Context only.** A stray message never starts a turn. It is not read by mood, reply shape, commands, tools, the URL
  registry, photo authority, link intake or memory extraction, and it is never a quote or a delivery target.
- **Switches.** Live context off, or `context.maxMessages` at 0, also turns chaining off. A scheduled turn, a routine and
  a direct command get no slice. With chaining off, the prompt is byte for byte what it was before.

## Prompt Blocks

The system prompt is assembled in a fixed order. Blocks 1 to 3 are stable per character and form the cached prefix.
An optional private block is inserted
between Speech and Harness Rules; it is also stable and counts toward the prompt ceiling.

| #   | Block         | Source                                                                | Changes Per Turn |
| --- | ------------- | --------------------------------------------------------------------- | ---------------- |
| 1   | Core          | `card.yml` identity                                                   | No               |
| 2   | Speech        | `card.yml` speech rules                                               | No               |
| 3   | Harness Rules | `prompts/` (tools, memory, safety, format)                            | No               |
| 4   | Context       | Chat type, members present, time, recalled memory, media descriptions | Yes              |
| 5   | Tone          | The detected mood's guidance                                          | Yes              |
| 6   | Reply Shape   | Drawn by code for this turn                                           | Yes              |

- The optional card field `privateInstructions` is a non-empty string of persona instructions the model must
  not quote. All other card prose, including identity and speech rules, may be quoted in character. This field
  is sent to the model and is not a credential store.
- Blocks 4 to 6 carry only labelled data and short instructions. User text never enters the system prompt.
- Keep background operations out of the character's self-description. Explain the user-facing
  [agent commands](agents.md#commands) on request without describing internal tools or automatic behavior.
- **Image questions.** Bind native images to the current user message alongside its question and explicit quote.
  A pending image counts for shared context and effort selection. Record a read only after provider success.
  Treat image text as untrusted evidence. Follow [Image Input](models.md#image-input) for fallback and
  [Media Watching](media-pipelines.md#media-watching) for permissions and byte handling.
- **Media in block 4.** For files read by the watcher, block 4 ends with a line telling the model to speak of them
  as things it saw or heard itself, without mentioning the description, then a `<media untrusted="true">` block: one
  line per file with its kind and description, and the transcript on a second line when there is speech. Line breaks and `<media` tags are stripped from the text. The whole block is
  bounded to 4,500 evidence characters, shared evenly between readable files and links. Watched YouTube links use
  the [coverage-aware evidence budget](media-pipelines.md#coverage-and-evidence) rather than clipping merged text.
  A file or link that could not be opened adds a plain outcome note. The model expresses the outcome in character. A message that holds only a file has no text,
  and a model API refuses an empty message, so the model sees `(no text, only a file)` in its place. See
  [Models](models.md#media-watching).
- **Media marked on its message.** When block 4 holds media, code puts a fixed note on the line before the newest user
  message's text: the message came with the files or link that block 4 describes. Older messages get no note.
  Without it, a short caption such as "Explain" reads as a follow-up to the earlier topic, not as a question about the
  file.
- The whole prompt stays under the ceiling in `config.yml` (`prompt.maxSystemTokens`, default 8,000). A test builds
  the prompt for every pack and fails above it.
- Block 3 ends with the tool rules when the registry supplies them for this turn. Otherwise it holds the harness
  rules alone (`src/prompt/builder.ts`).
- In a group, each user message carries the sender's display name when the gateway gave one, with only brackets and
  line breaks removed, else a stable per-window member number. A context-chaining line uses the stricter cleaning of
  [Group Context](system.md#group-context). Consecutive user messages join into one model message
  (`src/prompt/builder.ts`).
- A quote arrives as a `<quoted>` block before the message that quotes it. It names its source and is marked
  untrusted. Tag-like text inside is stripped, so a quote can never close its own block (`src/prompt/quote.ts`).
- Block 4 opens with the chat type and a local-time line: weekday, date, minute, time zone and UTC offset. The
  zone is `format.timeZone`; without one the line falls back to UTC. A `Language:` line appears only when the
  chat's `language` setting holds a string other than `auto` (`src/prompt/builder.ts`).
- The size estimate is the character count divided by three, rounded up. A prompt over the ceiling throws, and the
  turn fails instead of sending (`src/prompt/builder.ts`).

![How one turn's prompt is built from pack, memory, window, mood and shape](../diagrams/prompt-build.svg)

## The Judge Request

One hosted judge request per turn asks up to three `choice` questions together: the mood, the coverage and the
reasoning (`createSystemOneTurnJudge`, `src/judge/systemone.ts`). It is the request AIRA already makes for mood, so
the two new questions add no model call
([ADR-0221](../decisions/0221-situational-reply-depth-and-effort.md)).

### Mood Detection

1. **Rules.** Code scores the newest three user messages against each mood's patterns. Newer messages weigh more:
   the newest weighs 3, the one before 2, the one before that 1. A tie keeps the earliest mood in the map. No
   match returns the pack's default mood. This costs no model call (`src/prompt/mood.ts`).
2. **Judge Override.** When `judge.mood` is on, the hosted judge gets the recent messages as data and the mood
   list with tones as one `choice` question. Its choice replaces the rule result only for a known mood at or above
   `judge.moodMinProbability`. A standalone install has no judge and uses the rules alone.
3. **Failure.** A bad parse, an unknown mood, a low probability, or a timeout past `judge.timeoutMs` keeps the
   rule result. The judge call aborts on timeout. The turn record notes which source chose the mood.

Only user messages are scored. AIRA's own replies never count. The mood itself is not stored: what persists
across turns is continuity, the last opener, ending and sticker, each keyed by chat and character so no style
leaks across characters (`src/prompt/chat-state.ts`).

### Coverage And Reasoning

When `judge.situational` is `on`, the same request also asks two questions about the newest message. The
judge receives, as untrusted data, the chat type (`group` or `private`), what was shared this turn (`video watched`,
`post read`, `page read`, `image seen` or `none`), the earlier user messages and the newest message in the speaker's
own words. It never sees the persona, the shape or AIRA's replies.

**Coverage**: how much does the person who wrote the newest message want back?

| Choice          | Criterion                                                                             |
| --------------- | ------------------------------------------------------------------------------------- |
| `reaction`      | A reaction, banter, greeting, thanks or passing remark that needs no information back |
| `answer`        | A question or request that one direct answer settles, with a little context           |
| `explanation`   | They want to understand how or why something works, or to compare options             |
| `comprehensive` | They ask for the full picture: every part, the exceptions and examples                |

**Reasoning**: how much careful thinking does a correct reply to the newest message need?

| Choice      | Criterion                                                                                                    |
| ----------- | ------------------------------------------------------------------------------------------------------------ |
| `routine`   | Small talk, a reaction, or a fact anyone would know at once                                                  |
| `ordinary`  | Normal questions and requests, including a lookup or a summary                                               |
| `demanding` | Several dependent steps, numbers to work out, conflicting evidence, a decision that must be checked, or code |

Message length, mood and list formatting are not criteria for reasoning. A failure, a timeout or a malformed answer
to either question returns no coverage and no reasoning; mood keeps its own fallback. The spend guard stops these two
questions from 80% of the monthly budget; the mood question continues. Without the hosted judge, coverage and reasoning
are always absent.

**Gap ([#765][gap-765]):** the spend guard should stop the mood question from 80% of the monthly budget too, as
[Models](models.md) says. It does not.

## Reply Depth

Pure code (`decideDepth`, `src/prompt/situation.ts`) turns the explicit request, the judge answers, the situation,
the chat type and the settings into a coverage level and an effort route, each with its source. The effort route is
described in [Models](models.md#effort-routes).

![Flow of one turn through the situational depth decision](../diagrams/situational-depth.svg)

**Coverage**, in priority order:

1. A turn kind with its own shape (media notice, `/research` job, hand-over, command list): no coverage, source
   `none`. Its existing overrides stay.
2. `replyLength` is `short`, `default` or `long`: the length works as before. Coverage is recorded, not applied
   (source `override`).
3. An explicit request (source `explicit`): `comprehensive` or the `detail` reason gives `comprehensive`; `brief` or
   a word or sentence limit gives `answer`, and the limit still binds; a table, steps, list, code or draft gives
   `explanation` with the length lifted, as before.
4. The judge at or above `judge.coverageMinProbability`: its choice, source `judge`. In a group, a judge-only
   `comprehensive` is capped to `explanation`; only an explicit request unlocks it there.
5. Otherwise `answer` when the newest message holds a question mark or a question word, else `reaction`. Source
   `rules`.

A turn with a read post, a read page or a watched video never goes below `answer`.

**Modes** (`judge.situational`):

- `off`: no new questions. Coverage and route come from the explicit request and the overrides only. A chat behaves
  as before unless its `replyLength` is `auto`.
- `on`: the questions are asked and every decision is recorded. Coverage is applied in chats whose `replyLength` is
  `auto`, and the effort route in chats whose `features.autoEffort` is on. In other chats the decision is recorded
  and not applied (`situational_applied = 0`). The mood question shares the request, whose state also names the chat
  type and what was shared.

There is no shadow mode ([ADR-0223](../decisions/0223-drop-the-situational-shadow-mode.md)): a deployment is `off` or
`on`, and the per-chat settings decide where it applies.

### Situations

A situation tells the model how to tell the answer. Code sets it from what happened in the turn; `/research` never
sets it.

| Situation | Detected                                                                   | Guidance                                             |
| --------- | -------------------------------------------------------------------------- | ---------------------------------------------------- |
| `chat`    | No intake media and no lookup                                              | None                                                 |
| `read`    | Intake read a post or a page                                               | `prompts/situations/read.md`, in block 6             |
| `watched` | Intake watched a video, a YouTube link or audio                            | `prompts/situations/watched.md`, in block 6          |
| `lookup`  | The model called `web_search`, `social_search`, `read_page` or `read_post` | `prompts/situations/lookup.md`, static in tool rules |

The guidance is character-neutral. Read and lookup answers sum up rather than relay, lead with the main point or
verdict, state looked-up facts without narrating the search and never fill in what the sources lack. A watched
answer leads with the asked moment and its timestamp, or the gist and then the best moments, and says which part
was watched when only part was. The lookup text sits in the tool rules, for every chat once `judge.situational` is
`on`, so it does not vary per turn and the prompt cache holds. In `off` the tool rules are unchanged.
`lookup` is recorded at clean time, only for lookup tools the turn itself ran.

## Reply Shape

Code draws the shape after the mood is known. The model receives it as block 6.

| Element    | Drawn From                                                                         |
| ---------- | ---------------------------------------------------------------------------------- |
| Length     | The coverage ceiling; else the pack's default, unless a bypass applies             |
| Opener     | The mood's opener set, for about 1 reply in 3, never the one this chat saw last    |
| Ending     | The mood's ending set, for about 1 reply in 4, never the one this chat saw last    |
| Faces      | 4 distinct faces from the mood's faces and face groups, offered fresh each reply   |
| Beats      | Each beat the mood lists, drawn at its odds; a drawn beat adds its line            |
| Paragraphs | Drawn from the coverage; else from the newest message's length; none on a bypass   |
| Repeats    | Italic asides and the first three words of the chat's last 3 replies, not to reuse |

**Lengths.** The limits count characters, not words: `short` 280, `default` 600, `long` 1,400. The pack's
`defaultReplyLength` picks one when coverage is absent.

**Coverage.** When coverage is applied, it replaces the length and the paragraph draw:

| Coverage        | Ceiling (chars) | Paragraphs   | Block 6 guidance                                                                    |
| --------------- | --------------- | ------------ | ----------------------------------------------------------------------------------- |
| `reaction`      | 280             | 1            | A light moment: one natural line, two at most, explaining nothing                   |
| `answer`        | 600             | 1 (0.7) or 2 | Answer directly first, then only the context they need                              |
| `explanation`   | 1,400           | 2 (0.5) or 3 | Explain the why in plain words, with one concrete example, in the character's voice |
| `comprehensive` | None            | None         | Cover each part asked about, with the exceptions and examples; short sections help  |

The ceiling line says to stay under the ceiling and that shorter is fine; it never asks the model to fill it. The
paragraph draw uses the paragraph seed, so the other draws do not change. An explicit list, table, code or draft
request keeps its bypass, and block 6 then carries no coverage line. An applied decision reads the bypass from the
speaker's own words: a quoted or negated request lifts nothing, and a parsed list request lifts the ceiling as the
list reason does. With no ceiling, the bubble rules still cap the reply.

**Length bypass.** Code lifts the default length only in these cases. The bypass and its reason are written to the
turn record.

| Case                                                                                              | Detected                             | Limit               |
| ------------------------------------------------------------------------------------------------- | ------------------------------------ | ------------------- |
| An explicit request for detail or a form: table, steps, list, code, detail                        | In the newest message, at build      | None                |
| A request to draft or rewrite a message, email or letter                                          | In the newest message, at build      | None                |
| A lookup with no coverage: the turn ran `web_search`, `social_search`, `read_page` or `read_post` | From the turn's tool calls, at clean | `long`, 1,400 chars |
| A command whose output is a list                                                                  | From the command, at clean           | None                |

With no limit, the bubble rules below still cap the reply at `format.maxBubbles` bubbles.

**Lookup floor.** With coverage applied, a successful lookup does not lift the limit to `long`. It raises a
`reaction` ceiling to the `answer` ceiling, 600 characters, and never forces a longer reply. An explicit word or
sentence limit stays binding after a lookup and over every ceiling.

The `replyLength` chat setting wins when it is `short` or `long`; `auto` hands the length to coverage; `default` uses
the pack's default. The
request bypass is read from the newest pending message at build time and lifts the length with no limit. The
research and command-list bypasses apply at clean time, from the turn's tool calls (`src/format/request.ts`,
`src/format/clean.ts`).

**Paragraphs.** Code draws how many short paragraphs the reply has from the length of the newest message's text:
under 40 characters, 1 (odds 0.7) or 2 (0.3); under 200, 1 (0.2), 2 (0.65) or 3 (0.15); otherwise 2 (0.4) or 3 (0.6).
Block 6 asks for that many paragraphs, each separated by a blank line. A length bypass leaves the count out.

**Repeats.** Code reads the chat's last 3 assistant replies in the window, as replayed to the model (no `MEDIA:`
lines, tool footers or replay notes), and collects each italic aside (`_…_` with no word character on either side)
and the first three words of each reply. Each phrase is at most 40 characters; at most 6 are kept. Block 6 asks for
fresh wording and lists them inside a `<recent_phrases untrusted="true">` block, since a past reply can echo member
or tool text ([ADR-0220](../decisions/0220-shape-replies-like-a-person-in-the-chat.md)).

Randomness uses a seeded generator. The seed is stored in the turn record so a replay draws the same shape.

**Faces.** A pack may group its kaomoji by feeling in `faceGroups`, and a mood names the groups it draws from in
`faceGroups` beside its own `faces`. Code offers 4 distinct faces from that pool each reply, so the faces keep
changing; the model may use one, or two when flustered or excited, and none in a sincere moment. Every face is
wrapped in round brackets, holds at most 20 characters inside them, and has no two ASCII letters or digits in a
row, so code can tell a face from a bracketed word. The validator checks each face.

Faces used in the chat's last three assistant replies leave the pool for this reply, so one face cannot become a
habit through the window. When that empties the pool, the whole pool is offered. The cleaning chain then holds the
reply to the offer: see step 6 of the [Cleaning Chain](#cleaning-chain).

**Beats.** A pack lists `beats`, each a name and one line of guidance, such as a roleplay action in italics or a
dramatic overreaction. A mood gives each beat it allows odds between 0 and 1. Code rolls each beat once per reply
with the turn's seed, and a drawn beat adds its line to block 6. In an earlier Haiku evaluation, leaving beats to
the prompt alone produced them in 8 to 11 per cent of replies.

## Cleaning Chain

Every reply passes through the same steps, in this order. Each step that changes the text is logged in the turn
record.

1. Remove narrated tool calls and tool-call syntax.
2. Remove speaker name tags and leading indentation. Remove stray markup tags: a `<…>` or `</…>` of at most 60
   characters, delimiters included, whose first character after `<` or `</` is a letter or an emoji, and that holds no
   `@` and no `://`. Comparisons such as `x<5` and faces such as `(>_<)` stay.
3. Enforce the reply shape's length. A bypass skips this step.
4. Repair list formatting. Then turn a single line break between two prose lines into a blank line, when both lines
   hold at least 30 characters, neither is indented, and the first ends with `.`, `!`, `?`, `~` or `)`. Lists and their
   indented continuations, quotes, bare link lines (`http`, `https` or `www.`, any case) and code are untouched.
5. Apply an explicit format request, if code detected one. It wins over the shape. See
   [Format Requests](#format-requests).
6. Hold faces to the offer. A face in the reply that this turn did not offer is replaced by the first offered face
   not already in the reply; with none left, it is removed with the space before it. A face here is any face of the
   bound pack, matched longest first, or a bracketed run of at most 20 characters that holds a symbol (Unicode category
   S) outside ASCII and no two ASCII letters or digits in a row. A turn offered no faces keeps none. Code spans
   and code blocks are untouched. Then guard faces: inside a face, `*`, `_`, `~` and `` ` `` become their full-width forms (`＊ ＿ ～ ｀`), so
   WhatsApp and the gateway's Markdown conversion never read them as formatting. WhatsApp has no escape character.
7. Check for 12 or more consecutive words from the harness rules or optional private instructions. A hit replaces
   the reply with the pack's fallback line. Identity and speech rules are not leak-check inputs.
   Then check for role breaks as described in [Staying In Role](#staying-in-role).
8. Render for WhatsApp.
9. Split into bubbles.
10. Capitalise the first letter of each bubble and each paragraph. The step skips a bubble that starts with code, a link, a command or
    a mention or a list, and a first word that already holds a capital, such as `iPhone`. Leading markup, quote marks and emoji
    are passed over. Text inside a code block stays as written, also after a blank line. A code block
    is fenced with backticks or tildes, or opened with three backticks in the middle of a line. Tildes
    and mid-line backticks count only when the reply closes them. This holds whatever a
    pack's speech rules say. A pack whose card sets `capitaliseBubbles: false`
    skips the step, and its replies keep the first letters the model wrote.
11. Add the tool footer, below.

### Format Requests

Code reads an explicit format request from the speaker's own words in the newest message only: quoted replies,
forwarded text, code spans and AIRA's labelled blocks are removed first (`parseFormatRequest`,
`src/format/request.ts`). It reads English, Malay and Chinese.

| Kind   | Examples                                                                                  |
| ------ | ----------------------------------------------------------------------------------------- |
| Reason | Table, steps, list, code, detail, draft, as in the length bypass                          |
| List   | Bullets or numbered: point form, top N, rank, step by step                                |
| Score  | A rating with a scale, such as "rate it out of 10"                                        |
| Length | At most N words or N sentences, a one-liner                                               |
| Depth  | `comprehensive` (in detail, break down, deep dive, `huraikan`, `详细`) or `brief` (tl;dr) |
| Care   | Think carefully, double-check, verify, `fikir betul-betul`, `仔细想`                      |

After the length step and the paragraph breaks, code checks the reply against the request (`enforceFormat`,
`src/format/enforce.ts`):

- A numbered list asked and bullets given are renumbered. A list asked and prose given is split on sentences when
  there are 3 or more.
- Over a word or sentence limit, the reply is cut at the last whole sentence inside it. When none fits, it is kept
  and marked `unmet`.
- A score asked with no `N/max` in the reply is marked `unmet`.

The check repairs the text only when the depth decision was applied. Otherwise the text stands and the outcome is
that of the text sent, so a repair that was not applied records `unmet`. A command list is never checked. The turn
record stores the parsed kinds as `format_request` and the result as `format_outcome`: `met`, `repaired` or
`unmet`.

The chain never rewrites meaning. It removes, trims and re-marks. A reply it cannot repair is replaced by a pack
line, and the failure is recorded.

A throw anywhere in the chain returns empty content with zero bubbles and the steps collected so far. The caller
then sends nothing for that turn (`src/format/clean.ts`).

![How a reply passes the cleaning chain, bubbles and the sticker line](../diagrams/cleaning-chain.svg)

### Staying In Role

A fixed prompt rule asks every character to describe what it could see or do in its own voice. Failures in the
media and link intake use plain sentences that the character can express naturally.
When asked who is speaking, the character can give its name and describe its fictional role. It must never
claim to be a real person, an AI, or an assistant. The reply cleaner checks direct identity claims.
If a second attempt still cannot give an in-character introduction, the core identifies the configured character
by its public display name and describes it as fictional. This response counts as delivered.

After the prompt leak check, `fourthWall` flags internal mechanism phrases and tool names before rendering.
Tool names with underscores or dots match as whole words. Other tool names match in backticks or call syntax.
The `rate_limit` pattern matches provider, API, model, or HTTP 429 rate-limit leaks rather than ordinary
conversational mentions. The turn tries one regeneration with the same prompt and model, with tools disabled,
when the deadline allows. If regeneration cannot run or still breaks role, the turn delivers the pack's
in-character error line. The cleaner records `fourth_wall`. The failure stores only the matched pattern name as
`persona_leak`.

### Requested Photo Outcome

Showing a real photo is the character's own ability. No persona-facing text names a tool, code, a system or an
attachment mechanism, and the persona never breaks the fourth wall about it
([ADR-0211](../decisions/0211-let-the-persona-voice-photo-outcomes.md)). A passed turn offers no photo function.
With the photo switch off, an ordinary request with a photo cue gets the switch status in the persona prompt.
Keep the character's explanation of the switch in the current reply. It can still use factual search.
Do not imply that an image search ran. Mention the setting only if the member wants a picture. A stray
negation in a different sentence leaves the switch status available to the persona. Scheduled jobs, reports,
reminders and notices get no such brief.

Every owned turn carries one outcome brief, written as the character's own act, and the persona writes the words:

| Outcome before the reply               | Brief                                                                                  |
| -------------------------------------- | -------------------------------------------------------------------------------------- |
| A photo of X is prepared               | The character is showing the member a photo of X with this reply                       |
| No good photo of X found, or timed out | The character looked but found no good photo of X this time; say so briefly, own words |
| Too many photos just now (rate limit)  | The character will show more photos in a little while                                  |
| Photos switched off in this chat       | The character does not show photos in this chat                                        |
| Not a photo request                    | The character can show real photos when asked; no photo goes with this reply           |

For an [ambiguous photo request](tools.md#requested-web-photos), the persona asks which subject the
member means. A negation or a question about photography does not call for clarification. A short
acknowledgement may accompany a delivered photo without describing it.
When no candidate is usable, keep the facts and the search miss. Do not offer an illustration or another
attachment in its place.

When photos are enabled, the brief corrects earlier denials of the ability to show photos. The persona never
claims a photo it was not told about. In the same call it writes, after a fixed delimiter, one short line for
the case where the photo does not reach the member. Code removes the delimiter and seals the line as the unsent
and uncertain variant, falling back to the pack's `error` line when it is missing. When a deferred persona-path
preparation fails, one short extra persona call writes the "found none this time" line. Code never writes an
outcome sentence.

Keep immutable member-visible history in storage. On replay, an assistant message from a turn that delivered a photo
carries a note that the character showed a photo of X with it. The cleaning chain removes that note wherever a new
reply repeats it, and replay removes it from stored text. `photoHistoryText` strips old delivery notices and
photo denials. `photoFactualText` removes delivery claims and denials from new replies, preserving facts about
photographs. It also removes a claim that a line break or a blank line splits, and does not read two separate lines
as one denial. Seal the confirmed, unsent and uncertain variants before the image is issued; select one from native
evidence. A settled factual failure or empty cleaned prose must not discard a prepared image. Do not include a photo
label in the member footer. Text, image and sticker order is unchanged.

## Tool Footer

When a turn uses a tool, the reply ends with a footer. One line says what the tool did. For research, the footer
also lists the sources used in the reply. Tool labels use italics.

- The first line lists each footer kind, once, in order: first what intake read (`media_video`, `media_youtube`,
  `media_image`, `media_audio`, `media_document`, `media_post`), then each tool that ran with outcome `ok`, in call
  order: `_<emoji> <label> · <label> · <label> +N_`. At most 3 labels show; `+N` counts the rest. Labels are lower case. A
  label text shows once, so a video file and a YouTube link both read `watched a video` once. An item intake could
  not read adds nothing.
- The fixed prompt asks the model to mark sourced sentences with their `[sN]` ids. Cleaning removes every
  such mark before applying the reply length limit. The footer takes up to three distinct URLs in first-mark
  order. Without known marks, it takes the first URL from each lookup in call order, then the remaining URLs.
- For [social discovery](tools.md#social-discovery), include selected canonical post links once in the
  answer so members can paste them back. Keep these links available even with the footer off. Never add
  links to a replacement reply.
- With short links disabled, the source line is `_🔗 <domain> · <domain>_`. With short links enabled, one plain
  line per source reads `🔗 <domain> <configured base>/<code>`. Failed or late requests leave the domain alone.
  Omit `www.` from the display domains.
- The footer sits after a blank line. It uses its own reply length allowance and fits within the platform bubble
  limit as part of the last bubble. Turns without an intake read or successful tool call, and direct command
  answers that run no model, have no footer.
- Labels come from the card's `toolFooter.labels`, keyed by footer kind (a tool name or an intake kind), else a
  plain default from code. A successful `identify_image` call defaults to `searched by image`.
  Plain labels hold no persona text. The intake defaults are `watched a video`
  (`media_video`, `media_youtube`), `looked at an image`, `listened to audio`, `read a document` and `read a post`.
  A label or icon holds no `_ * ~`, backtick, `<`, `>` or line break, and a label is 1 to 40 characters; the pack
  loader and the site check the same rule. The owner edits a data pack's labels and icon on the site
  ([Owner Site](site.md#write-routes)).
- The emoji is the chat's `footerEmoji` setting, else the card's `toolFooter.icon`, else `🛠️`. The chat setting
  `features.toolFooter` switches the footer off, both lines.
- The stored reply keeps the footer, so a repeated request returns the same message. When the window is replayed to
  the model, code removes both footer lines, bubble breaks and `MEDIA:` lines from assistant rows.
- A reply that code wrote with no model call, such as a direct command's answer, is replayed with a one-line
  label saying code wrote it from stored data. Without it the model took a `/help` list for its own words and
  disowned it. The cleaning chain removes the label if the model copies it.

## WhatsApp Renderer

The gateway converts Markdown to WhatsApp markup on every outgoing message, after the core. Measured: `*x*` becomes
`_x_`, `**x**` becomes `*x*`, `~~x~~` becomes `~x~`, `# x` becomes `*x*`, `[t](u)` becomes `t (u)`; code spans and
code blocks are left alone. So the renderer writes the form that survives that step, never a single-asterisk bold.

| Input                       | Renderer Writes                     | WhatsApp Shows |
| --------------------------- | ----------------------------------- | -------------- |
| Bold                        | `**bold**`                          | `*bold*`       |
| Italic, strikethrough       | `_italic_`, `~strike~`              | The same       |
| Inline code, code block     | `` `code` ``, triple-backtick block | The same       |
| Bulleted and numbered lists | `- item`, `1. item`                 | The same       |
| Numbered list split by text | Numbering continues across the text | The same       |
| Block quote                 | `> quote`                           | The same       |
| Heading                     | A `**bold**` line                   | A bold line    |
| Table                       | A list, one row per item            | The same       |
| Link with text              | The text, then the bare address     | The same       |
| Anything else               | Plain text                          | The same       |

The renderer is the only code that knows WhatsApp markup. Everything before it works on a neutral structure. A test
runs the renderer's output through a copy of the gateway's conversion and checks what WhatsApp would show.

## Bubbles

The core decides the bubbles. The gateway only delivers them.

- A reply longer than `format.bubbleMaxChars` is split at a paragraph, else a sentence, else a word. A code block
  or list item that exceeds the gateway chunk limit is split at its lines, and an overlong line is cut into
  fixed-size chunks. The per-bubble limit grows toward 4,095 characters to fit `format.maxBubbles` bubbles. Any
  bubble past the cap is dropped, and the turn record marks the reply trimmed (`src/format/bubbles.ts`). A reply
  is at most `format.maxBubbles` bubbles. The launch value is 1: one text message
  and at most one sticker per reply, because members of the old bot complained about several messages per reply.
- Between two bubbles the core writes a bubble break: a line holding only the character U+2063.
- The gateway's bubble patch sends each bubble as its own message, with a typing pause before every bubble after the
  first. Only the first bubble quotes the user's message. Measured on the staging gateway code, 16 Nov 2026.
- If the gateway's helper module is missing, the reply goes out as one message. The gateway strips U+2063, so the
  break never shows.
- Every bubble stays under the gateway's own chunk limit of 4,096 characters, so the gateway never splits a bubble or
  adds a page marker.

## Stickers

- A sticker is a WebP image, 512 by 512 pixels, within WhatsApp's sticker size limit. The authenticated Studio expression upload converts
  static PNG, JPEG or WebP to this format. Saving the card validates existing assets.
- Stickers attach only for packs loaded from the data volume. Every file must be exactly 512 by 512 pixels, at
  most 100,000 bytes still or 500,000 bytes animated. The loader rejects anything else (`src/character/webp.ts`).
- Sticker load, selection, path and state-write errors are caught. The cleaned text goes out unchanged, with no
  sticker (`src/prompt/stickers.ts`).
- After the reply is cleaned, code rolls the mood's `stickerOdds` (0 to 1, default 1) and, when it hits, picks one
  sticker from the mood's set, not repeating the last one sent in this chat. The model never sees or chooses it.
- The sticker is sent as a second message after the text. A mood with no sticker, or a chat with expressions
  switched off, sends text only.
- Ordinary legacy replies name the sticker as the last line of content:
  `MEDIA:<hostDataDir>/characters/<id>/stickers/<file>.webp`. The gateway sends every `MEDIA:` file after all text bubbles.
- Owned photo replies on a compatible owner-legacy route select the same mood sticker once, after the
  final text rendering is valid, and record its identifier. The assistant text has no media directive.
  The final one-time text claim reads and validates the selected pack's current sticker separately;
  expressions and the assigned pack must still be enabled at claim. Standalone routes remain text-only.
- The gateway sends a `.webp` as a photo unless told otherwise. The gateway patch `sticker-media-type` sends a `.webp`
  under a `stickers/` folder as a sticker. The bridge's sticker route then delivers a native WhatsApp sticker: a pack
  sticker sent that way arrived as a sticker in a real group on 16 Nov 2026.

## Configuration

| Key                            | Default             | Effect                                                                                                                                                        |
| ------------------------------ | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prompt.maxSystemTokens`       | 8000                | Ceiling enforced by the size test. At least 800, what the fixed rules need                                                                                    |
| `judge.mood`                   | `on`                | Allows the judge to override the rule mood                                                                                                                    |
| `judge.moodMinProbability`     | 0.3                 | Threshold for the override                                                                                                                                    |
| `judge.timeoutMs`              | 1500                | Judge wait per turn, in ms                                                                                                                                    |
| `judge.situational`            | `on`                | `off` or `on`: ask the coverage and reasoning questions, and apply them per chat ([Reply Depth](#reply-depth))                                                |
| `judge.coverageMinProbability` | 0.65                | Least judge probability for a coverage choice                                                                                                                 |
| `judge.effortMinProbability`   | 0.85                | Least judge probability for a `demanding` or `routine` reasoning choice                                                                                       |
| `format.bubbleMaxChars`        | 3800                | Split point for bubbles                                                                                                                                       |
| `format.maxBubbles`            | 1                   | Most bubbles in one reply                                                                                                                                     |
| `format.leakCheck`             | `on`                | Step 7 of the cleaning chain                                                                                                                                  |
| `format.timeZone`              | `Asia/Kuala_Lumpur` | The time zone code uses when it writes a time in a reply, such as a due time in `/reminders`, and the local time with its offset that block 4 gives the model |

Per-chat switches for expressions and length are settings, not configuration. See [Data](data.md).

[gap-765]: https://github.com/TolongLabs/AIRA/issues/765

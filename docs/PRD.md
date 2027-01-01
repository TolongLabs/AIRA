# Product Requirements

What AIRA must do, for whom, and how far each requirement stands today. Contracts live in [`TRD.md`](TRD.md).

Status: draft, last updated 2 Jan 2027. Not yet approved by the owner.

## At a Glance

| Item     | Value                                                                                       |
| -------- | ------------------------------------------------------------------------------------------- |
| Product  | A WhatsApp chatbot agent that plays a configured character in each chat                     |
| Users    | The owner, his family and his clients who chat with it, and the two maintainers who run it  |
| Surfaces | WhatsApp DMs and small groups: mention, reply, free-response chats, and text slash commands |
| Host     | One Linux machine on a private network, behind the Hermes Agent WhatsApp gateway            |
| Scope    | The chatbot only. The owner's operations tools on the same machine are out of scope         |
| Status   | 54 requirements: 35 Shipped, 19 Partial, 0 Planned, 0 Exists (faulty)                       |

## Problem

AIRA answers real people in live chats, and it fails them in ways they notice. Measured on the live system in the
week after its last redesign (64 chat turns, 4 chats):

- **Slow.** Median reply 18 s, 90th percentile 43 s, and 27 s median when a tool is called. The owner's target is 5 s.
- **Inconsistent.** The model subscription hit its limit 16 times. Each time, every chat moved to different models on
  a second agent loop with a different prompt and tool set.
- **Forgetful.** The memory file has no lock. Each rewrite replaces the whole file and drops lines it cannot parse.
  Three processes write it.
- **Unreliable tools.** Every tool is registered twice, once per loop. A tool call has no timeout. A save can report
  failure after it succeeded.
- **Regressed.** The last redesign dropped the mute check at delivery, the reminder store writer, the fact check on
  saved memories and lesson settlement.
- **Fragile storage.** State sits in text files, JSON files and several databases. Jobs save their state only when
  they finish, so a restart repeats or loses them. When the host's disk filled, the database could not be opened,
  and every backup was on that same disk.
- **Hard to diagnose.** One summary line is logged per turn. Finding the causes above took a full audit.

The code that produces this is about 133,000 lines of Python around a pinned, patched copy of Hermes Agent. One
person cannot maintain it, and a second maintainer cannot learn it.

## Objectives

1. **One Character Per Chat:** each DM or group is bound to a character card and its own settings.
2. **In Character By Construction:** expression, mood, tone and reply format are chosen and enforced by code, not left
   to prompt wording.
3. **Fast And Steady:** one agent loop, one tool set, one voice, with replies inside the latency targets below.
4. **Memory That Holds:** typed records, one writer, validated input, and no fact ever leaving its chat.
5. **Explainable Failures:** every turn and every failure leaves a record that supports a post-mortem.
6. **Testable Without Users:** a harness simulates, replays and benchmarks AIRA offline, and gates changes.
7. **Safe Across Restarts:** a restart, a full disk or a lost disk loses nothing that was acknowledged.
8. **Maintainable By Two:** a public repository, clear documents, and a codebase both maintainers can read.
9. **Portable Onboarding:** a supported Hermes user can install, sign in, configure, attach deliberately, diagnose and
   update AIRA without source builds, manual port discovery or a persistent terminal.

## Target Users

| User Type    | Description                                         | Primary Need                                            |
| ------------ | --------------------------------------------------- | ------------------------------------------------------- |
| Chat Members | Family and clients in DMs and small WhatsApp groups | Quick, in-character, correct replies that remember them |
| The Owner    | Runs the machine and talks to AIRA daily            | A bot that does what it says, at a known cost           |
| Maintainers  | The owner and one other developer                   | Find a fault from records, fix it, prove the fix        |

Volume is small: 4 to 16 chat turns a day across about 4 active chats. Reliability and speed matter more than cost
per reply.

## User Workflow

The portable onboarding milestone ([#393](https://github.com/TolongLabs/AIRA/issues/393)) adds a self-hosted
Linux amd64 setup journey, released in v1.6.0 after verified clean installation. The [installation guide](INSTALL.md)
covers dashboard-first independent startup, explicit model activation, selected stock Hermes v0.23.4 attachment,
recovery and update. Standalone WhatsApp support is limited to ordinary admitted text and verified with synthetic
admission and delivery, not a real account. The existing legacy owner installation retains its authority and features.

Later releases add AIRA's own [managed WhatsApp runtime](trd/whatsapp-runtime.md) (text only), [`aira start`](trd/guided-start.md),
owner approval of new chats and [automatic updates](trd/deployment.md#standalone-automatic-updates), on for a new setup and off for an
existing installation.

1. A member writes in a DM, or mentions or replies to AIRA in a group.
2. The gateway hands the message to AIRA with the chat's identity. AIRA never takes identity from the model.
3. AIRA resolves the chat's binding: character card, settings, permissions and mute state.
4. If the text holds a known slash command, AIRA runs it. Some commands answer from code; for others the model fills
   in the arguments.
5. Otherwise AIRA builds the turn: recent messages, recalled memory, detected mood and a reply shape.
6. The model answers and may call tools. Retries and a fallback model cover failures inside a deadline.
7. Code cleans and formats the reply for WhatsApp, splits it into bubbles and sends it, with an expression image when
   the card has one.
8. The turn record is written. Memory extraction continues in the background.

## Functional Requirements

Status values: **Planned** (not built), **Exists (faulty)** (kept from the old core where no audit covered
it), **Partial** (built in part; the gap is named in `docs/trd/traceability.md`), **Shipped** (built and evidenced
at this commit).

### Conversation

| ID    | Requirement                                                                                                                                                                                                                                                                                                                                          | Status  |
| ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| FR-1  | Answer every DM from an allowed sender. In a group, answer a mention, a reply to AIRA, or any message in a chat set to free response.                                                                                                                                                                                                                | Partial |
| FR-2  | Keep one conversation window per chat, rebuilt from storage after a restart.                                                                                                                                                                                                                                                                         | Shipped |
| FR-3  | Merge messages sent in quick succession into one turn. Allow one active turn per chat.                                                                                                                                                                                                                                                               | Shipped |
| FR-4  | Run exactly one agent loop per turn. No second loop with a different prompt or tool set may answer a chat.                                                                                                                                                                                                                                           | Shipped |
| FR-5  | Honour mute and quiet hours on every delivery path, including proactive and scheduled messages.                                                                                                                                                                                                                                                      | Partial |
| FR-48 | In a group whose context chaining is on (off by default), a reply sees the group's recent messages that did not address AIRA, up to the chat's `context.chainMessages`, as labelled untrusted background. They never start a turn and never reach memory, commands, tools or another chat. A forget, the switch going off and retention delete them. | Shipped |

### Characters And Per-Chat Settings

| ID    | Requirement                                                                                                                                                                                                                                                                                                         | Status  |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| FR-6  | Load characters from character cards: identity, speech, moods, lines for errors and refusals, optional assets. Validate each card at start-up and refuse a bad one with a clear message.                                                                                                                            | Shipped |
| FR-7  | Bind each chat to one character card. Two chats may use two characters at the same time.                                                                                                                                                                                                                            | Shipped |
| FR-8  | Resolve each chat's settings through a hierarchy: global defaults, then chat type (DM or group), then the chat instance. The nearest level wins. Settings cover character, language, free response, permissions, model override, proactive messages, voice, and an on or off switch for each optional chat feature. | Shipped |
| FR-9  | Fail loudly on a broken binding or settings file. Never fall back silently to a default character.                                                                                                                                                                                                                  | Shipped |
| FR-10 | Key all behaviour state by chat and by character. No mood, breaker or learned style may be shared across characters by accident.                                                                                                                                                                                    | Partial |

### Expression, Mood And Tone

| ID    | Requirement                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Status  |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------- |
| FR-11 | Each card defines its own moods. Detect the mood for a turn with rules at no model cost. An optional small judge model may override the rules above a set confidence; if it fails, the rule result stands.                                                                                                                                                                                                                                                                                                                                                                           | Shipped |
| FR-12 | For the detected mood, code draws the reply shape: opener, ending, faces and length. Length has a fixed default. Code lifts it only for listed cases, such as an explicit request for detail or a research answer. The model receives the shape as the last prompt block.                                                                                                                                                                                                                                                                                                            | Shipped |
| FR-50 | Decide how deep each reply goes from what the member asked and what happened in the turn: a reaction, a direct answer, an explanation or the full picture. An explicit request wins. In a group, only an explicit request unlocks the full picture. A looked-up or read answer leads with its verdict; a watched video leads with its gist and timestamps. Every decision and its source is recorded. It is applied per chat once an offline evaluation and a scripted acceptance test pass. It is on by default ([ADR-0225](decisions/0225-make-situational-depth-the-default.md)). | Partial |
| FR-13 | Expression images are optional per card and per mood, stored in the card's asset folder and chosen by code for the detected mood without repeating the last one. On WhatsApp an expression is sent as a native sticker message (WebP, 512 by 512 pixels, within WhatsApp's sticker size limit) in a second message after the text reply. Studio converts images during expression upload. Card saves validate the pack and its referenced stickers. A card or mood with no image sends text only. A chat can switch expressions off.                                                 | Partial |
| FR-14 | Send every error, limit and refusal as an in-character line from the card. Never send raw error text to a chat.                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Partial |

### Reply Formatting

| ID    | Requirement                                                                                                                                                                                                                                                                                                                                                                               | Status  |
| ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| FR-15 | Render replies in the markup WhatsApp supports: bold, italic, strikethrough, monospace, inline code, bulleted and numbered lists, block quotes. Convert or remove everything else, including headings, tables and link text.                                                                                                                                                              | Shipped |
| FR-16 | Apply one fixed cleaning chain to every reply: remove narrated tool calls and name tags, enforce the reply shape, repair list formats, then check for leaked prompt text.                                                                                                                                                                                                                 | Shipped |
| FR-17 | Honour an explicit format request in the member's own words over the default shape and length: a list, a table, steps, code, a draft, a score, a word or sentence limit, a depth ("in detail", "tl;dr") and a request for care ("double-check"), in English, Malay and Chinese. After the model answers, code checks the format, repairs it where it can, and records whether it was met. | Partial |
| FR-18 | Split long replies into bubbles at a paragraph, else a sentence, else a word. Never cut inside a code block or list item.                                                                                                                                                                                                                                                                 | Partial |

### Tools And Commands

| ID    | Requirement                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Status  |
| ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| FR-19 | Define each tool once in one registry: name, schema, handler, mode, permission, timeout, whether it changes state. Every tool is atomic: one action, one transaction, safe to repeat, and a removal acts on exactly one named row.                                                                                                                                                                                                                                                                                                                    | Shipped |
| FR-20 | Implicit use: the model decides when, which and how many tools to call, in a chain. Code removes tools the chat may not use before the model sees them. A chain ends at the chat's call limit (`tools.maxPerMessage`, default 3, under a deployment ceiling of 8) or a tool-time limit of 15 s.                                                                                                                                                                                                                                                       | Shipped |
| FR-21 | Explicit use: a `/name` anywhere in a message that matches a registered command names the tool, and the rest of the message is free text, as in `/remind i have a mtg ltr at 6pm`. The model fills the tool's arguments, code validates them and runs the handler, and the receipt says what happened. Up to the chat's `commands.maxPerMessage` commands per message (default 1). An unknown `/name` is treated as ordinary text.                                                                                                                    | Shipped |
| FR-22 | Ship a first command set: `/help`, `/list`, `/recall`, `/remember`, `/forget`, `/history`, `/search`, `/remind`, `/reminders`, `/cancel`, `/mute`, `/unmute`, `/doc` and `/report`. `/doc` writes a document; `/report` opens feedback. An unclear command asks one short question and runs nothing. A command that removes something must resolve to exactly one target.                                                                                                                                                                             | Shipped |
| FR-23 | Give every tool call a timeout and a typed result. Every state change returns a receipt written by code; no receipt means it did not happen.                                                                                                                                                                                                                                                                                                                                                                                                          | Shipped |
| FR-24 | Ship the core tool set, each tool marked as callable by the model, by command, or both: recall, note, forget, chat history search, web search, read a page, read a social post, send a photo, set, list and cancel a reminder, mute, write a document, open a feedback report, and note a chat's own word.                                                                                                                                                                                                                                            | Shipped |
| FR-39 | Answer questions about direct, quoted and linked photos with the image and question together. Try the main reply model, a capable fallback, then a question-aware media reader. Keep video, audio and documents on the dedicated reader. Enforce permissions, size and time limits. Explain failures in character.                                                                                                                                                                                                                                    | Partial |
| FR-46 | Send a linked post's own media in a group or DM whose switch is on (off by default): a message with up to 3 supported post links gets each post's video and photos back, up to 10 files a post, with no added reply text and no model call. Never a thumbnail, link card or profile picture. A post that cannot be read sends no media; FR-49 covers why.                                                                                                                                                                                             | Shipped |
| FR-49 | When a shared post sends nothing, say why in the character's voice. Deliberate skips stay silent: repeats, link limits, unrecognised links, switched-off or excluded platforms, and text-only posts. A group message that did not address AIRA gets one short notice; a DM or an addressed message gets the cause in its normal reply, plus a notice for causes the reply cannot see. A cause never names a tool, reader or code. At most one notice per chat every 2 minutes, never stored as memory, and mute, quiet hours and the spend cap apply. | Shipped |
| FR-44 | Provide the lessons and library tools behind a per-chat switch: lyrics, songs, vocabulary, glosses and the library. They follow the same registry rules and are built after the core set.                                                                                                                                                                                                                                                                                                                                                             | Shipped |
| FR-25 | Host external tool servers through the Model Context Protocol. A server is added in configuration with an allowlist of its tools and the chats that may use them. No external server is enabled at launch.                                                                                                                                                                                                                                                                                                                                            | Shipped |
| FR-47 | Let a member type `/report` to receive a prefilled Google Form link without a model call, headed by Report A Problem. A random single-use reference privately links the answer to that sender and the chat's five newest turns. Pull answers outbound into SQLite, reject unknown, expired or reused references, expose one report to maintainers through a protected CLI or API, expire unused links after 7 days, and clear answers after 90 days without archiving them.                                                                           | Partial |

### Connected Agents

| ID    | Requirement                                                                                                                                   | Status  |
| ----- | --------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| FR-51 | Connect an existing coding agent through MCP with browser consent and confirmation in the allowed person’s DM.                                | Partial |
| FR-52 | Deliver results, failures and questions to the owner. Route each quoted answer to its session and track pickup, expiry or cancellation.       | Partial |
| FR-53 | Share chosen sessions to chosen groups. A person can only list or instruct their own sessions. Each group result needs separate confirmation. | Partial |
| FR-54 | Keep agent text outside SQLite, history and backups. Delete it within 24 hours or on the first start after an outage.                         | Partial |

### Memory

| ID    | Requirement                                                                                                                                                                                                                                        | Status  |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| FR-26 | Store memory as typed records (facts, episodes, media) in one database with constraints and unique keys. No free-text memory file.                                                                                                                 | Shipped |
| FR-27 | Write through one queue and one transaction per change. Failed jobs retry on a schedule and are never dropped silently.                                                                                                                            | Shipped |
| FR-28 | Extract in two roles: a hosted small judge model decides whether an episode is worth extracting and confirms each proposed change; the main model proposes the changes. The judge fails closed.                                                    | Shipped |
| FR-29 | Scope every record to its chat instance (one group or one DM) and to the person it is about. Facts may be used freely inside the chat they came from, including about other members of that chat. A fact never crosses into another chat instance. | Shipped |
| FR-30 | Recall for each turn within a fixed budget, and offer recall and forget as tools. "Forget" removes only the fact the user named and leaves a tombstone.                                                                                            | Shipped |
| FR-31 | Migrate existing memory into the new store. Never wipe it. Take a backup, run a dry run, and report what was kept, merged and rejected before the real run.                                                                                        | Partial |

### Owner Site

| ID    | Requirement                                                                                                                                                                                                                                                                                                                    | Status  |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------- |
| FR-40 | Revamp the existing owner site as the chatbot's console, under the site's own design contract (`DESIGN.md`). It stays on the private network behind its token. Its chat and settings pages show every chat instance and edit the hierarchy in FR-8, showing at each level which values are inherited and which are overridden. | Shipped |
| FR-41 | Add a character studio page to the site: create and edit a character card, its moods, lines and expression images, validate it, and preview its prompt. A saved card appears as a choice in chat settings.                                                                                                                     | Shipped |
| FR-42 | Write every site change through the same validation as start-up, under one lock, with a record of who changed what and when. A change applies to the next turn without a restart. The site never replaces a file it could not parse.                                                                                           | Partial |

### Models

| ID    | Requirement                                                                                                                                                                                                                                                                                                                                                                                                        | Status  |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------- |
| FR-32 | Choose the model transport in the root configuration file: an OpenAI-compatible API with a key, or the subscription command-line wrapper. The rest of the system behaves the same on both. The launch default is the faster one in a recorded benchmark; the API key is the default until that benchmark exists.                                                                                                   | Shipped |
| FR-33 | Retry transient model errors inside a turn deadline, then fall back to a second model on the same loop with the same prompt and tools. Stop at a monthly spend cap.                                                                                                                                                                                                                                                | Shipped |
| FR-45 | Choose thinking effort per turn. A per-chat switch, on by default ([ADR-0225](decisions/0225-make-situational-depth-the-default.md)): off, every turn on the main model and the fallback runs at the effort pinned at onboarding; on, code picks a light, normal or deep effort from the message and the turn, on both models, and the turn record notes the route and its source. The `/think` prefix is retired. | Shipped |

### Records And Test Harness

| ID    | Requirement                                                                                                                                                                                                                                             | Status  |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| FR-34 | Give every turn an id and write one turn record: chat, character, stage timings, model and transport, real token counts and cost, each tool call with its outcome, retries, fallbacks, the cleaning steps applied, and what was delivered.              | Shipped |
| FR-35 | Classify every failure by kind, and record it with the turn id, the stage and the full error. Record background jobs (memory, reminders, proactive) the same way.                                                                                       | Partial |
| FR-36 | Redact message text, phone numbers and keys from logs by default. Keep verbatim text only in a short-lived diagnostics store with a stated retention.                                                                                                   | Partial |
| FR-37 | Provide a harness that runs AIRA without WhatsApp: scripted conversations, recorded model replies replayed without live calls, a memory simulator with ground truth, and latency and cost benchmarks.                                                   | Partial |
| FR-38 | Gate every change in CI on the harness: prompt size ceiling, format rules, memory checks for privacy leaks and lost writes, and the unit tests.                                                                                                         | Shipped |
| FR-43 | Provide a WhatsApp simulator in the harness: a fake bridge that stands in for the WhatsApp bridge, and a chat preview that draws what a member would see. A maintainer can check a reply's formatting, bubble order and sticker without using WhatsApp. | Shipped |

## Non-Functional Requirements

| ID     | Area                | Requirement                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------ | ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| NFR-1  | Latency             | Casual chat with no tool call: reply within 5 to 7 s at the median, 10 s at the 90th percentile. A request that needs tools or media may take longer, with a ceiling of 25 s at the 90th percentile and a visible typing state throughout. Today: 7 s and 11 s without tools, 27 s and 49 s with tools.                                                                                                                                                               |
| NFR-2  | Prompt Size         | System prompt under 8,000 tokens (`prompt.maxSystemTokens`), enforced by a test.                                                                                                                                                                                                                                                                                                                                                                                      |
| NFR-3  | Consistency         | The same prompt, tools and cleaning chain on every turn, whichever model answers.                                                                                                                                                                                                                                                                                                                                                                                     |
| NFR-4  | Durability          | No acknowledged write is lost on a crash or a concurrent write. Proven by the memory simulator and the restart suite.                                                                                                                                                                                                                                                                                                                                                 |
| NFR-5  | Privacy             | No real name, phone number or WhatsApp id in the repository, its history, logs or test fixtures.                                                                                                                                                                                                                                                                                                                                                                      |
| NFR-6  | Security            | No secret in the repository. Tools run with the chat's permissions only. Network services bind to loopback or the private network and require a token.                                                                                                                                                                                                                                                                                                                |
| NFR-7  | Operability         | Each `main` commit builds a container image, and a promoted release publishes it ([ADR-0240](decisions/0240-promote-one-named-release-from-signed-records.md)). The host checks for a new release on a timer, deploys it without a manual step, runs a health check, and returns to the previous image if the check fails. No outside system holds a key to the host. Old images are pruned on every deploy. Configuration errors stop start-up with a clear message. |
| NFR-8  | Cutover             | One switch in one night, at midnight Malaysia time, for all chats. Before that night the new core must pass the harness gates. The shadow period and staging rehearsal were dropped ([ADR-0057](decisions/0057-cut-over-without-the-shadow-period-and-staging-rehearsal.md)). Rollback is one step and leaves the old memory untouched.                                                                                                                               |
| NFR-9  | Maintainability     | Small modules with one job each. Documents kept current: PRD, TRD, runbook, decisions.                                                                                                                                                                                                                                                                                                                                                                                |
| NFR-10 | Cost                | A monthly spend cap in configuration, with background work stopping before replies do.                                                                                                                                                                                                                                                                                                                                                                                |
| NFR-11 | Restart Safety      | A restart at any moment loses no acknowledged write, sends no reply twice and leaves no work stuck. Proven by the restart suite.                                                                                                                                                                                                                                                                                                                                      |
| NFR-12 | Backup And Recovery | A verified, encrypted copy of the database and files exists off the host and is at most 15 minutes old. A restore takes at most 30 minutes and is rehearsed before cutover.                                                                                                                                                                                                                                                                                           |

## Non-Goals

- Changing the owner's market alerts, news digest or file sending. Their pages keep working during the site revamp.
- Starting an agent on someone's computer or handling its permission prompts. Agents MCP reaches open sessions only.
- Upgrading the legacy Hermes install. A legacy host stays at its pinned version: on 15 Nov 2026, 55 of its 67 local
  patches failed against current upstream. A standalone install uses a proven Hermes version
  ([D-2](TRD.md#decisions)) or AIRA's [managed WhatsApp runtime](trd/whatsapp-runtime.md).
- A second chat platform.
- New chat features beyond those listed, until the listed ones meet their targets.

## Tracking

Each group of requirements has one issue. An issue lists its requirements as a checklist and links back here.

| Requirements                      | Issue                                                 |
| --------------------------------- | ----------------------------------------------------- |
| FR-1 to 5                         | [#7](https://github.com/TolongLabs/AIRA/issues/7)     |
| FR-6, FR-7, FR-9, FR-10           | [#8](https://github.com/TolongLabs/AIRA/issues/8)     |
| FR-8                              | [#9](https://github.com/TolongLabs/AIRA/issues/9)     |
| FR-11, FR-12, FR-14               | [#10](https://github.com/TolongLabs/AIRA/issues/10)   |
| FR-15 to 18                       | [#11](https://github.com/TolongLabs/AIRA/issues/11)   |
| FR-13                             | [#12](https://github.com/TolongLabs/AIRA/issues/12)   |
| FR-19, FR-20, FR-23, FR-24        | [#13](https://github.com/TolongLabs/AIRA/issues/13)   |
| FR-21 to 22                       | [#14](https://github.com/TolongLabs/AIRA/issues/14)   |
| FR-25                             | [#15](https://github.com/TolongLabs/AIRA/issues/15)   |
| FR-26 to 30                       | [#16](https://github.com/TolongLabs/AIRA/issues/16)   |
| FR-31                             | [#17](https://github.com/TolongLabs/AIRA/issues/17)   |
| FR-32 to 33                       | [#18](https://github.com/TolongLabs/AIRA/issues/18)   |
| FR-39                             | [#19](https://github.com/TolongLabs/AIRA/issues/19)   |
| FR-34 to 36                       | [#20](https://github.com/TolongLabs/AIRA/issues/20)   |
| FR-37 to 38                       | [#21](https://github.com/TolongLabs/AIRA/issues/21)   |
| FR-40 to 42                       | [#22](https://github.com/TolongLabs/AIRA/issues/22)   |
| NFR-7                             | [#23](https://github.com/TolongLabs/AIRA/issues/23)   |
| NFR-8                             | [#24](https://github.com/TolongLabs/AIRA/issues/24)   |
| FR-43                             | [#33](https://github.com/TolongLabs/AIRA/issues/33)   |
| Cutover readiness: NFR-1 to NFR-5 | [#32](https://github.com/TolongLabs/AIRA/issues/32)   |
| NFR-4, NFR-11                     | [#35](https://github.com/TolongLabs/AIRA/issues/35)   |
| NFR-12                            | [#36](https://github.com/TolongLabs/AIRA/issues/36)   |
| FR-44                             | [#38](https://github.com/TolongLabs/AIRA/issues/38)   |
| FR-45                             | [#90](https://github.com/TolongLabs/AIRA/issues/90)   |
| FR-46                             | [#214](https://github.com/TolongLabs/AIRA/issues/214) |
| FR-47                             | [#125](https://github.com/TolongLabs/AIRA/issues/125) |
| FR-48                             | [#472](https://github.com/TolongLabs/AIRA/issues/472) |
| FR-49                             | [#514](https://github.com/TolongLabs/AIRA/issues/514) |
| FR-50                             | [#551](https://github.com/TolongLabs/AIRA/issues/551) |
| FR-51 to 54                       | [#563](https://github.com/TolongLabs/AIRA/issues/563) |

## Pending Inputs

| #   | Input                                                                                                                                                     | Waiting on  |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| 1   | Key for the media model (FR-39).                                                                                                                          | The owner   |
| 6   | Confirm real phone replies and the test group before enabling [Agents MCP](trd/agents.md).                                                                | The owner   |
| 7   | Put the private Google Form URL, reference entry id, Apps Script URL and matching secret on the host for FR-47. No live value belongs in this repository. | Maintainers |

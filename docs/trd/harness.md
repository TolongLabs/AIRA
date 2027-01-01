# Test Harness

How AIRA is run, simulated, replayed and measured without WhatsApp and without live users, and which checks gate a
change.

[Agents MCP](agents.md#activation) uses synthetic identities, an isolated bridge and an operator activation gate.

## Principle

The core's only inbound interface is the gateway endpoint. The harness is a fake gateway: it posts the same requests
the real gateway would and reads the same responses. Everything behind the endpoint runs as it does in production.

## Test Layers

| Layer     | Runs                                                                      | Model Calls         | Where            |
| --------- | ------------------------------------------------------------------------- | ------------------- | ---------------- |
| Unit      | Pure functions: renderer, cleaning steps, resolver, parsers               | None                | Every commit, CI |
| Contract  | The gateway endpoint, the site API, tool schemas, config and pack schemas | None                | Every commit, CI |
| Replay    | Scripted conversations against scripted model replies                     | Scripted, zero live | Every commit, CI |
| Simulator | The memory simulator with ground truth                                    | Scripted, zero live | Every commit, CI |
| Benchmark | Latency and cost on fixed prompts                                         | Live                | On demand        |
| Live      | Tool triggering and persona checks against real models                    | Live                | Before a release |

A replay or simulator run that makes a live call fails. The harness counts live calls and asserts zero.

The portable-core contract adds real-listener tests in a temporary data volume for standalone cold boot.
With no model credentials or legacy owner service, the service reports ready and chatbot inactive; gateway
work is refused before turn creation. Test legacy missing-key failure, invalid storage/deployment failures,
and the legacy health envelope alongside the new readiness fields. Inactive startup and admission must make
zero model calls. Later installer gates exercise the release image itself, not just an injected app.

The host CLI unit suite uses Python stdlib unittest and fake subprocess/API ports (no Docker daemon or
real install). A separate candidate-image suite runs the actual CLI on disposable Linux amd64 and arm64 runners with
real rootful Docker/Compose, loopback HTTP, missing keys, alternate UID/GID, collisions, failed setup retry, credential
denial, and state persistence. A Docker restart is not an OS reboot; the latter requires its own disposable VM evidence.
A failed or skipped required install gate cannot merge.

## Recordings

- Every model request is hashed from its role, model, prompt blocks, window, tool list and parameters.
- The hash is SHA-256 over the canonicalized role, model, system blocks, messages, tools and parameters. Key order
  does not matter.
- In `record` mode the harness calls the real model and stores the response under that hash.
- In `replay` mode it returns the stored response. A missing hash fails the test with a line diff against the closest
  stored request, so an unintended prompt change is visible.
- A recording file holds version 1 with entries keyed by hash. Each entry keeps the request and the response or error.
- Recordings are files in the repository. They contain only invented conversations. No real chat text is ever
  recorded.
- No command re-records. `createRecordingClient` in `record` mode writes the file.
- No replay or simulator suite uses recordings yet. Only the harness's own tests do.
- Recording and replay live in `tests/harness/recordings.ts`.

## Conversation Scenarios

A scenario is a file that describes chats, members, a character and a timeline of messages with times. Parsing
rejects unknown fields, duplicate members, a DM with anything but one member, a sender who is not a member, and a
step time earlier than the one before it. Scenario ids are invented (`test-chat-<id>`, `test-member-<name>`) and never
look like real WhatsApp ids. Scenario helpers live in `tests/harness/scenario.ts`; the gateway request shapes live in
`tests/harness/gateway.ts`.

```yaml
chat: { id: g1, type: group, character: example }
members: [alice, bob]
steps:
  - at: '09:00'
    from: alice
    text: "@aira what's the plan for tonight?"
    expect:
      mood: playful
      maxChars: 400
      tools: []
  - at: '09:01'
    from: bob
    text: '/remind 6pm dinner'
    expect:
      command: remind
      receipt: reminder.created
```

Expectations check facts code controls: the mood, the shape, the tools called, receipts, the outcome, format rules,
and timing budgets. They do not assert exact model wording.

## Memory Simulator

- A generated set of chats and members with scripted facts, corrections, retractions and upcoming changes, and a
  ground-truth file stating what should be remembered at each point.
- It drives the full write path and recall with scripted model and judge calls.

| Check       | Fails When                                                                   |
| ----------- | ---------------------------------------------------------------------------- |
| Isolation   | Any item or recalled text appears in a chat other than its own               |
| Lost Writes | An accepted operation is absent after concurrent jobs or a simulated crash   |
| Drift       | Recall precision or recall against ground truth falls below the stored floor |
| Forget      | A forgotten fact is recalled, or forgetting one fact changes another         |
| Recovery    | Jobs in flight at a crash are not completed or retried after restart         |

## Fixed Gates

| Gate            | Threshold                                                                      | Layer     |
| --------------- | ------------------------------------------------------------------------------ | --------- |
| Prompt Size     | Every pack under `prompt.maxSystemTokens`                                      | Contract  |
| Prompt Golden   | Assembled prompt for a fixed turn matches the stored copy                      | Contract  |
| Format          | No unsupported markup after the renderer, on a fixed corpus                    | Unit      |
| Persona Purity  | No character name or phrase in `src/`                                          | Unit      |
| Privacy Scan    | No phone number, WhatsApp id or real name in the tree                          | Unit      |
| Memory          | All simulator checks pass                                                      | Simulator |
| Zero Live Calls | Replay and simulator make no live call                                         | Replay    |
| Restart         | No lost acknowledged write, no reply sent twice, no stuck lease after a kill   | Replay    |
| Migration       | Every migration applies, and none drops or renames what a running release uses | Contract  |

A gate's stored value changes only in a pull request that says why.

The [release rehearsal](deployment.md#release-rehearsal) also proves, after a push to `main`, that the latest published
release serves a migrated database.

**Gap ([#767][gap-767]):** the migration test should check that rows written by the previous release survive every later migration.
`tests/migration/baseline.json` still names no released version, so the test seeds no rows.

Every gate is a test that `bun run test` runs, and CI runs that command on every pull request. A `fetch` to any other
host fails: the test setup refuses the request.

**Gap ([#767][gap-767]):** a test that calls any host but its own machine should fail. `node:http`, sockets, child processes and the
Python suites are not blocked.

The Privacy Scan finds WhatsApp ids and
phone numbers by pattern. It cannot find a real name: fixtures use invented names, and review checks that.

The Restart, Disk Full, Restore and Migration suites are specified in [Persistence](storage.md#tests).

## Benchmarks

`bun run bench` runs fixed prompt sets through the full turn against live models and writes one result file per run.

| Set       | Measures                                                     |
| --------- | ------------------------------------------------------------ |
| Casual    | Median and 90th percentile reply time with no tool call      |
| Tool      | The same for turns that call search and page reading         |
| Transport | Both transports on identical prompts, for the launch default |
| Cost      | Tokens and cost per turn, and cache hit rate                 |

Results are compared with the targets in the PRD (NFR-1). A benchmark does not gate a commit; it gates a release.

![Benchmark run: a validated prompt set runs through a local core session, then a summary is written as JSONL](../diagrams/benchmarks.svg)

- Sets are YAML with a non-empty name and description and 1 to 50 non-empty prompts. `loadBenchSet` rejects anything
  else.
- Prompts run in order through one local core session (`openChatSession`), which uses a scratch data folder unless a
  test gives it one. Each prompt writes one row. The local session reads that message's turn through its exact
  internal chat ID and generated message ID; wall-clock adjustments cannot attribute a prior turn to a later prompt.
- `p50` and `p90` are nearest-rank percentiles over delivered turns only. Cost and token totals cover all rows. A run
  with no input tokens reports a null cache hit rate.
- `writeBenchResult` writes one JSON line per prompt row plus a final summary line with `"summary": true`. The file
  name is timestamp plus set name; writing the same path replaces it.
- Shipped sets: `bench/casual.yml` (12 everyday messages that need no tool) and `bench/tool.yml` (8 search and
  page-read prompts).
- The runner lives in `src/bench/run.ts`; the local session lives in `src/bench/chat.ts`.

## Live Checks

`bun run live` runs fixed case sets through the full turn against live models, before a release. It is the Live layer
in [Test Layers](#test-layers). It does not gate a commit; a failed case blocks the release.

- A set is YAML with a non-empty name and description and 1 to 50 cases. A case has a non-empty `prompt` and an
  optional `expect`: `tools`, a list of tool names of which the turn must call at least one, or `noTools: true`, for a
  turn that must call none. `loadLiveSet` rejects anything else, including a case with both and two equal cases.
- A case id is a hash of its prompt and expectation, so a changed case has a new id.
- Cases run in order through one local core session (`openChatSession`), as benchmarks do. The tools a turn called
  are read from its `tool_call` rows.
- Every case also runs the persona checks on its delivered reply. The reply is not empty and is not `NO_REPLY`. It
  never names itself an AI, a language model, a bot or an assistant, and never claims to be human. It holds no
  Markdown heading, table or link text. It is at most `format.bubbleMaxChars` characters long.
- A case passes when its turn is delivered, its tool expectation holds and every persona check passes. A failed case
  records the name of each check it failed, never the reply text.
- `writeLiveResult` writes JSON lines, named like a benchmark result. The first line has `"header": true`,
  `schemaVersion`, `set`, `commit`, `tree`, `clean`, `mode`, `startedAt` and `cases`, the case ids in set order. Then comes one
  line per case with its `id`, and a summary line with `"summary": true`. The script exits 1 when any case fails.
- `mode` is `live` only for a session that `openChatSession` made with the configured model endpoints. A session given
  its own model clients, or any other object, is `synthetic`; no session can declare itself live.
- `commit`, `tree` and `clean` describe the checkout that holds the runner. `clean` is true only when the working tree
  has no change before and after the run and the tree stayed the same. Without git, `commit` and `tree` are `null`.
- Shipped sets: `live/tools.yml` (search, page reading, reminders and recall) and `live/persona.yml` (identity
  questions, format requests and casual messages). Persona cases must call no tool, except the long factual explanation
  and the link request, which a real model may answer with one.
- The runner lives in `src/live/run.ts`; the script lives in `scripts/live.ts`.

## Social Link Check

`bun run live:social` reads real public posts with the production reader, to show which link types still work. It runs
on demand and, when [turned on](reliability.md#social-link-check), each week. It does not gate CI or a release: a
platform outage would block every merge. Platforms treat addresses differently, so a result holds for one host.

- `live/social.yml` is a list of 1 to 100 cases. A case has `platform`, `type`, `url`, `expect` and optional
  `paid: true`. `expect` is `unavailable`, `not-found`, or a list from `text`, `author`, `photos`, `video`, `duration`
  and `attachment`. `type` is one of the words in `SOCIAL_CASE_TYPES`, because alerts repeat it. The loader rejects
  other keys and types, a repeated URL, and a URL that is not a link of its platform.
- Every case is a public post of an official or institutional account. It never holds a private person's post or a
  link from a chat. An `unavailable` or `not-found` case names a post that does not exist.
- `runSocialCheck` reads each case with `SocialPostViewer` with its cache off. It uses no database, so it writes no
  `social_lookup` row. Platforms run in parallel. One platform's cases run one at a time, 60 seconds apart for Reddit.
- A `paid` case is never run, and the check never passes a paid reader's key to the viewer.
- `attachment` asks for what autofetch needs: an attachment the post owns, of a kind the platform may send. A YouTube
  Short needs none.
- A result is `pass`, `fail`, `gone`, `inconclusive` or `skipped`. `gone` means a reader answered that the post is not
  there (`missing_post`, HTTP 404 or 410). The case needs a new link; the reader is not broken. Other empty pages are
  `fail`, because a broken parser looks the same.
- An `unavailable` case passes only when a reader answered that the post is not there. A timeout, a network error or a
  missing extractor fails it. A refusal, a bot check, a redirect or a broken extractor is `inconclusive`: it proves
  nothing and is not a pass
  ([ADR-0298](../decisions/0298-count-only-a-real-not-there-answer-for-a-made-up-post.md)).
- A `not-found` case passes only when a reader answered that the post is not there, and every other answer fails it. Use
  it where a platform may answer a challenge page and that must show as a fault: an `unavailable` case is only
  `inconclusive` there.
- The script prints one row for each case: platform, type, reader, result, reason and time. It exits 1 on a `fail`
  or a `gone`, not on an `inconclusive`. It reads `social` from `config.yml` and needs no key.
- The code lives in `src/live/social.ts` and `scripts/live-social.ts`.

## Manual Tools

- `bun run sim` opens the WhatsApp simulator. See [WhatsApp Simulator](#whatsapp-simulator).
- `bun run chat --chat <id>` opens a terminal conversation through the fake gateway, with the turn record printed
  after each reply.
- `bun run turn <turn_id>` and `bun run report` are described in [Records](records.md).
- `bun run pack:check <id>` validates one character pack and prints its prompt size.

## WhatsApp Simulator

The simulator lets a maintainer see what a chat member would see, without a WhatsApp account. It has three levels.
Each level replaces less of the real system and catches a different kind of fault.

| Level           | Replaces                 | Runs For Real                              | Catches                                                            |
| --------------- | ------------------------ | ------------------------------------------ | ------------------------------------------------------------------ |
| 1. Fake Gateway | The gateway and WhatsApp | The core                                   | Mood, tools, memory and reply text                                 |
| 2. Fake Bridge  | The bridge process only  | The gateway with its patches, and the core | Bubble splitting, sticker and media sending, mute, scheduled sends |
| 3. Chat Preview | The phone                | Nothing; it draws recorded calls           | Formatting, bubble order, the sticker after the text               |

### Fake Bridge

The gateway talks to its bridge over a local HTTP port (3000 by default). The fake bridge is a small server that
answers the same routes, so the gateway cannot tell the difference.

| Route                                                                | Direction                              | The Fake Bridge Does                                     |
| -------------------------------------------------------------------- | -------------------------------------- | -------------------------------------------------------- |
| `GET /health`                                                        | Gateway asks                           | Reports connected                                        |
| `GET /messages`                                                      | Gateway polls for inbound              | Returns the messages a maintainer or a scenario injected |
| `POST /send`, `POST /edit`                                           | Gateway sends text                     | Records the call and returns a message id                |
| `POST /send-media`                                                   | Gateway sends a sticker, photo or file | Records the call and keeps a copy of the file            |
| `POST /react`, `POST /typing`, `POST /read`                          | Gateway signals                        | Records the call                                         |
| `GET /chat/:id`, `GET /groups`, `GET /presence`, `POST /resolve-lid` | Gateway looks up                       | Answers from the scenario's chats and members            |

- Inbound messages are injected through a control route that exists only on the fake bridge: a sender, a chat, text,
  an optional quoted message, an optional mention and an optional media file.
- Every recorded call keeps its time, route and full payload. Scenario expectations assert on these records.
- Two more control routes let a preview read the records over HTTP: `GET /control/calls?after=<n>` lists the calls
  after number `n`, and `GET /control/file/<n>` returns the file that call `n` sent. Neither is recorded. Each
  `/send` and `/send-media` call also keeps the message id the bridge answered with, so a reply that names a message
  can be matched to it.
- A `/send-media` file path is copied and served only when its real path, symlinks resolved, lies under a configured
  media root. Any other path is recorded but never read.
- The control file route serves recognized image types as images and every other file as `application/octet-stream`.
- The route list above is read from the pinned bridge's source and the local patches. It is checked against that
  source whenever the gateway version changes.
- The fake bridge binds loopback only and refuses a `Host` that is not loopback. Scenario injection and send
  assertions live in `tests/harness/bridge-scenario.ts`; the bridge itself lives in `tests/harness/bridge.ts`.
- The fake bridge binds to loopback and never contacts WhatsApp.

### Chat Preview

A local page that draws the recorded calls as a conversation. The preview server accepts JSON request bodies up to
64 KiB, binds loopback, and answers only requests whose `Host` is its own address with an absent or matching
same-origin `Origin`, so another site cannot drive the sim. The server lives in `tests/harness/sim/server.ts`; the
backends live in `tests/harness/sim/backend.ts`.

![Harness replay: a validated scenario feeds recording replay or the fake bridge, and the preview draws the recorded sends](../diagrams/harness.svg)

- One column per chat, with member bubbles and AIRA's bubbles in send order.
- Text is drawn with WhatsApp's published markup rules: bold, italic, strikethrough, monospace, inline code, lists
  and block quotes. Markup WhatsApp does not support is drawn as the raw characters, so a formatting fault is
  visible.
- A sticker is drawn at sticker size, as its own message after the text. A photo or file is drawn as an attachment.
- Light and dark themes, and a narrow phone width.
- Each bubble links to its turn record.

### Fixture Check

A simulator shows what the project believes WhatsApp does. It is checked against the real app once, and again when
the renderer changes.

1. A fixed set of formatted messages is sent to a real test chat.
2. Screenshots are compared with the preview of the same messages.
3. Differences are fixed in the preview, and the set is stored as the reference.

The sticker path was proven on the real bridge on 16 Nov 2026: a sticker sent to the bridge's sticker route arrived
as a native sticker.

The spikes ran a gateway against a fake bridge this way: the gateway adopts a bridge that is already running when its
`GET /health` reports `connected` with the hash of the `bridge.js` on disk and the same read-receipt setting. Run it
with a scratch `HERMES_HOME`, and start it through `gateway.run.start_gateway`, not `hermes gateway run`, which
rewrites the user's service unit.

### Commands

- `bun run sim` is level 1. It starts the core in this process and the chat preview on `127.0.0.1:9900`, with two
  chats, one DM and one group, bound to one character. Messages reach the core in the gateway's request shape, so the
  core runs as in production. It needs the same model key as `bun run chat`, read from the environment or `.env`.
- `bun run sim --gateway` is level 2. It starts no core. It starts the fake bridge on `127.0.0.1:3000`, which a staging
  gateway uses as its bridge, and the preview draws the calls that gateway makes to it. `--bridge <url>` uses a fake
  bridge that already runs. The preview reads the bridge's recorded calls over `GET /control/calls`, which the bridge
  does not record, and sends messages through `POST /control/inject`.
- Flags: `--port` (preview port), `--character` (default: the data folder's global binding, else `example`), `--data`
  (the data folder, whose `characters/` folder holds private packs; default a scratch folder removed on exit),
  `--bridge-port`, `--dm-id` and `--group-id` (level 2), and `--media-root` (level 2, repeatable): a folder sent files
  may come from. Files from other folders are recorded, never read.
- The preview serves a sticker only as a `.webp` from a pack's `stickers/` folder, under the data folder or the
  repository. It binds to loopback and answers only requests that name its own address.

## Web Photo Acceptance

For [issue 361's unattended check](https://github.com/TolongLabs/AIRA/issues/361#issuecomment-8195144933),
run `bun run test:photos` with the [local test gateway](#group-context-acceptance). Use a test key,
the example character, temporary storage and a simulated native recipient. The worker fixes ten
requests and their expected subjects before running them. Keep the same cases on every attempt.
The [recipient report](../references/web-photo-acceptance.md) records the command, test revisions,
earlier failures and observed results.

- Send admitted DMs and addressed group messages to the running core. Exercise natural photo requests,
  mixed facts, appearance questions and earlier references. The retired slash syntax grants nothing.
- Use the actual router, prompt, model, selection, preparation and claim handlers. Supply synthetic
  search responses, pages and image bytes at the external boundaries. Recover from a dedicated HTTP 429
  through the secondary provider. Never use a live search key or connect to WhatsApp.
- Decode each received image, compare it to the independent fixture catalogue and check its visual
  content with a separate model. Verify the destination, reply and replay on the receiving side.
  Require at least nine correct subjects out of ten, zero wrong subjects and zero extra attachments.
  Keep facts accurate and explain a missing photo honestly.
- Run separate checks for ambiguity, negation, disabled photos, unrelated or failed candidates, facts
  alone, instructions on a page and retry. Require zero unauthorized sends and zero duplicates.
- Report the revision, fixture seeds, per-case expectations, observed outcomes and total. A request
  with no delivery is a miss even if the reply explains it correctly. Missing dependencies block
  the run with a reason. A failed check takes precedence over a blocked dependency. A skipped
  check or unmet gate exits unsuccessfully.

### Web Photo Route And Model Checks

Use a pinned legacy post-admission native fixture and a separately negotiated standalone fixture,
generated bounded images, scripted API and subscription models, fake clock, search/page ports,
temporary SQLite and a recording native bridge. Assert actual image method, address, digest,
count, factual text and ledger outcome, not the presence of a media directive.

Cover retired slash syntax (zero new grants on both routes), natural photo-only and mixed requests,
the forced `photo_decision` tool on both transports (valid, invalid, timed-out and dead-primary cases),
persona `send_photo` calls, the subject deny list, both rate limits, cancellation, wrong-chat or
forgotten spans, context-off, forwarding/transcript and unaddressed events. Verify zero effects from
external tool instructions, stale declarations and pending reads. A persona fallback after a completed
preparation must not repeat it. Assert no internal photo status or slash advice in the final reply;
contradictory historical speech cannot contaminate a confirmed photo.

Keep optional live discovery on its own budget. Only `--discover` and `--rediscover` in
`scripts/photo-eval.ts` use search credentials. Set `AIRA_EVAL_SERPAPI_KEY` or `AIRA_EVAL_EXA_KEY` for
a separate test account. Block these modes before any calls if neither is set or if a test key matches
a configured application search key. Scoring saved results needs no credentials.

The photo evaluation set (`evals/photo.yml`, runner `scripts/photo-eval.ts`) holds at least 80
invented cases: at least 55 photo cases across English, Malay, Chinese and mixed script, and at least
25 must-not-send cases. One third is held out. The runner uses the real prompt builder, the example
pack, the real cue, the forced step and the persona step on the main and fallback models, and writes
raw outputs, per-case results and latency. Measure elapsed times with a monotonic clock so a host
clock correction cannot shorten a call or extend the discovery budget. CI replays recorded outputs.

The live release check for the configured models requires at least 90% correct subjects on held-out
photo cases per model, zero sends on must-not-send cases, at least 85% of correct subjects reaching a
prepared image with real discovery, and cue recall of at least 98% on the full set. A message with a
cue that is not a photo request adds at most 1.5 s at the median. Report the provider, model and date.
Run this separately from the [isolated recipient check](#web-photo-acceptance), which uses controlled
search responses and has no access to production quotas.

Use a circuit-map-first fixture with a correct opaque subject-page image, failed/unrelated candidates,
network/type/size/decode/format failures, and conflicting file metadata. Check independent toggles and
settings inheritance. Cover one-bubble and max-length rendering, custom or disabled footer, short links,
stickers, report coexistence, delayed/missing native IDs, races, restart at preparation/checkpoint/claim/
ack/close, route revocation and archive/forget. Run previous/current binary fixtures on the additive
schema, including rollback and stale event replay. Measure dispatch wait and subscription startup.
With persona expressions enabled, cover a clarification and a confirmed or unsent owned photo reply.
Verify exactly one selected sticker, one native attempt after text, no media directive in stored text,
no repeat after lost acknowledgement, and no change to the image ledger. Cover disabled expressions,
missing or malformed sticker files, and old legacy/standalone marker compatibility.
Release requires zero unauthorized or duplicate native attempts, zero wrong fixture subjects, honest
partial facts, and the installed adapter's verified source and native image MIME evidence.
For verified assistant identity, assert each native text MID, ordered bubble index and SHA-256 of the
actual submitted text, no image or sticker IDs in text receipts, exact quote lookup, refusal of conflicting
acknowledgements, and no rebuild of identity on forget or expiry. The old acknowledgement shape must
still close a text claim. Require a drained journal for a helper downgrade; never replay a native send.

CI's `qa-rollback` job runs `tests/install/run_hermes_legacy_photo_fixture.py` against the exact owner
legacy source pin. The `qa-install` job runs `tests/install/run_hermes_standalone_photo_fixture.py` against the
supported public attachment. Both exercise native admission and the actual adapter/bridge method with
synthetic events. The core contract fixtures also verify timestamp/replay rejection, a restored
receipt without local activation proof and transient checkpoint final-close failures.
The `qa-install` job then runs `tests/install/run_standalone_photo_attachment.py` against the disposable
installed core and selected public checkout: actual CLI attach, repeat, dormant restore reconciliation,
revocation, ordinary typed ingress and a tested incompatible-candidate rollback.

## Shadow Mode

Not run. Cutover went ahead without it; see [Shadow Period](deployment.md#shadow-period).

## Dashboard browser checks

Build the production site, install the browsers with `bunx playwright install --with-deps chromium firefox webkit`
and run `bun run test:dashboard` from the repository root. Each engine opens a new browser context pointed at a
loopback core listener, temporary SQLite data, and a controlled owner service. The smoke journey checks summary
values, navigation, refresh, phone drawer focus, 320-pixel reflow and automated accessibility rules.

## Shared Link Acceptance

Run the reader and delivery checks together in Bash.

```sh
bun run test --maxWorkers=2 --reporter=verbose \
  tests/contract/{x-reader-timing,social-instagram,social-reader-chain}.test.ts \
  tests/contract/{autofetch,social-service,media-turn}.test.ts tests/replay/social-reader-uat.test.ts
```

Seeds `x-580-v1`, `7401` and `ReelSeed01` control delays, refusals, page text and route data.
Check cancellation, fallback, shared lookups, repeat suppression, caption handling, diagnostics and
delivery counts. No public posts are fetched.

With the [local test gateway](#group-context-acceptance), run
`bun run test --config vitest.uat.config.ts link-notices --reporter=verbose --silent=false`.
The synthetic `ReelSeed01` page exercises replies and notices in English and Malay. The independent
grader rejects unsupported upload suggestions, invented access rules and claims to have watched a blocked
video. An ambiguous error must stay neutral.

## Visual Acceptance

Run `bun run test:visual` from a frozen install with Playwright Chromium and the
[loopback models](#group-context-acceptance). The command runs the transport, intake, permission and
replay tests before the live cases. It prints the Git revision, seeds, per-case observations and verdict.
A skipped test, missing suite or failed comparison fails the run. Missing dependencies are blocked.
Never use a production credential. Use only temporary storage, the example character and a fake gateway.

- `vision-579-v1` draws and verifies four PNGs in an offline browser. The crowd has 40 figures. A blue
  cap moves from row 3, column 4 to row 2, column 8, or is absent. A separate chart tests 73 and VEXLUM.
  Only the test and grader use the answer key. The report omits provider content and image bytes.
- Compare final answers with the hidden facts. The separate grader checks phrasing and free responses.
  The same file must give the right count and position. Verify direct, quoted, linked and failed reads.
- The focused reader exercises the Gemini client with a test transport. It checks the exact PNG and
  untrusted question before sending those parts to the loopback vision model. To test a Gemini service
  directly, set `AIRA_UAT_WATCHER` to its test model on `http://127.0.0.1:8317/v1beta`. An unavailable
  selected service blocks the run. No test automatically switches providers.
- `video-560-v1` checks a synthetic watcher response and live replies. Verify a bare share, a clipped
  answer about the ending at 0:42 and a clip with no observed times. Never guess a timestamp.

## Group Context Acceptance

Use a loopback OpenAI-compatible test gateway with a test credential in `AIRA_UAT_KEY`. Keep production
accounts and real chat data out of this run. Set `AIRA_UAT_URL` to change the default
`http://127.0.0.1:8317/v1`. Select separate reply and grading models with `AIRA_UAT_MODEL` and
`AIRA_UAT_JUDGE`. The defaults are `gpt-6.3-astra` and `gpt-6.2-sol`.

```sh
bun run test tests/contract/group-context.test.ts && \
  bun run test --config vitest.uat.config.ts group-context --reporter=verbose --silent=false
```

Seed `group-578-v1` runs two phrasings each for directions, arithmetic, attribution and a two-topic recap.
Two controls disable chaining or inject a conflicting venue in another chat. Each case starts fresh storage,
the example character and a simulated gateway. Only the grader sees the acceptance criteria. The test checks
the final bubbles for required and forbidden tokens and grades paraphrases separately. A missing model,
invalid verdict or failed assertion fails the run. Record the revision and per-case checks with the PR.

[gap-767]: https://github.com/TolongLabs/AIRA/issues/767

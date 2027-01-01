# Owner Site

The existing owner site, revamped as the chatbot's console, with a character studio added.

[Agent controls](agents.md#operator-controls) use the protected core prefix. Old Notices links open Routines.

## At a Glance

| Item            | Value                                                                                       |
| --------------- | ------------------------------------------------------------------------------------------- |
| Front End       | The existing React app, kept, in `site/`                                                    |
| Design Contract | [The AIRA web design contract](../DESIGN.md)                                                |
| Reach           | Private network only (loopback or Tailscale)                                                |
| Chatbot Data    | Read and written through the core's API                                                     |
| Owner-Tool Data | Host service through the same-origin owner API, with core-managed market and routine writes |

## Scope Of The Revamp

| Page                  | Change                                                                                                                                                            |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Chats                 | Rebuilt on the settings hierarchy, with resolved settings and source levels                                                                                       |
| Studio                | Create and edit writable packs, manage expressions, preview the draft and select the pack in Chats (FR-41)                                                        |
| Settings              | Edits host profiles, voice and models. Market writes use the core handler                                                                                         |
| Dashboard             | Reads the host dashboard and checks resulting service states after actions                                                                                        |
| Library, Graph        | Read the host graph and library. Local media requests carry the owner header                                                                                      |
| Reminders             | The Cron page reads the legacy `/api/cron` job list, preserves custom schedules unless edited, validates intervals, and keeps core-managed `aira:` jobs read-only |
| Feedback              | No page in this change; maintainers use the protected API or CLI                                                                                                  |
| Markets, Agents, Send | Market edits check for stale data. Agents requires owner authentication. Send reconciles uncertain delivery                                                       |

![Which client and API each site page uses](../diagrams/site-pages.svg)

Every page follows the design contract's shell, palette, type system and shared components. A new component is
added to the contract before it is used.

## Core API

The core exposes the operations below on the private site listener. The table gives the classic route spelling.
The dashboard calls the same handlers under `/owner-api/core/`. With the dashboard entry selected, both paths
require the owner credential. Studio writes and configuration readback use the protected prefix exclusively.
See the [Studio contract](#character-studio-operation-contract) and [owner text contract](#confirmed-owner-text).

| Method | Path                         | Purpose                                           | Access | Handler             |
| ------ | ---------------------------- | ------------------------------------------------- | ------ | ------------------- |
| `GET`  | `/api/health`                | Readiness, version, active turns, per-role status | Read   | `src/api/routes.ts` |
| `GET`  | `/api/chats`                 | Chats with resolved settings and source levels    | Read   | `src/api/routes.ts` |
| `PUT`  | `/api/chats/:id/status`      | Switch one chat on (`active`) or off (`pending`)  | Write  | `src/api/writes.ts` |
| `PUT`  | `/api/chats/:id/label`       | Set or clear a chat's display label               | Write  | `src/api/writes.ts` |
| `GET`  | `/api/settings`              | Raw values at one level (`level`, `scope`)        | Read   | `src/api/routes.ts` |
| `PUT`  | `/api/settings`              | Set or clear one key at one level                 | Write  | `src/api/writes.ts` |
| `GET`  | `/api/characters`            | Loaded packs, plus the packs that failed to load  | Read   | `src/api/routes.ts` |
| `PUT`  | `/api/characters/:id/footer` | Set or clear a data pack's footer icon and labels | Write  | `src/api/writes.ts` |
| `GET`  | `/api/tools`                 | Tools grouped by feature, with modes and commands | Read   | `src/api/routes.ts` |
| `GET`  | `/api/turns`                 | Newest turn rows, newest first                    | Read   | `src/api/routes.ts` |
| `GET`  | `/api/turns/:id`             | One turn with its model, tool and failure rows    | Read   | `src/api/routes.ts` |
| `GET`  | `/api/report`                | Latency, failure, cost and fallback figures       | Read   | `src/api/routes.ts` |
| `GET`  | `/api/memory`                | One chat's memory items (`chat` is required)      | Read   | `src/api/routes.ts` |
| `GET`  | `/api/feedback/:id`          | One report's answers beside its referenced turns  | Read   | `src/api/routes.ts` |

- Requests are JSON with a declared content type. Other content types are refused.
- The Origin and Host headers are checked on every write.
- Routes that read another chat's memory do not exist. The chat id is required.

### Serving The API

- The core starts the API on `site.port` (default 9890). Compose publishes it only on the configured private
  address. The gateway uses a separate listener.
- The dashboard checks the owner token for API access. Host and Origin checks also apply.
  In classic mode, legacy core operations under `/api/` retain their private-network access behavior.
- Only the write paths accept `PUT`. A wrong method on a known route gets 405 `method_not_allowed`, and a path the API
  does not know gets 404.
- Answers are JSON. A bad query gets 400, an unknown id 404, a body over 16 KB 413 `body_too_large`, and a write
  that is not JSON 415. An error body is `{ "error": "<reason code>" }` and never holds message text.

![One site API request, from route check to record](../diagrams/site-api.svg)

### Read Routes

The owner `GET /api/tools` response retains `features` and adds `socialCapabilities`, keyed by
`features.social` and `features.autofetch`. Each list contains enabled platform IDs, display names and
their operation labels, derived from server dispatch and attachment eligibility. Chat settings show both
lists as nested platform switches under their respective main toggles. Each row shows the platform name,
operations, effective value and source. An editable chat override can be cleared with Use inherited.
Read-only rows preserve the saved override. The main switch
disables all nested controls while off, preserving their settings. If Social posts is off while Media
watching is on, the YouTube row explains that its saved value still applies to intake. Writes and clears use validated
`PUT /api/settings` and create the usual `setting_change` record. Show the YouTube exclusion, loading, empty and unavailable states.
Both active DMs and groups can opt in to media delivery and configure its nested switches. The catalog describes installation-wide support. Effective values and
inheritance still come from `GET /api/chats` and writes use the existing settings endpoint.

| Route                   | Answer                                                                                                                                                                                                                                                                                         |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/health`       | `status` (`ready` or `starting`), `version`, `activeTurns`, and per model role whether it is configured and whether its breaker is open                                                                                                                                                        |
| `GET /api/chats`        | `chats`: each chat's id, WhatsApp id, type, storedLabel (editable), label (falling back to `channel_directory.json` by `waId`, or `identity.display_name` for DMs, when empty), status, and every setting key with its value and the level it came from                                        |
| `GET /api/settings`     | With `level` and `scope`: the raw values set at that one level. A bad level or scope gets 400                                                                                                                                                                                                  |
| `GET /api/turns`        | The newest turn rows, newest first, at most `limit` (default 50, at most 200), optionally for one `chat` and `before` a time. A `limit` outside 1 to 200 gets 400 `invalid_limit`; a `before` that is not an ISO-8601 timestamp gets 400 `invalid_before`                                      |
| `GET /api/turns/:id`    | One turn row with its model calls, tool calls and failure rows. The id is URL-decoded; a malformed escape gets 400 `invalid_turn_id`                                                                                                                                                           |
| `GET /api/report`       | The figures of `bun run report`, always over the last 7 days, read from the newest verified snapshot. With no snapshot it gets 404 `no_snapshot`                                                                                                                                               |
| `GET /api/memory`       | With `chat` (required, else 400): that chat's memory items: id, kind, subject, key, value, status, updated time                                                                                                                                                                                |
| `GET /api/characters`   | `characters`: each loaded pack's id, display name, aliases when configured, source (`repository` or `data`) and languages. `faults`: each pack that did not load, with its id and reason. Each pack also carries its `toolFooter`. `footerKinds` lists each footer kind with its default label |
| `GET /api/tools`        | `features`: tools grouped by feature `key`, each with `name`, `mode` (`implicit`, `explicit` or `both`) and slash-prefixed `commands`, read from the registry                                                                                                                                  |
| `GET /api/model-status` | Per reply model role (`main`, `fallback`): a live check of its endpoint and key, its newest model call, and its balance where the provider reports one. Served only as `/owner-api/core/model-status`. See [Model Status](#model-status)                                                       |
| `GET /api/feedback/:id` | One report by `report_id`: state, issued and received times, checked answers, and the existing turn records named by `turn_ids`. It never returns `ref`; unknown ids get 404. Answers are untrusted text and never enter a model prompt                                                        |

### Model Status

The Models tab of Host Settings shows, on each reply model card, whether that model can answer now, and its
balance where the provider reports one. `GET /owner-api/core/model-status` (owner token required) answers `roles`,
one entry per role that has a model set (`main`, then `fallback`). Both roles are checked at the same time:

- `check`: a live request with the role's own key, at most once a minute per role; `?refresh=1` asks again, at most
  once every 10 seconds. `ok` on a 2xx answer, `auth_failed` on 401 or 403, `unreachable` on a timeout (5 seconds),
  a network error or any other status, and `unsupported` when there is nothing to check: the subscription
  transport, a role with no credential, or a provider such as `aira-router` with no check of its own. Anthropic is
  checked with `GET <baseUrl>/v1/models`; OpenRouter with `GET /api/v1/key`; any other OpenAI-compatible endpoint
  with `GET <baseUrl>/models`, which some servers answer without checking the key. Redirects are not followed, so a key
  never reaches another host. The check is free: it never calls a model.
  On a standalone installation only `?refresh=1` makes the live request. Without it, the core returns the last check of
  this process, or `unsupported` with the detail "Not checked yet", and contacts no provider.
  The standalone answer also names `revision`, the model revision that process runs, or `null`.
  A host-managed answer names `appliedAt`, when that process applied its configuration. The page shows it only on the
  cards of settings with the same `appliedAt`. For any other it shows no status and reads the settings again.
  A standalone configuration answer carries `cachedStatus: true` when the core serves
  `GET /owner-api/core/model-status/cached`, which answers like a plain read and can never make a live request. The page
  reads status by itself only there, and not at all without that flag, because an older core checks the provider on a
  plain read. A legacy core answers that address with 404. A card shows a status only for its own model ID.
- `lastCall`: the newest `model_call` row of that role (`at`, `ok`, and its `failureKind` when it failed), or `null`.
- `balance`: OpenRouter only. `remainingUsd` (credits less usage) comes from `GET /api/v1/credits`, which OpenRouter
  may refuse to a key that cannot manage the account; `keyLimitRemainingUsd` and `keyLimitReset` (an interval such as
  `daily`) come from `GET /api/v1/key` when the key has its own limit. Each part is shown when its source answers.
  Absent for other providers, which offer no balance to an ordinary key.

The answer never carries a key, a raw provider message or a response body: `detail` is one of a fixed set of plain
phrases. The card shows the check as a status label (Working, Key rejected, Not reachable, Not checked), the last
call's time and outcome, and the balance when present, with a Refresh status button. A role missing from the answer
shows no status line (its card already says Not configured), never a lasting Checking. A failed status request leaves
the configuration cards in place and says the status is unavailable, also above a status shown earlier. Failures use
the dashboard's down colour; the text always names the state.

### Write Routes

| Route                            | Body                                                                                                           | Answer                                          |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| `PUT /api/chats/:id/status`      | `{ "status": "active" }` or `"pending"`; activation may add a [character choice](#activation-with-a-character) | `chatId`, `status`, and `changed` true or false |
| `PUT /api/chats/:id/label`       | `{ "label": string }` (trimmed, max 120 chars)                                                                 | `chatId`, `label`, and `changed` true or false  |
| `PUT /api/settings`              | `{ "level", "scope", "key", "value" }`; `value: null` clears the row                                           | `level`, `scope`, `key`, `value`, `changed`     |
| `PUT /api/characters/:id/footer` | `{ "icon"?, "labels"?: { "<kind>": string or null } }`; `null` clears a key                                    | `id`, `toolFooter`, `changed`                   |

A standalone installation also takes an optional `characterRevision` on `PUT /api/settings`, with the key
`character` and a pack id as `value`. It is the pack `revision` that the owner reviewed. The transaction that writes the
setting compares it, after `expectedRevision`. A revision that cannot be computed in full is refused with 409
`unverifiable_character`, and a different one with 409 `stale_character`. A refused write changes nothing. With
another key or a `null` value it is 400 `invalid_body`. A host-managed installation does not accept it: 400
`invalid_body`.

The dashboard footer editor reads `GET /owner-api/core/characters/:id/footer` for `id`, `toolFooter` and
the full pack `revision`. Its `PUT` to the same path includes `expectedRevision`. A missing revision returns 428. A stale revision returns 409 and preserves the local draft until the owner chooses to reload. The Studio
writer verifies the resulting pack and returns the saved footer, revision and `changed`. A no-op leaves the
revision and audit count intact. The classic direct API still accepts its original request shape.

- The footer route edits `toolFooter` in a data pack's `card.yml` in place, keeping its comments. A repository pack
  gets 409 `pack_read_only`; a card that does not parse or validate gets 409 `pack_unparseable`, and nothing is
  written. A label or icon that breaks the footer rule ([Prompt Engine](prompt-engine.md#tool-footer)) gets 400
  `invalid_footer`; a kind that is neither a tool name nor an intake kind gets 400 `unknown_footer_kind`. Inside
  the one writer lock the file is written to a temporary file and renamed over the card, and one `setting_change`
  row per changed key is written with target `pack`. If writing the `setting_change` audit rows fails after
  replacing `card.yml`, the previous `card.yml` bytes are restored before the error propagates. If the saved pack
  then fails to load, the old file is put back and the inserted `setting_change` rows are deleted; reload failure
  returns 409 `pack_unparseable` if the pack had a pre-existing load fault not caused by the footer edit, or 400
  `invalid_footer` otherwise. Packs reload on every turn, so the next turn uses the new labels.

- A write needs `Content-Type: application/json` (else 415) and a body of at most 16 KB (else 413 `body_too_large`)
  that the route's schema accepts (else 400). Only `PUT` is accepted on a write path (else 405). An unknown chat
  gets 404. A chat id in a path is URL-decoded; a malformed escape gets 400 `invalid_chat_id`.
- `Host` must be an IP address or `localhost`, with a port. Any other name gets 403 (`origin_refused` on a protected
  route, `host_refused` on a classic `/api/` write), so a page that rebinds its own name to the private address cannot
  reach the API.
- A request that carries `Origin` gets 403 `origin_refused` unless that origin is the API's own (`http://` and the
  request's `Host`) or is listed in `site.allowedOrigins`, which is empty by default. A request with no `Origin` is
  accepted when `Host` passes the check.
- `PUT /api/chats/:id/status` with `status: "active"` requires the chat to have a loaded effective `character`;
  otherwise it is refused with 400 `missing_character`. Switching to `"pending"` is always accepted.
- A setting is checked as start-up checks it: a known key, a valid scope for its level, a value its schema accepts
  (else 400 `invalid_setting`), and for `character` a pack that is loaded (else 400 `unknown_character`; the pack
  loader's message never reaches the client). A chat scope that does not exist gets 404. Clearing a value restores
  inheritance from the level above. `PUT /api/settings` clearing `character` (`value: null`) at `chat` level on an
  active chat whose inherited `character` is unset or not loaded is refused with 400 `missing_character`.
- Every applied change writes a `setting_change` row with actor `site`. Setting the status or label a chat already has
  changes nothing and writes no row. Setting a chat's label writes a `setting_change` row with key `label` and `NULL`
  values so label text never enters the log. A status or setting write that changed something also calls `onWrite`,
  which rewrites the gateway's `chats.json` flags; a write that changed nothing rewrites nothing. Writing the global
  `character` key also rewrites the gateway's unavailable line for that pack.

### Activation With a Character

In a standalone installation, `PUT /api/chats/:id/status` with `status: "active"` also accepts `character`,
`characterRevision` and `expectedRevision` together. The three fields are all present or all absent, and `"pending"`
refuses them, else 400 `invalid_body`. A host-managed installation accepts none of them: its body stays
`{ "status" }` alone, and anything more is 400 `invalid_body`.

`characterRevision` is the opaque pack `revision` that the owner previewed. A standalone `GET /api/characters`
returns it for each pack; a host-managed one omits it. It covers the pack's source (bundled or uploaded), its id,
`card.yml`, `moods.yml`, `lines.yml` and every sticker a mood names: all that the pack loader reads. Other files in
the folder do not count. A pack whose revision cannot be computed in full has none. It is separate from the Studio
revision.

`expectedRevision` is the chat's opaque `activationRevision`, which a standalone `GET /api/chats` returns for each
chat and a host-managed one omits. It covers the chat's `settingsRevision` and its newest status change, so turning
replies on or off makes an older preview stale. `settingsRevision` does not change. `GET /api/chats` reads the newest
status changes of all listed chats in one query.

One transaction writes the chat-level `character` and the active status, with their `setting_change` rows. The write
is refused whole, and neither value changes, when, checked in this order:

- the pack is no longer loaded: 400 `unknown_character`;
- the pack's revision cannot be computed in full: 409 `unverifiable_character`;
- the pack differs from the preview: 409 `stale_character`;
- the chat is not pending: 409 `chat_not_pending`;
- the chat's settings or status changed: 409 `stale_revision`;
- the pack lacks lines that an enabled feature needs: 400 `pack_lines_missing`.

The core never substitutes another pack. A choice made without this write changes no chat, and a write for one chat
changes no other chat. An activation sends no message.

The site is the owner's console on the private network, so it may show a chat's WhatsApp id. Record tables and logs
still never hold one.

## Hierarchy Editing

- Feature switches show registry-derived Implicit, Explicit or Both chips, with hover and keyboard-focus tooltips.
- The Chats page shows, for each key, the resolved value and a marker: inherited from global, inherited from chat
  type, or set here.
- Setting a value writes one row at the chosen level. Clearing it deletes the row and restores inheritance.
- Feature switches are listed as a group with their inherited state.
- The Replies switch requires a loaded effective character to activate a chat. An active chat can always be switched off.
  A pending standalone chat has no Replies switch: Chat Settings activates it only through
  [the preview](#starter-selection).
- A change that binds a chat to a pack that is not loaded is refused with 400 `unknown_character`.

## Character Studio

The catalogue at `/characters` lists loaded packs and reports load failures. Create a writable pack or copy
a repository example, then edit its card, moods, lines, expressions and tool footer. The editor previews the
draft prompt and opens a separate simulator tab. The owner can select a saved pack in Chat Settings.

### Starter Selection

`example` is the bundled starter: the pack with that id and `source: "repository"`. One rule decides where it is
offered in a standalone installation, and every picker uses that rule: Character Studio with its Import source and
Simulator lists, the chat picker, Assign Persona, Chat Defaults and activation.

- **Standalone:** the starter is always offered, last in the list, with the label "Example · starter". This is the
  exception to the host rule, because a new installation has no other pack.
- **Host-managed:** nothing changes. The chat picker and Chat Defaults hide the starter unless it is the current value
  of that scope, Studio hides it, and Assign Persona keeps listing every loaded pack.
- An uploaded pack with the id `example` is an ordinary pack in both modes.

The label is presentation only. The id, the display name and the identity text of the pack do not change.

Chat Settings activates every pending standalone chat through one block, so the character and the status are one
write. Choosing a character in the Character tab of such a chat stages the same preview and writes nothing. The block
preselects the chat's effective character when that pack is loaded. Before activation, the owner sees a read-only
preview: the pack's display name, id, languages and source. Selecting or previewing a pack activates nothing. The
preview holds the pack's revision and the chat's `activationRevision` from the moment it was made. If either changes,
or the pack disappears, the form keeps the choice visible, says why and asks the owner to choose again.

- The block stays while an activation is unanswered or unread, whatever status the page holds by then.
- Activation is disabled while any read of chats or characters is out, and after such a read fails.
- Each character action on a chat (a choice, a clear, a draft applied or discarded, a Reload) has a number. An action
  that a newer one has overtaken by the time its status reread ends neither stages nor writes, and says nothing. Leaving
  the chat's page overtakes every action still out.
- An activation refusal is worded about the past, so that it stays true whatever a later read shows.
- A refusal has a readable `error` code only when the server itself supplied a nonblank one.
- A standalone page orders its reads by when they started; a host-managed one drops a read that a newer one has
  replaced. In standalone, a success newer than the last success is applied even when a newer read has
  failed; that failure stays reported and keeps activation disabled. An older success never replaces a newer one.
- Only a 400 to 499 answer with such a code is a refusal. The refusal and its preview stay, unchanged and
  also on a chat that is active by then, until the owner has asked for Reload and both reads made after it succeed. A
  pending chat then needs a new choice; an active one closes the block.
- The chat header says replies are on or off, or not confirmed while an activation is being sent, is unread or is
  refused and not yet reloaded.
- A receipt without `chatId`, `status` and a boolean `changed` leaves the result unknown.
- Any other answer, an unreadable or malformed one, a lost response or a network failure leaves the result unknown, not
  refused. The page says it is not confirmed, reads the chat again, offers Retry if that read fails and allows no
  activation until a read that started afterwards succeeds.
- The page says replies are on only after a read that started after the answer shows the chat active.
- An unknown result is a success only when a chats read and a characters read that both started after the answer show
  the chat active with the previewed id, and that pack with the previewed source and revision. A success settles the
  character drafts made before the activation was sent. Anything else that is active keeps the preview under the notice
  of another session's activation, which names the winner from that characters read.
- A finished activation clears its preview, so the next one previews the chat's character as it is then.
- A successful answer that is unreadable or malformed is a failed read: the page keeps what it had and reports it. A
  standalone chats or characters answer is malformed when any field Chat Settings uses is missing or of the wrong kind.
  That includes each setting it reads, with a source level that setting can have, and the two portrait flags.
  A failed refresh is reported on an active chat too, and on a pending one whenever the block is not on screen.

A platform switch that the tools catalogue advertises and the chat's answer does not hold is drawn off and disabled,
with that reason.

Every character write from a standalone Chat Settings page obeys the same rule, including a draft applied after a
conflict. Before it writes to a chat it shows as active, the page reads the status again. A chat that needs the block
gets the choice staged in the preview and nothing written; a clear writes nothing, says why and stays a draft. A clear
whose status read fails is not sent: the page reports the failure and keeps it as a draft. What that read returned stays
on the page even if a later read fails.

A conflicting character draft can be applied only while the preview accepts a choice. The picker and Apply use one
rule for that: no choice is accepted while another session's activation stands over a preview, also when Apply's own
status read is what shows it. A conflict closes only when its
own key was written, its choice was accepted or the owner discards it; a write of another key leaves it, and so does the
late answer of a write sent before the draft's own. Once a key is written, resolved or discarded, the late refusal of an
earlier write brings no draft back. A clear that writes nothing becomes a draft to inherit, whether or not one was
there. A draft that no refused write made, such as a clear that was never sent, is headed Unsaved Draft. After the
page is left, no late write tells the owner anything, and none is undone. A draft whose pack is no
longer loaded stays, says why and offers Discard.

A direct character choice on an active chat carries the pack `revision` that the page showed as `characterRevision`. A
successful chat read that no longer lists the chat ends a character action: nothing is written, and the page says so.

A character draft keeps the chosen pack's source and revision. Applying it first reads the characters again; a pack that
differs keeps the draft, says so and writes nothing. The write then carries the reviewed revision as
`characterRevision`, so a pack that changes while the draft is applied is refused too. That refusal, like
`unknown_character`, keeps the draft, and the page reads the characters again. A choice the preview accepts and a confirmed activation settle the character
drafts made before them. Discarding a draft also settles every application of it that is still out.

In standalone, a setting write is refused only by a 400 to 499 answer with the server's own error code. A transport
failure, any other failed answer, or a success without a readable receipt leaves it unconfirmed: the page says so,
settles no draft and reads again. A receipt holds the written `level`, `scope`, `key` and `value` and a boolean
`changed`. A status write follows the same rule, with a receipt of `chatId`, `status` and a boolean `changed`.

Chat Access has one outcome for a save from its editor and for its draft applied from the page. The editor stages the
value that was sent and shows the result of the newest write: saved closes it, refused and unconfirmed open its review
with that notice. Discarding the draft restores the current value.

In the chats directory, Assign Persona counts a write that is not confirmed apart from the failures, as "not
confirmed", and keeps its row selected. The directory reads chats with the checked reader, in the order the reads
started, and reads again after each bulk action. A failed read keeps the rows, the selection and the result, and offers
Retry.

Standalone Chat Defaults shows a settings snapshot only when it has a `revision`, `values` and every setting that
Chat Settings reads, each of its kind and from a level that the scope can have; an unset setting stays unset. A
malformed answer is a failed read. The page orders its reads by when they started, the comparison read and the read
after a save included. A failed read keeps the last good snapshot, says so and offers Retry until a later read succeeds.

Chat Defaults keeps drafts by key: a write of one key settles or replaces only that key's draft. A character draft
keeps the chosen pack's source and revision, and applying it follows the rule of Chat Settings: a fresh characters
read, then a write with `characterRevision`. A pack that differs keeps the draft, says so and writes nothing.

A preview that another session's activation overtakes stays on screen. It says that replies are on and which character
answers now, by display name and pack id, until the owner dismisses it.

Character Studio's Import source list and the Simulator's saved persona list follow the same rule in standalone; a
host-managed installation lists every pack there.

A shared picker changes a value only from its open list. Enter on a closed picker opens it. Its button never submits a
form, its highlighted option is the one the keyboard takes, also after the pointer moves, its list has an accessible
name and a disabled picker has no open list. The highlight and the focus follow one option by its value, chosen at
opening, when the options change. A list too long to show in full keeps a place for the highlighted option, which is in
view after opening and after an update. That place follows the option highlighted at opening, by filtering, by new
options or by the keyboard: moving the pointer neither scrolls the list nor changes which options it shows. It also
keeps the standalone starter visible at its foot until a filter is typed, without covering the focused option. A long
list without the starter scrolls its "more" note with its options. When new options put the one under the pointer past
the cut, it stays listed and highlighted. When too few options are left for the search field, the filter is cleared.

The [operation contract](#character-studio-operation-contract) describes validation, revisions, expression
conversion and recovery. The [state matrix](dashboard-state.md) identifies read-only sources and activation.

## Writes That Send Or Restart

The chat composer resolves one recipient and requests explicit confirmation. The core records a submission
before handing it to the gateway. The [confirmed owner text contract](#confirmed-owner-text) defines duplicate
and unknown outcomes. System service actions use the host owner service and verify the resulting unit state.

## Build

Vite builds the dashboard entry and eight classic HTML entries into the release image. The dashboard loads its
workspaces on demand. The [site build instructions](../../site/README.md) cover local setup and the preview.

## Serving The Site

- The selected dashboard entry sends `/` and `/app/` to `/overview`. Known deep links load the dashboard
  document. Legacy HTML bookmarks map to their corresponding destinations. Selecting the classic entry restores
  the original site under `/app/`. The [route matrix](dashboard-routes.md) lists both sets of paths.
- Standalone resolves a request to one file, once, and serves that file. The only HTML it serves is `preview.html`,
  so no spelling of a path serves a classic entry document. A known one redirects to its dashboard destination; any
  other returns 404.
- The redirect of a known document and the immutable cache header follow the resolved file, not the spelling.
- Static files support GET and HEAD. Fingerprinted files under `/app/assets/` use an immutable year-long cache.
  Other static files use `no-cache`. Unknown assets and API paths keep their error status.
- The browser stores the owner credential under `tolongai-token` and sends it in the `X-TolongAI-Token` header.
  A 401 prompts for the credential. Legacy token and theme migrations are scoped to their corresponding keys.
- Dashboard core operations use `/owner-api/core/`. Host-owned operations use `/owner-api/` on the same
  origin. The proxy streams protected media and uploads. On dev2 the core connects through a private Unix
  socket to the host owner bridge. The bridge checks that an anonymous settings request is refused.
- Gateway names can supply display names. Clearing an owner label keeps the stored label empty across new messages.
  Container installs expose only the gateway directory index to the core. The index refreshes after replacement. Each chat row includes the time of its latest inbound message, or null
  for a record with no inbound messages. Phone and linked-device identities remain separate unless verified.

Clearing a character at global, type or chat level must leave each active chat that uses that binding
with a loaded effective character. A more specific binding keeps its precedence.

## Owner Sign-In

The owner signs in with the host command `aira login`
([Deployment](deployment.md#owner-sign-in), [ADR-0218](../decisions/0218-sign-in-to-the-dashboard-with-a-host-cli-link.md)).
It prints a sign-in link: the site's `/app/` path with `#token=<owner token>`. On load, the dashboard reads a fragment
of that form before any request. It stores a token of 8 to 128 URL-safe characters under its existing storage key, then
removes the fragment from the address with `history.replaceState`. A sign-in fragment that holds no usable token is
removed and nothing is stored. No request URL ever carries the token. Other fragments, such as legacy bookmarks, are
left alone.

Without a stored token, a 401 opens the sign-in bar. It says: "Sign in: on the AIRA host, run `aira login` and open
the link it prints. Or paste the owner token here." The field is labelled **Owner token** and the button
**Sign in**. A wrong token is cleared on the next 401 and the bar asks again.

The owner token is the mode's existing credential. Legacy: `~/.hermes/brain/.site-token`, checked by the host owner
service on every request. Standalone: `<data>/standalone/owner.token`.

## Standalone Owner Authentication

The installation mode in [Deployment](deployment.md#installation-modes) selects one authority.
Legacy continues to verify the existing owner credential through the host owner service.
An unavailable legacy authority fails closed; the local credential is never a fallback.

A standalone core uses the dashboard entry and protects every `/api/` and `/owner-api/` route (including
the classic API spelling) with the existing literal Host, Origin and `X-TolongAI-Token` checks. Missing or
wrong credentials return 401. Denied Host or Origin returns 403. All protected responses use
`Cache-Control: no-store`. Only public static dashboard documents and assets are anonymous.
The token is compared in constant time and is never returned by an API. The local token cannot authorize
a legacy host operation; authenticated requests under `/owner-api/` outside `/owner-api/core/` return
503 `capability_unavailable` in standalone without contacting the host, including send, cron and settings writes.
Legacy route behavior remains unchanged.

The local owner token is 32 random bytes encoded as 64 lowercase hex characters in
`<data>/standalone/owner.token`, newline-terminated, created once and read without accepting a symlink,
non-regular file, incorrect owner, or group/other access. The private directory is mode 0700 and the
credential is mode 0600. Rerunning or repairing the installation does not rotate the token.
Invalid stored credentials fail startup rather than being replaced. Only the owner's explicit `aira login --new`
replaces it. The operator retrieves the credential only through the interactive CLI commands defined in
[Deployment](deployment.md#owner-sign-in).
The browser keeps the existing storage key and sends the credential only on protected requests.

Authenticated `GET /owner-api/core/health` retains its legacy envelope. In standalone it also includes
`schemaVersion: 1`, `installationMode: standalone`, `configuration`, `chatbot`, `chatbotReason`,
`repliesBlocked` and
`capabilities`. The boolean capability fields `hostOwnerService`,
`subscriptionRunner` and `fileBrowser` are false; the dashboard must not call absent services or treat those
capabilities as an error. `gatewayConnection` is true only while the attached Hermes route is connected.
The boolean `reportDocuments` describes a currently connected, explicitly document-capable typed route;
it is false for v1, text-only and disconnected routes. This is transport availability, not live send evidence.
The boolean `inboundMedia` requires the current negotiated direct-media route and an applied reader.
An explicit [image role](models.md#image-input) alone enables still images only.
It is false without either prerequisite and is not provider-call or live delivery evidence.
The boolean `scheduler` requires a ready chatbot and the current scheduler-capable route.
It enables the existing Reminders control, not a host cron dashboard or arbitrary scheduled sends.
Standalone model settings use the [typed owner operations](dashboard-state.md#typed-owner-operations), including
saved/applied readback after a controlled activation; the old host settings editor is not an authority in this mode.
A legacy response without the new fields selects the existing dashboard behavior.

## Standalone First Run

The standalone core marks its public static HTML document with a non-secret installation-mode
attribute. This lets the shell select its initial views before any legacy host request; it grants
no authorization and contains no capability or private state. The shell reads it once, when its code
loads. This is a limit by choice: without the attribute, only a refused host request could tell the shell its mode.
Legacy static documents remain unchanged, so their existing initial render and credential prompt
order are preserved. All actual readiness, capability and configuration data still requires the
protected owner API.

Both installation modes render the same Overview and the same seven destinations. Service Health, Chats,
Routines, Library and Activity keep their positions. One board component draws the cards; a host adapter and a
standalone adapter supply their data. The standalone adapter calls protected core routes only. It never calls a
host route, even to learn that the route is absent.

Each card shows exactly one state:

| State         | Meaning                                                              | Standalone example                         |
| ------------- | -------------------------------------------------------------------- | ------------------------------------------ |
| `loading`     | No answer yet                                                        | First paint                                |
| `ready`       | Data from an authenticated answer                                    | Chats, Activity                            |
| `empty`       | The source answered and holds nothing                                | No Chats Yet                               |
| `offline`     | The source exists and did not answer. A standalone card offers Retry | The core stopped                           |
| `denied`      | The source refused the credential (401) or the page's address (403)  | A replaced owner token                     |
| `unsupported` | This installation has no such source. The card names the reason      | Library; Routines without a host scheduler |

Standalone Service Health counts three units and no others: AIRA Core, Reply Model and WhatsApp Route. A unit is
online only when the authenticated health answer proves it: `status: ready` and no storage or character block for the
core, `hermes.state: connected` or a managed runtime that is `ready` and online for the route, and the table below for
the Reply Model. What is stored and what can answer are separate facts, so the first row that matches decides:

| Reply Model               | When                                                                                      |
| ------------------------- | ----------------------------------------------------------------------------------------- |
| **Inactive**              | No main model is loaded, and the stored configuration is `configured` or `setup_required` |
| **Changes Pending**       | `pending_activation`: an earlier revision can still run                                   |
| **Invalid Configuration** | `invalid`: an earlier revision can still run                                              |
| **Budget Reached**        | `repliesBlocked: budget_reached`                                                          |
| **Breaker Open**          | The main breaker is open, and no fallback is configured with a closed breaker             |
| **Setup Required**        | `setup_required` while a main model is loaded: the stored files are gone                  |
| **Active**                | Everything else: a stored and loaded main model that can answer, itself or by fallback    |

Only **Active** counts as online, and only a model that is not loaded is called inactive. The standalone health field
`repliesBlocked` names a fault inside the core that stops every ordinary reply while the service itself answers, or is
null. The first match decides:

| `repliesBlocked`  | When                                                                                      | Unit        |
| ----------------- | ----------------------------------------------------------------------------------------- | ----------- |
| `storage_failing` | A database write failed with an I/O error, and no reply has been stored since             | AIRA Core   |
| `no_characters`   | No character pack loads, or the character directories cannot be read                      | AIRA Core   |
| `budget_reached`  | The [monthly spend cap](models.md#spend) is reached, until the next month or a higher cap | Reply Model |

A stored reply is the only proof that messages can be stored again: a smaller row, such as the record of the failure,
can fit where a message does not. The words that a character sends at the cap or for a failed model are a stored reply
too. So after a repair the fault shows until AIRA next replies or restarts.

System, Service Health shows the same names: its chatbot reads **Not Replying** with the name while one of these, or
breakers that leave no model to answer, stop replies. A storage fault shows there also while no route is attached. A
route receipt that is invalid or names an unsupported adapter gives the WhatsApp Route unit that name, unless the
managed runtime is ready and online. That holds also while the Reply Model unit shows **Changes
Pending** or **Invalid Configuration**, which describe what is stored and not what runs. Settings that decline senders,
mute or pause chats are choices and not faults, so no unit reports them. Chatbot readiness follows from
[one rule](system.md#standalone-service-readiness) and is not a fourth unit. An unsupported integration is never counted
as offline. The destination of an unsupported card, reached from the card, the navigation or a direct URL, shows the
capability notice and makes no host request.

### Setup Progress

One compact strip above the cards names the next setup action. It is the only setup element on Overview. System,
Service Health repeats the same progress with the full list and the exact host commands, so the owner can resume
an interrupted step there. The dashboard does not run host commands.

`GET /owner-api/core/setup` returns the progress. Every milestone is computed from authoritative state on each read:

```json
{
  "schemaVersion": 1,
  "state": "open",
  "completedBy": null,
  "milestones": { "model": false, "whatsapp": false, "chat": false, "reply": "none" },
  "next": "model"
}
```

- `model` is true when an applied model revision runs. `whatsapp` is true when the route receipt is connected, or when
  the [managed runtime](whatsapp-runtime.md#pairing-states) is `ready`.
  `chat` is true when at least one chat is active with a loaded character.
- `reply` is `none`, `generated` or `sent`. `generated` means that a turn in an active chat returned a reply that the
  standalone route would send: it ended `delivered`, or `failed` with a fallback reply. A muted, declined or
  unanswered turn returns none, and so does the no-reply sentinel `NO_REPLY`. `sent` means that the typed delivery
  ledger holds a `confirmed` row for such a turn. Neither value says that a person received it. Both come from turn,
  inbound and delivery records, never from conversation rows, which are pruned earlier
  ([retention](records.md#retention)).
- A ledger row proves that the reply passed the delivery filter. A route without receipts leaves none, and the turn
  record keeps the reply's [length](records.md#turn-record) but not its text. A length of 0 or none recorded does not
  count. Neither does exactly 8, the sentinel's length, because an older row with the sentinel cannot be told from a
  reply that long. The next reply does.
- `next` is the first unfinished item in the order `model`, `whatsapp`, `chat`, `reply`, then `confirm`. It is null
  when `state` is `complete`.
- `POST /owner-api/core/setup/confirm` with body `{}` records the owner's statement that the reply arrived on
  WhatsApp. It needs `next: "confirm"`, else 409 `setup_incomplete`. Repeating it after completion changes nothing.
- A legacy installation answers 503 `capability_unavailable` on both routes, and its Overview never requests them.

The core keeps the record in the private file `<data>/standalone/setup.json` with `schemaVersion`, `state`,
`completedBy` (`owner` or `existing`) and `at`. The first start without a record decides it once, after both
listeners are bound and any requested model revision has committed
([controlled activation](dashboard-state.md#controlled-activation)). A rolled-back activation decides nothing. An
installation that then runs a model revision, has a connected route and holds an active chat with a returned reply
starts as `complete` with `completedBy: existing`; every other installation starts as `open`. Later starts never
re-evaluate it, so a restart cannot finish an open setup. Completion is permanent. A later outage shows on the Service
Health card and in System, not as a new setup.

When the milestones cannot be read at the first start, a later read or confirm makes the decision, without a restart.

A record that cannot be read or parsed is reported as 503 `setup_unavailable`; it is not replaced, and the strip
offers Retry without blocking the cards. A first write that fails does not stop start-up. The core keeps that decision
in memory, answers 503 `setup_unavailable`, and tries the write again on each later read or confirm. Only a missing
file is written. A file that appears meanwhile must be a valid record before the kept decision is dropped. If the
decision could never be stored, the next start decides again.

An installation from before this record kept only the length of a reply. If its only reply was one that the route
filters, such as a lone media line, it can start as `complete` although nothing was sent. This hides the setup hint and
nothing else: Service Health still shows whether the model, the route and a chat are ready.

The core keeps the last completion it verified while it runs. When the record can then no longer be read, the 503
`setup_unavailable` answer also carries `completed: true`. Overview hides the strip on it, also in a new tab, and
Service Health still shows the storage error. A restart with a damaged record knows nothing and says nothing.

The strip and the progress list follow these rules:

- With no chat known, the `chat` step tells the owner to message the bot first, then enable the chat with a
  character. This covers an empty, unavailable or malformed chat list. On Overview the strip and the Chats card use
  one checked read of that list.
- The next action also uses what the health and chat reads report. A model saved but not applied reads Apply, and a
  stored, complete model setup that does not run reads Restart. With `next: "reply"` and an empty sender list on every
  enabled chat, it reads Allow a Sender.
- When the progress and the chat list disagree on an enabled chat, Overview reads again once.
- `completedBy: existing` is not shown as a reply that the owner received. It reads as setup skipped because AIRA was
  already in use.
- The dashboard checks the shape of each setup answer, including that `next` is the first unfinished item. A
  malformed one is a failed read with Retry.
- Every view draws from one copy of the setup answers. A view shows only what was asked for since it opened.
- Readbacks and confirmations are ordered by when they were asked for. An answer older than one already applied is
  dropped, and a confirmation is followed by a fresh read. A confirmation hides no read that started after it.
- When a confirmation settles, stored or refused, the chats, health, model and activity readings on screen are read
  again too, so that no card contradicts the progress.
- A refused confirmation (409) retires the progress answers asked for before it, and withdraws the chat list on screen
  until it is read again. A completion that such an answer reports still counts.
- A confirmation succeeds only when its answer reports a complete setup. The owner is then told that setup is complete,
  and the focus moves to the page, because the strip and its button leave. The cards keep their width.
- Completion alone is permanent: the strip stays hidden afterwards. It counts as soon as any answer of the core reports
  it, also an overtaken or failed one or one sent under an earlier credential, and then no view offers the confirmation
  again. A later failed or malformed read still shows on Service Health with Retry, without the milestones of the
  earlier answer.
- Retry on any card or on the strip repeats every reading on the page, as a return to the window does. One reading
  repeated alone could contradict the others.
- The Service Health refresh control reads progress and diagnostics together. A failed health refresh withdraws the
  model roles and the Hermes receipt of the earlier answer.
- A 401 withdraws the standalone readbacks that came with the refused credential before the sign-in prompt waits.
  They are read again after sign-in. A confirmation that settles after a refusal restores nothing and holds back no
  newer read.
- While no owner token has been given, a card says Sign In Required. Its reads wait for the sign-in and are sent once
  with the new token, so each is read once. A limit on the wait for an answer starts again when a request is sent again.
- Each request belongs to the credential it was sent with. A late 401 for a replaced credential withdraws nothing
  and asks nothing: the request is sent again with the current one. A request asks for a sign-in once; when the new
  credential is refused too, its readbacks are withdrawn and the request fails. No request is sent again without one:
  a sign-in that stores nothing opens the prompt again. Several refusals at once share one prompt.
- A request marked to be sent once is never sent again. Its 401 is returned to the caller as a refusal, whether the
  credential was replaced or is refused. A refusal of the current one still withdraws the readbacks and asks for the
  sign-in, without holding the caller. Model writes, the live status refresh and access decisions use this.
- Every 403 is a refused address, whatever reason it names or fails to name. It says that the core refused the address,
  on every card, on Service Health and after a confirmation. It never blames the owner token.
- A failed confirmation is shown beside the setup steps, worded about the past: the core did not accept it, or it may
  not have been recorded. That stays true whatever is read later and under whichever credential, so the words go only
  with completion or a new confirmation. They survive a page load in the same tab. They also show while
  the progress itself is loading or unavailable, and only the last confirmation can set them.
- A sign-in in another tab answers the prompt that is open here, and the waiting requests go on with it. Every
  credential change there also retires the milestones of the reads and confirmations that are out here and reads again.
  A confirmation that hangs holds its button only under the credential it was sent with. One that is sent again after a
  sign-in keeps its button busy.
- The host commands on Service Health name `--protocol v2` for a typed route, because the host command refuses to guess.
  It shows no command while health cannot be read.
- A settled confirmation makes every mounted view of setup progress read again, also when its own view was left.
  Another browser tab reads it when its window gains focus.
- The health and activity answers are checked like setup answers, and on a host-managed Overview the host's
  services and library counts are too. A malformed or truncated success shows the unavailable state, never zero. That
  includes a connected route without its receipt, a date that does not exist, a day counted twice and any range other
  than the 13 weeks that the core calculates, from the Sunday twelve weeks before the week of `today`. It also includes
  a blank service state and a library count that is not a whole number of zero or more.
- Standalone has no send form: `/chats/<id>/send` and its `settings#send` form show the capability notice under the
  page heading Send Message. Skip to Content moves the focus and leaves the address, so the view stays.
- `/chats/requests` is the [Requests page](access-requests.md#requests-page) of the managed runtime.

### WhatsApp Connection

Standalone Service Health holds one WhatsApp Connection pane below the setup list. It uses only the
[managed runtime's owner routes](whatsapp-runtime.md#owner-routes). The Hermes Route pane stays below it as the
advanced path. A legacy installation shows neither pane and requests no such route.

| State               | The Pane Shows                                                                                     | Actions                 |
| ------------------- | -------------------------------------------------------------------------------------------------- | ----------------------- |
| `absent`            | The host commands `aira whatsapp prepare --dry-run` and `--apply`, each with a copy action         | Check Again             |
| `prepared`          | The account warning and the steps on the phone                                                     | Show Code               |
| `awaiting_scan`     | The code, the steps on the phone and the remaining time as text                                    | Cancel                  |
| `linked_unapproved` | The linked number, and the question whether it is the bot's number                                 | Confirm, Cancel         |
| `ready`             | The linked number, `Online` or `Offline`, and that AIRA stays silent until the owner allows a chat | Unlink                  |
| All others          | The reason in words                                                                                | New Code or Check Again |

- **One state:** the pane's state lives in one place for the page, not in the pane. It belongs to the credential, so
  leaving Service Health and coming back keeps an action that is still out and a result that is still unresolved. A
  refused or replaced credential clears the number, the code, the notice of an earlier result and the lock.
- **Order kept apart:** what orders answers does not depend on what is shown. A failed read hides the state and keeps
  the last accepted generation with its request number, the open attempt with its earliest expiry, the code request that
  is out and an owed notice. Damage, a refused or replaced credential and leaving the pane reset the first three; an
  owed notice goes only with the credential.
- **Reading the state:** the pane reads the state on load, on focus and after each action. It reads once a second only
  in `awaiting_scan` or while a settled action waits for a read, and only while the page is visible. In `ready` and
  offline it reads again every five seconds until the runtime is online, the page is hidden or the pane closes. Both
  looks follow the last good state and go on across a failed read. The once-a-second look ends at the attempt's earliest
  expiry; while the last good read still says `awaiting_scan` after it, the pane reads every five seconds. Damage ends
  every look, also the one for a settled action, and so do a hidden page and a closed pane. A refused or replaced
  credential ends the two looks at a state.
- **Order:** requests are numbered as they start. An action and its answer count by the action's own number and the
  credential it was sent with. An answer is never applied over the answer to a request that started later. A read that
  started after an action and is still out when the action's answer is shown is taken only with a higher generation. A
  refused or lost action shuts out only reads that started before it. An action that a later answer overtook still
  settles and reports its result, but its state is not shown. A Cancel that answers with anything but its own attempt
  cancelled always says that the state changed elsewhere, also when the next read shows the same state. An older
  generation is dropped only when its request was out together with the one shown: a read that started afterwards is
  taken whatever its generation, as after a restored or replaced record.
- **Checked answers:** a state or code answer that is malformed, truncated or inconsistent is a failed read, never a
  state. It has no field outside its schema. A time is a full ISO 8601 instant in UTC on a real calendar day. An open
  attempt has an id and an expiry; a generation is a safe integer whose successor is one too; `absent` and `prepared`
  have neither an attempt nor an account; `account` appears in `linked_unapproved` and `ready` only; only an ended state
  has a reason; and `modules` has `size` times `size` bits. An action's answer must also fit what was asked: Show Code
  gives `awaiting_scan` with the next generation, Confirm gives `ready` for that attempt and the account that was shown,
  Cancel leaves that attempt neither open nor waiting, and Unlink gives `unlinked` with the next generation, or `absent`
  unchanged. Any other answer is malformed.
- **Code:** the pane requests it for the open attempt, again after its own expiry, and draws it as inline SVG with dark
  modules on white and a four-module border in both themes. The accessible name is `WhatsApp Pairing Code`. The pane
  discards the code when the state changes, the attempt ends, the code or the attempt expires, the page is hidden or the
  pane closes. At the attempt's expiry it starts no request and drops an answer that is still out. An answer that
  arrives after its own expiry is never drawn. The code never enters the URL, storage, a title, a log, the clipboard or
  a download. The code request is sent once: a sign-in does not repeat it, and the next state read decides whether to
  ask again. `code_pending` and `code_expired` are quiet. Any other failure of the code request shows its reason where
  the code would be, with Retry, and the pane does not ask again until then.
- **Time:** the time left is the server's expiry minus the `Date` header of the same answer, counted on the browser's
  monotonic clock from the moment the request started. Neither a slow answer nor a wrong browser clock extends it. The
  expiry timer is rounded up and is armed again after an early call, and the deadline is checked before a code is drawn.
- **Actions:** each action sends the generation or attempt the owner saw. The pane never confirms an attempt or account
  other than the one shown, and the Confirm control names the number. A control is replaced when its attempt changes.
- **Refused and unknown results:** a 4xx refusal shows its own reason at once. The reason stays until a state read that
  started afterwards succeeds; only then does the pane also say that the state changed elsewhere and that the current
  state is shown. A Cancel that another attempt has overtaken says the second only. That notice stays owed until it has
  been shown, and no action is allowed before. A 5xx, lost or malformed answer to an action is an unknown result, and
  the pane says so. After either, no action is allowed until that later read succeeds. A request with no answer in 15
  seconds is lost. One action is out at a time, also across leaving and coming back. The pane never repeats an action
  itself, also not after sign-in: an action answered 401 is not sent again, and the pane says that the action was not
  sent and asks the owner to sign in and try again. That notice belongs to the refusal that caused it: it goes with any
  later refused or replaced credential, and a 401 that arrives after the owner has signed in again says nothing. Like
  every notice already read, it also goes when the pane shows another state or attempt, or closes.
- **Two tabs:** the rules above hold when another tab cancels, confirms, unlinks or starts an attempt.
- **Unlink:** it asks once in the shared confirmation dialog. Afterwards the pane tells the owner to remove the device
  under **Linked devices** on the phone. When another tab removes the link while the dialog is open, the dialog closes
  and focus moves to the pane heading.
- **Setup:** when an action settles, also after the pane has closed, every view of the pairing state and of setup
  progress reads again. Setup progress also reads again when the pane finds the state damaged, when the damage is
  lifted, when the state differs from the last one it knew, also across a failed read, and on the first successful read
  after a failed one, also when no state was known before.
- **Errors:** `whatsapp_unavailable` from any of these requests replaces the pane at once, whatever else is out: the
  number, the code and every control go, and only a read that started afterwards brings them back. It says that the
  private WhatsApp state is damaged or was replaced and that AIRA changed no file. It tells the owner to restore
  `standalone/whatsapp.json` and `standalone/whatsapp-link.token` from one backup, or to move both aside to link again,
  then to restart AIRA and run `aira whatsapp prepare --apply`. An unreachable core offers Retry.
- **Failures:** a failure is classified before its reason is read. A 401 refuses the credential. Every 403 is a refused
  address: the pane says so as Setup Progress does, for reads, the code and actions, never as damage or a quiet wait,
  and never blames the owner token. Then `whatsapp_unavailable` is damage, and then `code_pending` and `code_expired`
  are quiet. A code request that fails after a failed state read, while its attempt is still open, still shows its
  reason once the state is read again. A refused credential withdraws the state, the number and the code at once, then
  follows the shared sign-in. A pending answer restores nothing.

The phone steps are one ordered list: open WhatsApp on the bot phone, open **Settings**, then **Linked devices**, then
**Link a device**, and scan. The warning says that WhatsApp can restrict automated accounts and advises a dedicated
number. The remaining time is text, updates each second, and is announced only at the start, at 30 seconds and at the
end, once each. Each attempt is announced anew, also when the words are the same. The time and its announcements follow
the kept expiry through failed reads, and a failed read does not announce an attempt again; damage and a withdrawn
credential end them. Focus moves to the pane heading when a state replaces the focused control, the damaged state
included. At every width the Hermes Route pane is below the WhatsApp Connection pane, in the same column.

The WhatsApp Route unit in Service Health is online when the Hermes route is connected or the managed runtime is `ready`
and online. The reported chatbot is also `ready` for a managed runtime, by the rule of
[Standalone Service Readiness](system.md#standalone-service-readiness). When only the pairing read is answered
403, the whole card says that the core refused the address.

The example pack is the only character of a new installation, and [every picker offers it](#starter-selection). Service
Health sends the owner to the Chats directory for this step: open the chat, go to its **Access** tab, choose its
character, check the preview, then **Turn replies on**.

The model step links to the
[shared model editor](dashboard-state.md#shared-model-editor), where the typed
standalone model revision form replaces the legacy host editor. The form distinguishes saved, applied,
invalid and pending revisions and displays recoverable activation failures. It never retrieves raw
credentials; empty key input means unchanged and a deliberate clear removes it from the saved revision.
When the protected model DTO advertises the optional media role, the existing Host Settings form offers
a separate Gemini model ID and write-only key with enable/disable and saved/applied readback. Omit the
control and the edit field on an older core. A configured watcher does not enable inbound transport or
other legacy controls.

The Hermes panel in Service Health shows the verified profile/version/route receipt if available and exact host CLI
dry-run and apply instructions. It does not run host commands. Refresh the authenticated health
readback after the operator runs them. New chat identity appears as pending and the owner must select
a character and enable the chat. Standalone gates legacy-only library, market, routine, file/send and
host-settings views using authenticated capabilities; the navigation still lists them. The Agents tab and page appear
only while health reports `capabilities.agents: true`, and the Agents switch then appears for direct messages and in
the Global and Direct Messages defaults, never for groups. With `agentsReason: agents_transport_missing` the page says
that no connected Hermes profile offers Agents. All standalone views share one answer: the newest success counts, a
failed health read keeps it, and a refused or replaced credential withdraws it. Before any answer, after a failed read,
the page asks for its own list and shows the result.
Preserve all legacy views when the standalone DTO is absent. A direct unsupported link shows an explicit capability-unavailable
message, not fake empty data. The existing sign-in prompt includes the standalone TTY reveal path
and the existing legacy credential path. See [dashboard design](../DESIGN.md#standalone-first-run).
The standalone chat and defaults forms keep character, language, text length, context, memory recall,
tool limits and supported text features. They hide controls for unproven adapter operations (stickers,
reactions, group admission overrides, scheduled messages, media, host tools and external delivery), and
describe the transport limit and Hermes-owned group admission on those forms. The existing Reports control
is visible only when the authenticated `reportDocuments` capability is true. The existing media control
requires authenticated `inboundMedia`, and Reminders requires authenticated `scheduler`. Legacy controls are unchanged.

## Portable Integration Decisions

Standalone does not acquire the legacy host's authority simply by enabling a dashboard control. The current
decisions below separate core-owned candidates from host-dependent integrations. None of these candidates
is enabled by the evaluation; each needs a separate contract, owner choice and verified acceptance.

| Area                                              | Decision and prerequisite                                                                                                                                                                           |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Host owner service, direct sends and file browser | Keep legacy-only. A portable companion would need explicitly scoped operations and separate credentials, rather than proxying arbitrary host paths or commands.                                     |
| Subscription runner                               | Keep legacy-only. It depends on the existing host account and process lifecycle.                                                                                                                    |
| Agents                                            | Standalone runs it in direct messages on an attached Hermes profile ([ADR-0249][agents-adr]).                                                                                                       |
| Lessons, library and markets                      | Local SQLite lesson storage and stateless quote/analysis/news are candidates. The host library UI, watchlists/holdings and alert timers retain separate state and delivery dependencies.            |
| MCP and research                                  | Require explicit trusted server configuration and optional role credentials, bounded worker lifecycle and durable completion delivery. No inherited host credentials or implicit worker activation. |
| Reminders and routines                            | Only the explicit route-owned [self-reminder candidate](system.md#standalone-reminders); legacy gateway cron and owner routines remain unavailable.                                                 |

[agents-adr]: ../decisions/0249-run-agents-on-an-attached-hermes-profile.md

The authenticated integration refusal contract tests in `tests/contract/standalone-owner.test.ts` exercise
library, agents, file access, markets, model probe, cron and direct-send paths with a configured loopback
fake host service. Host routes return `503 capability_unavailable`, the Agents owner routes return `404` while no
service is built, and no request reaches that host.

## Owner Page Edits

The Settings editor keeps its selected file and unsaved buffer until Save or Revert. A failed read disables
writes to that target until Retry load succeeds. Save checks the returned kind, name and UTF-8 byte count. Models, Voice and Files change the host owner service. The core uses its own deployed
configuration and the chat's character binding. The Ollama probe checks the entered origin from the host,
authenticates the owner's token and reads only the model list. It never saves the entered endpoint.

Market list replacements carry the field values seen by the editor. A conflicting write returns 409.
Per-chat watchlist edits check the returned scope and render the stored tickers and inheritance flag.
A successful market edit returns a `markets` object with the persisted watchlist and alerts arrays.
The client rejects an incomplete acknowledgement. The core writes the same markets file read by the owner tools. Digest changes preserve the other recipients
and hours. A refused write retains its draft. Service actions check the resulting unit state.
A lost upload acknowledgement requires checking recent sends before retrying.

Arming an alert for the default destination preserves rules for individual chats, including gateway IDs saved by the core.
Renaming a routine preserves its full stored prompt even when the host returns only a shortened preview.
Core-managed owner mutations require the same owner token as a protected settings read. A credential refusal returns HTTP 401.
The core uses the host’s scoped WhatsApp key for each chat watchlist and reads older bare-ID entries.
Alert delivery retains the destination ID supplied by the gateway.

## Dashboard command boundary

The dashboard uses typed same-origin core queries and commands. The core resolves authority and validates each
operation. See [route parity](dashboard-routes.md) and [state ownership](dashboard-state.md). The approved visual
contract is [the AIRA web design contract](../DESIGN.md).

### Confirmed owner text

POST /owner-api/messages accepts a submissionId (UUID), chatId (internal core ID) and text. GET
/owner-api/messages/:submissionId returns the recorded outcome. Both operations verify the private Host, allowed
Origin and the owner credential through the existing protected host settings read. Responses use no-store.
Resolve exactly one known DM or group. Reject invalid input before dispatch. Trim outer whitespace, preserve
internal newlines and accept 1–4,000 Unicode code points. The client allocates the UUID once per confirmation.

Before calling the existing host send transport, commit a reservation with the internal target, submission ID,
request fingerprint, timestamp and outcome unknown. Only the caller that creates the reservation may dispatch.
The host transport submits plain text with stamp false and one validated whatsapp-prefixed target.
The host returns 200 with the exact target, text and null sent_at after gateway success. Compare the entire
acknowledgement before recording it, and omit text and target from the response and logs. Never invoke a model or change chat settings. A duplicate
with matching content returns the recorded outcome. Reuse with different content or target returns 409.
A confirmed acknowledgement changes the record to acknowledged. A definite pre-dispatch refusal returns refused.
An interrupted call, ambiguous response or crash leaves unknown until positive evidence permits reconciliation.
Return the submission ID and outcome only. A lookup miss returns 404. No retry dispatches an unknown reservation.

### Preview mount

The staging entry is `/app/preview/overview`. A direct GET or HEAD on a registered preview route returns
the dashboard document. The classic entry preserves the eight original documents and the root redirect;
`/app/notices.html` redirects to Routines. Resolve fingerprinted assets under /app/assets/ and local font and glyph
assets under /app/dashboard/. An unknown page or file returns 404. The preview uses the same API origin and credential
controls as the installed console.

### Protected core queries and scoped settings

Preview clients address core queries and writes via /owner-api/core/ followed by the relative core API route.
The listener checks Host, Origin and the existing protected owner settings read on each request before dispatch.
All responses on this path use no-store. The compatibility /api/ surface retains its legacy behavior during preview.
With the dashboard entry selected, private owner data and mutations require the protected boundary on every reachable route.

A scoped settings query returns raw overrides, effective values with source, and an opaque revision. The revision
covers the rows eligible at that scope, including applicable inherited rows. Protected settings writes require an
expectedRevision obtained on read. Compare it under the write transaction before storing either the row or its audit.
A missing revision returns 428. A stale revision returns 409 and leaves the draft available for comparison.

A deployment config query returns only opaque revisions and status (see
[state ownership](dashboard-state.md#deployment-activation-readback)). `GET /owner-api/core/config` answers
`{ appliedRevision, currentRevision, status, checkedAt, appliedAt }` with no config value, secret or path.
Any non-`GET` method returns `405`. The same path without the protected prefix is not a public route.

### Character Studio operation contract

The protected core prefix exposes GET characters/:id/studio, POST characters and PUT characters/:id/studio.
GET returns id, source, writable, revision and the validated card, moods and lines documents. A repository card
supports creating an editable copy with a distinct id. POST accepts id and the three typed documents, or a
sourceId and new id for a copy. An existing id, including a repository id, is a conflict. PUT requires an
expectedRevision and a patch of document fields. Preserve comments and unchanged fields in the source YAML.
A failed parse returns a sanitized fault with no write. Persist no prompt or file bytes in the audit.
The simulator opens in a separate tab, takes the current draft and never invokes a delivery transport.

#### Agent Pack Commands

The host command `aira pack` uses the selected installation's loopback owner API and existing owner token file.
It never publishes by writing the pack's files directly. The dashboard and host use the same server validation
and the existing single Studio writer. Commands accept `--json` (the host CLI result envelope).

| Command                                             | Behavior                                                                                                                                  |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `check <file.json>`                                 | Validate the strict import object (`card`, `moods`, `lines`), report all faults and worst-case prompt size against the configured ceiling |
| `schema`                                            | Return the generated JSON Schema and setup instructions, including optional fields and runtime rules                                      |
| `get <id>`                                          | Read the three documents, source, writable flag and opaque revision                                                                       |
| `import <file.json>`                                | Create a new data pack; refuse any existing id                                                                                            |
| `update <file.json> --expected-revision <revision>` | Compare against the read revision, show the changed fields, and publish a merge patch; absence deletes optional fields                    |
| `try <id\|file.json> "<message>" [--live]`          | Run one isolated preview, reporting mood, shape and cleaned reply                                                                         |

Both write commands accept `--dry-run` to validate and show the planned change without publishing. A real
write still checks conflict and revision under the writer. Invalid drafts never publish. A standalone JSON
draft has no sticker assets; it must not reference missing files. A revision-guarded update may retain
existing valid assets.

The protected core exposes `GET pack/schema`, `POST pack/check` with `{draft, existingId?}`, and
`POST pack/try` with either `{id, message, live?}` or `{draft, message, live?}`. A missing request field
returns 400; a missing installed pack returns 404 `pack_not_found`. Invalid check drafts return the full fault
list, and an invalid preview draft returns 400 with the same faults. A valid check with an existing id also
returns the schema-normalized card for the update diff, so formatting normalization is not shown as a change.
The Studio setup prompt is generated from the card, mood and fixed-line schema plus the runtime rules; it
explains the optional private instructions field and that all other card prose may be quoted in character.
Preview runs the normal turn pipeline in a disposable store, including cleaning and role recovery. It uses the
rule-based mood detector and a fixed shape seed with no real chat history. It defaults to a
scripted model with no network calls. Live mode sends the selected pack and test
message to the configured model only after explicit opt-in, retaining its normal routing and spend limits.
An applied model is enough for live preview; a connected Hermes route is not required. Neither
mode uses real chats, memory, external
tools, or WhatsApp delivery, nor changes installed packs. Preview text and credentials do not enter deployment diagnostics. The scratch store is deleted after the turn.
Exit classes follow [CLI Results and Commands](deployment.md#cli-results-and-commands). Invalid drafts use the
operation-failure class; duplicate ids, stale revisions, read-only packs and authorization refusals use the conflict class.

For an edit, `aira pack get <id> --json` returns the revision and documents under `pack`. Save just
`card`, `moods` and `lines` as the draft JSON, edit it, run the revision-guarded update with
`--dry-run`, then repeat the command without `--dry-run` to publish. The update dry run checks any installed sticker
assets; `pack check` checks a standalone JSON draft without assets.

Canonical trees are data/characters/:id. Reject symlinks, unknown file names, paths outside the pack root
and active media. Data packs may retain up to 64 regular document backups named `<document>.yml.bak-YYYYMMDD`,
each within the document size limit. Their bytes contribute to the revision and survive edits and recovery.
Studio omits backups from API responses and new copies. Stage on the same filesystem, verify all assets and validate the complete staged pack under
its intended id and compare its source revision before publish. Keep a recoverable intent and prior version
across the multi-file publish and audit. Recover before serving reads or turns after restart. Only one owner
writer can publish a pack at a time. Uncoordinated external editors must refetch and apply through the
coordinated writer for strict concurrency. An invalid external change remains available to the owner for repair.

The protected expressions collection under characters/:id/expressions returns revision and a list of names and
descriptions. An authenticated item GET returns static image/webp and no-store. POST accepts the displayed name,
description, MIME type, base64 data and expectedRevision. Conversion accepts static PNG, JPEG or WebP, at most
4 MiB compressed, 4096 pixels per dimension and 16 million pixels decoded. Publish at most 50 expressions per
writable pack, comparing version and capacity again after conversion under the pack writer. A published sticker
is 512 by 512 pixels. Conversion caps the encoded result at 100 KiB; the pack loader enforces
the stricter 100,000-byte limit for a static sticker before publication. See the [WhatsApp sticker requirements](https://github.com/WhatsApp/stickers).

Every protected dashboard response carries a generated X-Request-Id. The listener records request ID, build
identifier, timestamp, fixed route category, HTTP method, status, elapsed time and a fixed reason code. A bounded
event window limits volume. Omit URL parameters, bodies, credentials, prompt text and target identifiers.

The release image supports AIRA_DASHBOARD_ENTRY=dashboard as an operator switch. An unset value serves the
legacy entry. With the switch enabled, root and the previous HTML entries redirect to canonical dashboard paths.
The preview and canonical mounts use the same build. Hashed assets remain under /app/assets. Unknown assets and
API paths return a real 404. Protected data requires the owner credential on both direct and proxied API routes,
including direct compatibility calls. Switching back uses the previous entry and preserves the current data volume.

An owner can change allowedSenders from the preview Access tab for a single group or DM. The editor stages the
registered value ("all" or an explicit sender list), shows who will be admitted after the change and requires
confirmation. A clear uses the scoped settings operation to restore inheritance. A conflict or refusal keeps
the draft. Admission on subsequent incoming turns uses the same resolved setting as the existing runtime.

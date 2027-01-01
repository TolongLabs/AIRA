# Dashboard state ownership

The dashboard edits core settings, chat records, character footers, host
services, and device appearance from one shell. Each row below names the
field, where its truth lives, who may change it, how the write is ordered
and audited, when it applies, what blocks it, and the nearest test path.
Scope, activation, audit, and recovery for registered settings follow
[the setting keys](data.md#setting-keys). Route parity lives in
[route parity](dashboard-routes.md). The visual contract is
[the AIRA web design contract](../DESIGN.md).

## How to read this page

- **Authority** is the store or service that decides the value.
- **Writer, revision, audit** names the route or function, the concurrency
  check, and the `setting_change` record.
- **Tests** cites the nearest suite from [traceability](traceability.md).
  **Passing** means the suite is cited there for the requirement.
  **Unverified** means the code path was read for this change but no
  field-level test was confirmed here. **Planned** means
  [site](site.md) marks it not built.

## Chat, type, and global settings

Every registered key resolves through global, then chat type, then chat
instance. The nearest level with a value wins. The dashboard reads resolved
values and `settingsRevision` from `GET /owner-api/core/chats` and raw scoped
rows from `GET /owner-api/core/settings?level=&scope=`. Each `PUT /owner-api/core/settings`
sends `{ level, scope, key, value, expectedRevision }`. A null value clears
the row and restores inheritance. The write compares the revision inside the
transaction. A stale revision returns 409 and keeps the draft available for
comparison. An applied change writes a `setting_change` row with actor `site`.

The [Chromium field matrix](../../tests/browser/chat-settings-fields.browser.ts)
checks representative changes, visible source and inheritance, and sender
admission before and after clearing an override. Rows distinguish control
checks from writes.
Two-session conflicts and editable character binding are covered by the
[browser state suite](../../tests/browser/dashboard-state.browser.ts).

| Field                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Authority and source                                                                                                              | Mutability                                                                                                                                                                                                                     | Writer, revision, audit                                                                                                                                                                                                                                                                                                                        | Applies                                                                    | Conflict or pending gate                                                                                                                                                        | Tests                                                                                                                                                                                                  |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `character`                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Core `setting` rows; pack must be loaded (`src/api/binding-policy.ts`)                                                            | Runtime, per chat, type, or global                                                                                                                                                                                             | `PUT /api/settings`, `expectedRevision`, `setting_change` actor `site`                                                                                                                                                                                                                                                                         | Next turn, no restart                                                      | Unknown pack refused 400 `unknown_character`; clearing the last loaded binding on an active chat refused 400 `missing_character`                                                | Character choices visible. Binding write and next reply in the browser state suite.                                                                                                                    |
| `language`                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Core `setting` rows, default `auto`                                                                                               | Runtime, per chat, type, or global                                                                                                                                                                                             | `PUT /api/settings`, `expectedRevision`, `setting_change` actor `site`                                                                                                                                                                                                                                                                         | Next turn, no restart                                                      | Must be `auto` or a language code, else 400 `invalid_setting`                                                                                                                   | Chat change and clear. Global and group writes, group source on chat reload and global fallback after clearing group.                                                                                  |
| `replyLength` (`auto`, `short`, `default`, `long`)                                                                                                                                                                                                                                                                                                                                                                                                                         | Core `setting` rows, default `auto`                                                                                               | Runtime, per chat, type, or global                                                                                                                                                                                             | `PUT /api/settings`, `expectedRevision`, `setting_change` actor `site`                                                                                                                                                                                                                                                                         | Next turn; the reply shape is drawn in code                                | Other values refused 400 `invalid_setting`                                                                                                                                      | Short selected, then cleared to inherited.                                                                                                                                                             |
| `expressions`                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Core `setting` rows, default `true`                                                                                               | Runtime, per chat, type, or global                                                                                                                                                                                             | `PUT /api/settings`, `expectedRevision`, `setting_change` actor `site`                                                                                                                                                                                                                                                                         | Next turn, no restart                                                      | Boolean only, else 400 `invalid_setting`                                                                                                                                        | Sticker switch visible.                                                                                                                                                                                |
| `freeResponse`                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Core `setting` rows, default `false`; shown for group chats only                                                                  | Runtime, per chat, type, or global                                                                                                                                                                                             | `PUT /api/settings`, `expectedRevision`, `setting_change` actor `site`                                                                                                                                                                                                                                                                         | Next turn, no restart                                                      | Boolean only, else 400 `invalid_setting`                                                                                                                                        | Switch visible in group and absent in DM.                                                                                                                                                              |
| `nameCall`, `nameCall.names`                                                                                                                                                                                                                                                                                                                                                                                                                                               | Core `setting` rows; unset names fall back to the bound pack's display name and aliases (`site/src/lib/chat-view-model.ts`)       | Group chats. The toggle also has type and global defaults. The name list is edited per chat in the dashboard.                                                                                                                  | `PUT /api/settings`, `expectedRevision`, `setting_change` actor `site`                                                                                                                                                                                                                                                                         | Next turn, no restart                                                      | 1 to 5 names, 2 to 24 letters, digits, or spaces, unique case-insensitively, else 400 `invalid_setting`                                                                         | Switch and custom name saved. Removing the last name clears the name override. Switch cleared. Controls absent in DM.                                                                                  |
| `quietHours` (`start`, `end`, `timeZone`)                                                                                                                                                                                                                                                                                                                                                                                                                                  | Core `setting` rows, unset by default                                                                                             | Runtime, per chat, type, or global                                                                                                                                                                                             | `PUT /api/settings`, `expectedRevision`, `setting_change` actor `site`                                                                                                                                                                                                                                                                         | Next turn, no restart                                                      | 24-hour `HH:MM` plus a valid IANA zone, else 400 `invalid_setting`                                                                                                              | Time window saved and cleared, with times read back. Start, end and time zone selected by accessible name.                                                                                             |
| `allowedSenders`                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Core scope hierarchy                                                                                                              | The owner confirms an explicit list, all senders or inheritance in Chat Access                                                                                                                                                 | Protected settings PUT checks the revision and records the effective change                                                                                                                                                                                                                                                                    | Next incoming turn                                                         | A stale save retains the draft                                                                                                                                                  | [Access contract tests](../../tests/contract/dashboard-chat-access.test.ts). Browser list edit, review, confirm and clear. The same synthetic sender is refused before clear and admitted after.       |
| `model`, `muted`                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Core settings                                                                                                                     | Read-only in Chats. The mute command changes the runtime mute                                                                                                                                                                  | Core settings protocol                                                                                                                                                                                                                                                                                                                         | Next turn                                                                  | An invalid row falls through to inherited settings                                                                                                                              | Read-only mute and model status text visible without editable controls.                                                                                                                                |
| Feature switches `features.reminders`, `features.search`, `features.social`, `features.photos`, `features.media`, `features.autoEffort`, `features.feedback`, `features.identify`, `features.research`, `features.reports`, `features.proactive`, `features.voice`, `features.autofetch`, `features.lessons`, `features.owner`, `features.agents`, `features.context`, `features.contextChaining` (default `false`, groups only), `features.memory`, `features.toolFooter` | Core `setting` rows; one Boolean per key with the registry default in [the setting keys](data.md#setting-keys)                    | Runtime, per chat, type, or global. Sixteen switches are in Features, and live context, context chaining, memory, and tool footer are in Reply. Standalone shows Agents only while it holds the capability, never for a group. | Protected settings writer and audit. Social and post-media switches disable their dependent platform controls while preserving saved values.                                                                                                                                                                                                   | Next turn, no restart                                                      | Non-Boolean refused 400 `invalid_setting`; `features.social` off with `features.media` on keeps the YouTube note that media watching still uses its saved setting               | All sixteen Features switches and the Reply switches visible. Reminders changed and cleared. Context chaining visible in group and absent in DM.                                                       |
| Integer settings `context.maxMessages` (0 to 100), `context.chainMessages` (1 to 50, groups only), `memory.pageMessages` (5 to 50), `commands.maxPerMessage` (1 to 5), `tools.maxPerMessage` (1 to 8), `reactions.chance` (0 to 100)                                                                                                                                                                                                                                       | Core `setting` rows with registry defaults `40`, `20`, `25`, `1`, `3`, `33`                                                       | Runtime, per chat, type, or global                                                                                                                                                                                             | `PUT /api/settings`, `expectedRevision`, `setting_change` actor `site`                                                                                                                                                                                                                                                                         | Next turn, no restart                                                      | Outside the range refused 400 `invalid_setting`; the Chats tab offers fixed presets for `reactions.chance` (`10`, `25`, `33`, `50`, `75`, `100`) and for the per-message counts | Context size, chained messages, tool count and reaction chance changed and cleared. Context value checked after reload. Memory page and command count controls visible. Chained messages absent in DM. |
| `reactions`                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Core `setting` rows, default `false`                                                                                              | Runtime, per chat, type, or global                                                                                                                                                                                             | `PUT /api/settings`, `expectedRevision`, `setting_change` actor `site`                                                                                                                                                                                                                                                                         | Next turn, no restart                                                      | Boolean only, else 400 `invalid_setting`                                                                                                                                        | Enabled and cleared. Chance controls appear only when enabled.                                                                                                                                         |
| `footerEmoji`                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Core `setting` rows, unset by default; wins over the pack icon                                                                    | Runtime, per chat, type, or global                                                                                                                                                                                             | `PUT /api/settings`, `expectedRevision`, `setting_change` actor `site`                                                                                                                                                                                                                                                                         | Next turn, no restart                                                      | Must be one emoji, else 400 `invalid_setting`                                                                                                                                   | Preset saved and cleared.                                                                                                                                                                              |
| `report.defaultFormat` (`pdf`, `markdown`)                                                                                                                                                                                                                                                                                                                                                                                                                                 | Core `setting` rows, default `pdf`. The format control is in Features.                                                            | Runtime, per chat, type, or global                                                                                                                                                                                             | `PUT /api/settings`, `expectedRevision`, `setting_change` actor `site`                                                                                                                                                                                                                                                                         | Next turn, no restart                                                      | Other values refused 400 `invalid_setting`; `report.format` is not edited in Chats                                                                                              | Markdown saved and cleared.                                                                                                                                                                            |
| Platform switches `social.platforms.<id>` and `autofetch.platforms.<id>`                                                                                                                                                                                                                                                                                                                                                                                                   | Core `setting` rows. Platform IDs come from the tool catalog.                                                                     | Per-chat dashboard controls under the Social posts and Post media switches.                                                                                                                                                    | `PUT /api/settings`, `expectedRevision`, `setting_change` actor `site`; clear restores inheritance with Use inherited                                                                                                                                                                                                                          | Next turn, no restart                                                      | A switch cannot enable a provider the deployment did not configure.                                                                                                             | Social-post and post-media platform groups visible. No individual platform switches changed.                                                                                                           |
| `mcp.<server id>`                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Core settings registry and configured servers                                                                                     | No dashboard control                                                                                                                                                                                                           | Core setting writer. The key shape is validated by `definitionFor` in `src/settings/keys.ts`.                                                                                                                                                                                                                                                  | Next turn when the server is configured                                    | A saved switch cannot enable an unconfigured server.                                                                                                                            | Registry defines the key. No field-level dashboard test.                                                                                                                                               |
| Global and type defaults (`/chats/defaults`)                                                                                                                                                                                                                                                                                                                                                                                                                               | Same `setting` rows at `global` and `type` (`dm`, `group`) scope                                                                  | Runtime; a chat with no local override inherits immediately, so a default change can invalidate an effective-value draft                                                                                                       | `PUT /api/settings` at `global` or `type` scope with `expectedRevision`                                                                                                                                                                                                                                                                        | Next turn for every inheriting chat, no restart                            | Clearing `character` at global or type level must leave every active chat that used that binding with a loaded effective character, else 400 `missing_character`                | Global and group language writes, source and group clear. A delayed group read verifies the old editor is hidden while switching scope. Per-chat-only note visible.                                    |
| Chat status and label                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Core `chat` row through `PUT /api/chats/:id/status` (`active`, `pending`) and `PUT /api/chats/:id/label` (trimmed, max 120 chars) | Runtime; switching off is always accepted                                                                                                                                                                                      | Status and label writers in `src/api/writes.ts` over `src/settings/chats.ts`; no `expectedRevision`, except a standalone activation with a character, which sends `character`, `characterRevision` and `expectedRevision`; a change writes one `setting_change` row with actor `site` (label text stored as `NULL`) and rewrites gateway flags | Next admitted message; an active chat needs a loaded effective `character` | Activating without a loaded character refused 400 `missing_character`; unknown chat 404; gateway-set labels never overwrite a site-set label                                    | Replies switched off and on. Label saved, read back and cleared.                                                                                                                                       |

Send Web Photos names the existing `features.photos` row on Chat Settings and defaults, with
effective value, source and Use Defaults on group and DM surfaces. On standalone, show it only
with the negotiated outbound image capability; detach does not delete saved overrides. Search,
identification and post-media controls are independent.

## Persona

Character Studio reads repository and data packs. A repository pack can be copied into a new data pack.
The protected core writer validates and publishes data packs. The simulator consumes a local draft.

| Field                                                       | Authority and source                                                                                      | Mutability                                                         | Writer, revision, audit                                                                                                                                                                                                                                         | Applies                                  | Conflict or pending gate                                                                                                                                                                       | Tests                                                                                                          |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Identity, speech, aliases, languages, moods and fixed lines | YAML in the selected pack                                                                                 | The owner edits writable packs                                     | Protected Studio PUT checks a full-tree digest and journals one operation before the audit                                                                                                                                                                      | On refetch and next turn                 | A stale or invalid tree blocks publication                                                                                                                                                     | `tests/contract/studio-packs.test.ts`, `tests/browser/dashboard-state.browser.ts`                              |
| Expressions and descriptions                                | WebP files and `card.yml`                                                                                 | Authenticated gallery upload, up to 50 per writable pack           | Conversion precedes version and capacity checks under the writer                                                                                                                                                                                                | After publication                        | A duplicate name or stale revision retains the draft                                                                                                                                           | `tests/contract/dashboard-studio.test.ts`, `tests/contract/studio-expression.test.ts`                          |
| `toolFooter.icon`, `toolFooter.labels.<kind>`               | Data pack `card.yml`; kinds from the registry plus intake kinds via `GET /api/characters` (`footerKinds`) | Data packs only; repository packs refuse with 409 `pack_read_only` | `PUT /api/characters/:id/footer` with `expectedRevision`; `updateStudioFooter` in `src/api/studio-packs.ts` publishes through the journaled pack writer and records one redacted `setting_change` row per change; a stale revision returns 409 `stale_revision` | Next turn, since packs reload every turn | Icon must be one emoji and labels 1 to 40 chars without `_ * ~ ` < >`or line breaks, else 400`invalid_footer`; unknown kind 400 `unknown_footer_kind`; unparseable card 409 `pack_unparseable` | `tests/browser/dashboard-state.browser.ts` verifies stale footer edits retain the draft until explicit reload. |

## Deployment configuration

`config.yml` is validated at start-up against `src/config/schema.ts`. An
unknown key or wrong type stops start-up. The owner dashboard shows only
opaque revision tokens for the startup-applied and currently valid file
revisions, plus status and timestamps. Secrets stay on the host in `.env` and
are never printed or committed. No dashboard writer edits deployment files.

`GET /owner-api/core/config` is the exact readback endpoint. It requires the
existing protected owner credential, `Host` and `Origin` checks, and answers
with `no-store` and a generated `X-Request-Id`. It returns only
`{ appliedRevision, currentRevision, status, checkedAt, appliedAt }`, where
each revision is the SHA-256 hex of the canonicalized parsed config
(post-normalization, as parsed at start-up), or `null` when there is no valid
revision to report. No config value, secret or path is returned. Any non-`GET`
method gets `405`. The same path without the protected prefix is not a public
route and gets `404`. Access without the owner credential gets `401`.

| Field                                                                                                                                                                                                                                                                                                             | Authority and source                                      | Mutability                                         | Writer, revision, audit                                                                             | Applies | Conflict or pending gate                                                                                                                              | Tests                                                                                                                                    |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- | -------------------------------------------------- | --------------------------------------------------------------------------------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Deployment groups `prompt`, `judge`, `format`, `tools`, `owner`, `search`, `links`, `identify`, `lessons`, `mcp`, `memory`, `embeddings`, `llm`, `media`, `social`, `render`, `turn`, `shutdown`, `alerts`, `records`, `log`, `gateway`, `agents`, `storage`, `backup`, `archive`, `site`, `feedback`, `research` | Versioned `config.yml`, startup schema, installed process | Owner host settings CLI, under the deployment lock | Validated field edits and write-only credential replacement; recreate the current image to activate | Restart | Startup refuses unknown keys and wrong types with a clear message; timer and path values that disagree with the install are reconciled at deploy time | `tests/contract/dashboard-config.test.ts` (synthetic file-backed revisions, invalid and missing source, restart adoption, access denial) |

### Deployment activation readback

- **Startup-applied revision.** `appliedRevision` is captured from exactly the
  `Config` object parsed at start-up, including normalization (ignored-key
  stripping), as `revisionForConfig` in `src/config/status.ts`. It never
  changes for the life of the process.
- **Currently valid file revision.** Every `GET` rereads the same authoritative
  config path the process started from (`AIRA_CONFIG` or `config.yml`) with a
  fresh file descriptor, verifies that the inode is still linked, then parses
  it with the same `parseConfig` and hashes it the same way. A valid file
  yields `currentRevision`; anything else yields `null`.
- **Missing or malformed file fault.** An unreadable source (missing file,
  permission denial, read error, or an unlinked single-file bind mount) reports `status: "inaccessible"`. Unparseable
  YAML or a schema failure reports `status: "invalid"`. Both keep
  `appliedRevision` intact, return `200`, and never expose the file error text,
  path or contents: the fault is named only by its status. A malformed file
  never changes what the running process applies.
  Recreate the container after an atomic host replacement of a single-file bind mount.
- **Restart semantics.** `status: "current"` means the file still parses to the
  applied revision. `status: "pending_restart"` means the file parses to a
  different valid revision that applies only after a restart. Restarting on a
  valid edit adopts it as the new `appliedRevision`. Restarting on an invalid
  file fails start-up as before, so the invalid edit is never adopted.
- **In-memory config.** When the running config was injected without a source
  file (tests, harness), there is no path to reread. The endpoint reports
  `status: "memory_only"` with `currentRevision: null` and the in-memory
  applied revision, labelling that the file state cannot be checked.
- **Health UI.** The System Health page reads this endpoint on load and refocus
  and renders one of: running revision (`current`), pending restart
  (`pending_restart` with both tokens), invalid file (`invalid`, applied intact)
  or inaccessible source (`inaccessible`, applied intact). It shows only the
  opaque tokens and timestamps.

### Running core settings

`GET /owner-api/core/deployment-settings` requires owner authentication and returns a read-only view
of the startup-applied configuration. Models identifies the main transport (Claude Code subscription,
Anthropic API, or OpenAI-compatible API), the API fallback, normal, light and deep effort, and route availability.
Core Configuration covers every schema group. Private paths, commands, identifiers, and free-text fields
report presence or counts. Model endpoints expose only the HTTP(S) origin. Credentials reports presence
for named core integrations, never their values. The host settings CLI owns the installed config and secret files. Authenticated reads return field types,
safe display values, credential presence and an opaque revision. Edits require this revision, validate the
complete candidate against the core schema, and preserve untouched fields. Secrets travel only in POST bodies.
Applying saved edits recreates the current image under the deploy lock. A failed health check restores the
previous files and image. The UI shows pending edits and distinguishes saved values from the running core.
`/owner-api/core/config` retains its revision-only contract. Host-owned integrations keep their existing writers.

## Standalone Configuration

Standalone keeps the same chat settings, character selection and Studio authority. The startup-only deploy configuration
stays read-only; it is not an arbitrary file editor. The standalone owner uses the per-install credential, not the
Hermes host credential. See [standalone owner authentication](site.md#standalone-owner-authentication). Host-only
operations remain unavailable until their capabilities are verified.

### Model Revision Authority

The core is the single writer of version 1 state under `<data>/standalone/`. Private `models.json` stores
the saved, applied, requested and starting revision IDs, applied timestamp and last activation failure code.
Each revision has an immutable `revisions/<uuid>.json` settings document and a separate
`revisions/<uuid>.credentials.json` credential document. All files are mode 0600, directories 0700,
owned by the install user, regular files only, no symlinks. Create complete revision files before
atomically replacing the pointer; fsync writes and directory. An interrupted write cannot expose a partial
revision as saved. Revision IDs are random, not derived from secret values. Preserve last known good
and pending state; backup inventory must include every referenced revision.

The API main and optional API fallback roles use the existing target schema. For each, the writable fields are
`provider` (anthropic or openai-compatible), `model`, `baseUrl`, `effort`, `deepEffort`, and the three
`usdPerMTok*` prices in the existing model target schema. Validate the full merged config with its
existing schema, transport constraints and provider effort rules; base URLs must be absolute HTTP(S)
without embedded credentials, query or fragment. Refuse the core's own local route. A model key is
provided as optional `apiKey` in the write only: absent or empty means retain the prior key for that role,
null means explicitly clear it. A null role disables it. A saved missing-key main is incomplete
(`setup_required` after applying it), not a valid runnable client. No legacy environment credential fills
the gap. A fallback cannot run in place of an unconfigured main. Model validation and activation make no
paid provider request; a separate explicit model test or actual configured turn is required to establish
provider-call success.

The optional boolean `imageInput` on each reply role declares [image input](models.md#image-input).
A core advertising `supportsImageInput: true` accepts it through the owner API and the Host Settings
switch. An omitted choice keeps the setting for the same provider, model and endpoint. A different target
uses the provider default unless explicitly configured. New revisions store overrides in a private
`<uuid>.images.json` file with `schemaVersion: 1` and optional boolean `main` and `fallback`. A missing
file uses the provider defaults. Reject malformed files and values for disabled roles. The original strict
model and credential files stay readable by previous releases. Only the applied revision may route images.
When the watcher is unavailable, the switch defaults to off. Only explicit opt-in enables image-only
intake. Route, chat, media and file permissions still apply.

The optional standalone media-watcher role is separate from main/fallback. It has exactly provider
`gemini` and a bare trimmed model identifier (1 to 256 ASCII letters, digits, dots, underscores or hyphens, starting with an
alphanumeric character); no arbitrary endpoint, effort or
prices are accepted for this role. The media settings sidecar `<uuid>.media.json` has strict shape
`{schemaVersion:1,media:{provider:'gemini',model}|null}`; the separate `<uuid>.media.credentials.json`
has `{schemaVersion:1,media:string|null}`. Both absent means a historical revision with media disabled.
A missing half, malformed/unsafe sidecar or nonnull credential without a target refuses that revision.
New revisions write both sidecars and the unchanged main/fallback schema-1 files before publishing the
pointer. This preserves the previous core's main/fallback readback and restore; a new revision saved by an
older core contains no media sidecars and therefore disables the optional role, rather than inheriting it.

For the optional role only, an omitted `media` edit preserves the previous saved role and credential. Explicit
`media:null` disables it; a nonnull target has optional write-only `apiKey` with the same absent, empty and
explicit-null semantics. Only the applied revision and a configured main may supply the media watcher model/key at
runtime; never inherit a legacy environment key, base config target or host media directory. Preparing and applying a
role does not negotiate an inbound transport capability and makes no provider call.

### Shared Model Editor

Both installation modes edit reply models at **System**, **Host Settings**, **Models** (`/system/settings#models`). The
page shows a Primary Model card and a Fallback Model card, a status refresh, and one route editor, in that order. The
cards, the editor controls and the save states are shared components. Each mode has its own adapter, and an adapter
offers a control only when its backend supports it.

| Part                                   | Host-Managed Adapter                            | Standalone Adapter                                         |
| -------------------------------------- | ----------------------------------------------- | ---------------------------------------------------------- |
| Source and writer                      | Host settings service and its file revision     | `standalone-config` and its revision ids                   |
| Routes                                 | Model API, AIRA router, core Claude Code runner | Model API only. Other routes are not listed                |
| Provider, model, effort, endpoint      | Yes                                             | Yes                                                        |
| Credential                             | Separate Credentials tab, by variable name      | Write-only field in the role's own form                    |
| Prices and image input                 | Core Configuration tab                          | In the role's form. Image input needs `supportsImageInput` |
| Media role                             | Core Configuration tab                          | Own form, only when `optionalRoles` holds `media`          |
| Turning the fallback off               | By route                                        | A switch. It saves `fallback: null`                        |
| Core Configuration and Credentials tab | Yes                                             | Not listed. A direct hash opens Models                     |

The standalone form offers **Anthropic** and **OpenAI-Compatible** as providers. On a first setup it preselects
Anthropic with its public endpoint and names it as the recommended choice; nothing is saved until the owner saves. The
primary model comes first, and the fallback stays off until the owner turns it on.

Each field of a role that is on says **Required** or **Optional** beside its label. The word and the field's hint
are the control's accessible description, and so are the hints of the provider, image switch, API key and prices.

| Field                                          | Mark     | Hint Says What Empty Means                                          |
| ---------------------------------------------- | -------- | ------------------------------------------------------------------- |
| API provider, Model ID, API endpoint, API key  | Required | A saved key or a hidden saved endpoint stays when left empty        |
| Model ID on the core Claude Code runner (host) | Optional | The Claude Code default model                                       |
| Normal effort                                  | Optional | The model default, or `medium` on the core Claude Code runner       |
| Deep effort                                    | Optional | The normal effort                                                   |
| Input, output and cached price                 | Optional | 0, so the monthly cap can miss calls whose provider reports no cost |

Unsaved and unapplied changes show in the [save bar](../DESIGN.md#save-bar). A standalone page saves and applies
there. A host page applies there, and each of its editors keeps its own Save and Cancel, because each holds its
own draft ([ADR-0283](../decisions/0283-keep-save-and-apply-in-one-floating-bar.md)). **Discard changes** returns
the standalone draft to the last saved revision.

One save writes one revision with all roles. Changing one role sends the other roles as they were read, so a save never
resets a setting that the owner did not change. An empty credential field keeps the saved value; removing it is a
separate switch. A credential never returns to the page.

The page shows one save state in words: Saved, Applying, Active, Failed or Unknown. **Active** needs an authoritative
readback: the applied revision equals the saved one, or the host service reports `current`. A state that no readback
confirms is Unknown, never Failed or Active. When the host reports `current` but the running settings report
`pending_restart`, `config.yml` was changed by hand: the state is Saved, and the page says that a core restart is needed.

A Save that times out says that the save is unknown, not the activation. The standalone adapter also names the applied
revision, stops waiting for an activation after 60 seconds, drops an answer that is older than the one shown, and keeps
the draft of a stale save with a comparison by role. The host adapter keeps its own save and apply behaviour. A failed
host settings read shows Unknown, keeps a pending Apply control and reports the read error separately. While either page
follows an activation, a failed read keeps **Applying** up to the deadline, because the core restarts; the standalone
page then claims no running revision. An Unknown bar names what is unknown: the save, the activation or the settings.

One validator judges every standalone configuration answer, read or write: the required properties of every role, the
credential flags, the prices and the agreement of revisions, configuration and activation. A revision id is a UUID. A
target names a provider, a model and an endpoint. Equal revision ids carry equal values. Outside an invalid store,
`configuration` is `pending_activation` exactly when the saved and applied ids differ; otherwise it is `configured`
exactly when the applied primary model has a key, and `setup_required` when not. An activation that is not idle has a
saved revision that differs from the applied one, and an applied revision implies a saved one. An invalid store carries
no targets and no activation, and its cards say Unavailable, never that a model or key is not set. A save answer must
also hold the values that were submitted, as a revision that is neither applied nor being activated, and an activation
answer must name the requested revision as pending or applied. Anything else is a failed answer. It changes no baseline,
clears no draft and no typed key, and the page shows Unknown until a new readback. A status answer has its own
validator; one that fails it counts as an unavailable status and leaves the editor as it is.

Save and Apply each have one deadline, 60 seconds after they start. It covers the request and every read that recovers
from it. At the deadline the controls return, the page shows Unknown, and no later answer of that operation counts, also
when the timer itself runs late. A status refresh stops waiting after 60 seconds too. A request that was waiting for
sign-in is not sent again. An activation that times out shows Unknown, also after an earlier failure.

A timeout, a refused or lost write and a replaced credential leave the state Unknown until a valid readback that started
afterwards. A new Save that is refused or lost does not end that. A Save or Apply that the core accepts does, because
the core accepts none while an activation is under way. After a timeout the readback must also show no activation, and
no later failure, refusal or sign-in weakens that: the activation that timed out can still be on its way. The page shows
**Applying** only while an answer or a readback shows the activation accepted. The answer to Apply never ends it, also
when it names the revision as applied already: only a readback that started afterwards reports success or failure, and
until then the page shows the applied revision and the cards of the last readback. While an accepted activation is
pending the fields can be edited, also when a poll fails, and Save and Apply wait. Every event is handled after the
clock has been checked.

A claim never outlasts what supports it:

- **Applying** is shown only while the page reads the core again under a deadline. A Save whose recovery read shows an
  activation follows it until the Save's own deadline, not a new one.
- A valid idle readback whose saved revision is no longer the one being activated ends the activation. The page shows
  what that readback says, and reports no success or failure of the replaced activation.
- While the state is Unknown, the page names the last confirmed applied revision and says that the current one is not
  known. **No revision runs yet** and **still runs** are said only from a readback that nothing has put in doubt since.

The standalone page keeps all of this in one reducer without React, `site/src/dashboard/model-editor-state.ts`. The page
feeds it events and renders its state.

On a standalone page a model write and a live status refresh are [sent once](site.md#setup-progress): a 401 is not
answered by sending them again. The page says that the change was not sent and asks the owner to sign in and try again.
The host page keeps its own request transport, and it too sends a host Save, an Apply and a status refresh once. A
refused owner
credential withdraws the configuration, status and balance from the page. It ends the writes and reads in flight: no
answer of theirs counts. A credential that another tab replaces does the same to the answers that are out, and the page
reads again with the new one. The draft stays in memory. The notice that a status refresh was not sent belongs to that
refresh: a newer refresh removes it, and a late refusal of an older one adds none.

While the store is invalid, the applied revision is named as the last recorded one. The page says that it still runs
only when health reports a running primary model for that revision. When the applied revision cannot be read either, the
page says that the saved state cannot be read and that it is not known which revision runs. **No revision runs yet** is
said only of a valid store.

A standalone draft moves onto a newer revision only when the other session changed no role that the owner changed, where
a typed key counts as a change. Then the page offers **Save my draft over the new revision**. When both changed the same
role, it shows the differing fields, keeps the draft visible to copy from and offers only **Discard draft**, without
Apply. The save bar of a stale draft only leads to that notice (**Review**). A role that the draft switched off with its
model ID cleared still names the fields that the other session changed. A key, an image choice and an on or off state
are never combined with a target that the owner did not see. An image choice belongs to one exact provider, model and
endpoint. Pressing the button names the revision it was shown with. The draft moves, and is saved, only when the newest
readback still has that revision and no role conflicts. Apply follows the same rule: it activates only the revision that
its button was shown with, and never one that conflicts with the draft.

When the owner changes the provider or endpoint of a role with a saved key and types no new key, the page says next to
the key field that the saved key would be sent to the new endpoint. It saves only after the owner chooses to keep it,
enters another or removes it. A typed key belongs to the provider and endpoint it was typed for. On a change by any
path, an edit, a readback, a move onto a newer revision or a first baseline, the page clears it and says so, and a save
sends it only to that target. No field accepts input before there is a baseline. A key that leaves the page with its
field no longer counts. A typed key alone edits an empty role, and a role without a model and an endpoint is not sent.
On a role without a saved target, leaving Anthropic clears the untouched recommended endpoint.

The draft keeps the last complete valid readback. The page refuses to save while the newest readback is invalid or
incomplete. A capability that any accepted answer offered earlier in the same visit (image input or the media role) can
be missing from a later one. The page then keeps the baseline it read with that capability and refuses every write:
Save, Apply and saving a draft over a newer revision. When support returns, changes are compared with that kept
baseline. An enabled media model without a model ID is not sent.

A card is **Configured** only when the core runs that model: without a primary key neither role runs. A card shows a
model status only when the status answer names the applied revision and the card's model. A host card too shows a status
only for its own model, and drops it when the applied settings change. The host page shows Unknown whenever the settings
read fails, on the first load included, but not while it waits for an Apply within its deadline. A Save or Apply whose
answer is lost or refused shows Unknown, without an Active or success line, until a settings read that started after the
write settled succeeds. The read after a successful Save counts. The page stops waiting for such an answer after 60
seconds.

A successful host Save ends the earlier **Active**: the state is Unknown until its read succeeds. That read shares the
Save's 60 seconds. At the deadline the controls return and the state stays Unknown until a read that started afterwards
succeeds. The page compares the clock when an answer arrives, so a suspended tab accepts none after the deadline. A host
Apply ends without credit or blame when the host shows another revision, pending or active. The host has 60 seconds for
its first word and again after each answer that says it is applying, so the page follows it for as long as that lasts.
When a minute passes without one, the controls return and the state is Unknown until a new read succeeds; no answer that
arrives later ends the Apply. **Changes are active** stands only while the newest read shows the confirmed revision. A
host read that no longer counts is not shown at all, so no control acts on its revision. The host's fields, those of
every settings group included, are disabled while its Save is out. Once an Apply has ended in any way, a lost, refused
or silent one included, the page shows no running model, status or limit from before it: they return with a read of the
running settings that started after the settings read had settled what the host does. The running settings are always
read after the host has answered or has failed to, and they are shown only while the host's state and revision are the
ones they were read under: another session can have activated something in between, also before this page heard from the
host. The model status is first read once the running settings are, and a later revision drops it. The host reports an
accepted Apply as `applying` from its first check on, also while it still prepares the container. It stores a rollback
before it puts the earlier files back, and after a restart of its service it goes on with the activation or the rollback
that was interrupted. A rollback replaces only content that it knows, the failed or the earlier one. It checks both
installed files and the stored earlier content before it replaces anything, and both files again once the containers
have started. A file that somebody repaired meanwhile stays, and the state is `failed`. An activation in its store that nothing works on is
reported as `failed`. A manual refresh has no deadline: its answer counts, however late, unless a newer read or write
came first. The page looks at the host no later than the deadline, and not again after it.

On a standalone page the model status shows the last call, and the check and balance that an earlier refresh left in the
core. The live check of [Model Status](site.md#model-status) runs when the owner presses **Refresh status**, never on
opening the page or during setup, because it contacts the provider. Setup makes no model call.

### Typed Owner Operations

Both the UI and host CLI use these protected routes, not direct edits or general-purpose host commands.

| Method | Path                                         | Body and result                                                                                            |
| ------ | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| GET    | `/owner-api/core/standalone-config`          | Sanitized saved/applied models, revision IDs, configuration and activation status                          |
| PUT    | `/owner-api/core/standalone-config`          | `{ expectedRevision, main, fallback, media? }`; strict model targets or null, optional write-only `apiKey` |
| POST   | `/owner-api/core/standalone-config/activate` | `{ expectedRevision }`; 202 for accepted restart request, not applied success                              |

The read and save envelope is
`{ schemaVersion: 1, configuration, savedRevision, appliedRevision, activation, lastFailure, saved, applied, optionalRoles }`.
Revision IDs are UUID strings or null; `saved` and `applied` are null or model pairs with
`main` and `fallback` fields, each null or a target plus `credentialConfigured: boolean`, and an additive
`media` field with the strict media target (or null) and credential flag. New cores advertise
`optionalRoles: ['media']`; a previous core omits this marker. CLI and UI media edits require the marker,
while existing main/fallback clients may omit the media field. No key or credential reference content is returned. `activation` is `idle`, `requested`, or `starting`.
`lastFailure` is null or a safe reason code; never an upstream response. A stale expected revision returns
409 `stale_revision`, invalid model fields return 400 `model_config_invalid`, and a running activation
returns 409 `activation_in_progress`. The activation endpoint returns the same readback with HTTP 202.
Legacy requests to these routes return 503 `capability_unavailable` without granting a second authority.

### Controlled Activation

Saving is separate from activating. If the saved ID differs from the applied ID, report
`pending_activation` (unless stored data is invalid). Clicking Apply or the CLI activation operation
requests the exact saved revision. The process schedules its own graceful stop only after the authenticated
202 response is written. Docker's restart policy brings up a new core; no web route invokes Docker or
a host subprocess. At boot the core atomically claims the requested revision, validates its files and builds
the candidate runtime. Only after storage, both listeners and runtime construction succeed does it commit the
applied pointer and clear the claim. No new gateway turn runs on a claimed but uncommitted revision.
In-flight turns drain on their original applied revision.

A construction failure keeps the old applied pointer, clears the claim with `activation_failed`, and
restarts once on the last good applied state. If a process dies while a claim is present, the next boot
marks that activation failed instead of looping; the saved candidate remains available for explicit retry.
An invalid applied store reports `invalid` and an inactive chatbot when essential storage remains usable.
Deployment or storage failure is still a failed service start. Never report a saved revision as applied
on a successful HTTP write alone. UI and CLI poll the protected readback with a bounded deadline and
compare the expected applied ID. The core reports model `configured` independently of Hermes connection;
with neither a verified adapter nor a ready managed link, chatbot remains inactive with reason `hermes_disconnected`.
[Standalone Service Readiness](system.md#standalone-service-readiness) owns the rule.

## Host settings, routines, markets, and files

These pages reach the host owner service through the core's same-origin
`/owner-api/` prefix. Owner credentials travel only in the protected header.
The core strips the prefix, forwards, and propagates refusal or service
failure. Core paths such as `/api/chats` keep their own shapes. See
[site](site.md#owner-page-edits).

| Field                                                                                                      | Authority and source                                                                                          | Mutability                                                           | Writer, revision, audit                                                                                                                                                                                                                                                                                                 | Applies                                                            | Conflict or pending gate                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Tests                                                                                                                                                               |
| ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Host models, provider endpoint, effort, Ollama probe, model refresh, search provider, learning and lessons | Host owner service; the probe reads only the model list and never saves the entered endpoint                  | Host-owned; the editor keeps its local draft until Save or Revert    | Host settings write of only the affected public keys after a fresh `GET /api/settings` compare; the masked `GET` readback must show the sent values before the draft clears; a failed read keeps the draft and marks the target offline; a failed load disables Save until Retry succeeds                               | Host applies; dashboard reads back the saved target                | Compare-before-save on the affected public keys only; a no-op (draft equals base) sends no `POST`; a stale compare keeps the draft and names the changed keys; read-only keys (`search.modes`, `search.exa_key`, `search.exa_off_until`, `search.usage`, `models.catalogue`, `models.providers`, `models.local_available`, `models.env_chat`, `models.env_agent`, `learning` counters, `learning.env_off`, `lessons.paused`) and the `models_probe`/`models_refresh` actions are never sent; the model refresh action carries no writable field and only re-reads; the probe never saves | `tests/contract/dashboard-host-settings.test.ts` (synthetic two-session stale, failed-readback offline, no-op, malformed)                                           |
| Avatar, voice provider and language, mute, home integration, soul, rules, and agents documents             | Host owner service and host files                                                                             | Host-owned                                                           | Host settings and file writes with `file_delete`; kind, name, and UTF-8 byte count verified on the receipt; a file save re-reads first and refuses to overwrite text another session changed; home sends `{ ip }` plus an optional write-only `token`, and readback checks only `home.ip` and the `home.token_set` flag | Host applies; dashboard reads back public state                    | Never send, store, or log the home token; `home.token_set` is a read-only flag and is never sent; `tts.auto_tts`, `tts.unreachable`, and `tts.lang_unreachable` are read-only and never sent; `tts.langs` and `tts.providers` are read-only option lists and are never sent as values; guard unsaved navigation and disable save after a failed load; residual window: the fresh-`GET` compare and the write are not one atomic host transaction, so two writers inside that window still last-write-win — this is detection, not host CAS, and no claim beyond it is made               | `tests/contract/dashboard-host-settings.test.ts` (write-only credential, read-only, unsupported-field cases)                                                        |
| Market watchlists, per-chat inheritance, alerts, digest hours and recipients                               | Protected market writer plus host watchlist reads; the core writes the same markets file the owner tools read | Host-owned with core-managed market writes                           | Market file replacement carrying the previously seen field values; a conflicting write returns 409; the client rejects an incomplete acknowledgement                                                                                                                                                                    | Host applies; digest edits preserve the other recipients and hours | Preserve unrelated rules and recipients; per-chat watchlist edits check the returned scope and render stored tickers with the inheritance flag; stale market edits are refused, not merged                                                                                                                                                                                                                                                                                                                                                                                               | `tests/contract/owner-markets.test.ts` covers the host adapter. `tests/browser/dashboard-routes.browser.ts` opens the market tabs and retries unavailable settings. |
| Routines (Cron list, archive, create, edit, run, rename, pause, remove), service health and restart        | Host scheduler, host service manager                                                                          | Host-owned; core-managed `aira:` jobs are read-only in the dashboard | Host scheduler writes; renaming a routine preserves its full stored prompt when the host returns a shortened preview; service actions check the resulting unit state                                                                                                                                                    | Host applies                                                       | Preserve custom schedules unless edited; refuse protected-job mutation; core-managed jobs cannot be edited from the dashboard                                                                                                                                                                                                                                                                                                                                                                                                                                                            | `tests/browser/dashboard-routes.browser.ts` covers the managed read-only routine, deleted and failed lookups, and service health navigation.                        |
| Owner uploads, send targets, options, progress, history, and reconciliation                                | Host upload and send transport with send history                                                              | Host-owned                                                           | Host send operations; a lost acknowledgement is reconciled by checking recent sends before retrying, never by resending blindly                                                                                                                                                                                         | On gateway acknowledgement                                         | A refused write keeps its draft; an unknown outcome stays unknown until positive evidence arrives                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `tests/contract/owner-message.test.ts` verifies the existing file-send proxy route. Browser upload progress and history have no field-level assertion.              |

## Appearance

The dashboard stores the palette and finish together under `aira-appearance` as JSON
with `palette` and `finish` string IDs. Existing plain-text finish IDs restore the AIRA
palette and the saved finish. Unknown palette or finish IDs restore their respective
defaults; malformed JSON restores both defaults. The appearance page previews the draft
locally; Apply writes the pair, Cancel or leaving the view restores the saved pair.
Other tabs observe saved changes through the storage event; an unsaved draft is retained.
The selected palette drives the backdrop and the dashboard reading-surface and accent roles
together. Solid surfaces use the palette-derived opaque fill; forced colors use system colors.
The selected finish determines the [shell glass treatment](dashboard-routes.md#owner-workspace-refinements);
its profile is not a separate saved preference. The Light/Dark, cursor glow, and solid
surface preferences remain independent.

| Field                                                                                                           | Authority and source                                                     | Mutability                                             | Writer, revision, audit                                                                                                                                                                | Applies                                                | Conflict or pending gate                                                                                         | Tests                                                                                                                                                                                                                                 |
| --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Theme, rail, display toggles and market sort (`tolongai-theme`, legacy `mirai-theme` migration, `markets.sort`) | Owner device `localStorage`                                              | Immediate local preference; per device, never per chat | Browser writes only; no core route, no audit row                                                                                                                                       | Immediately on the device                              | Restore defaults locally when obsolete; validate restored values; reduced motion falls back to the static finish | `tests/browser/dashboard-routes.browser.ts` verifies display toggles after refresh. Market sort has no field-level browser assertion.                                                                                                 |
| Palette and finish (`aira-appearance`)                                                                          | Owner device `localStorage`                                              | Local draft until Apply; per device, never per chat    | Browser writes the validated pair together; no core route, no audit row                                                                                                                | Preview in the active view; Apply saves for the device | Cancel or navigation abandons the draft; storage events update the saved pair without discarding a pending draft | `tests/browser/dashboard-routes.browser.ts` verifies preview, apply, cancel, reload, migration, invalid storage and cross-tab updates.                                                                                                |
| Owner credential (`tolongai-token`)                                                                             | Owner device `localStorage`, sent in the owner header on protected calls | Device secret                                          | Browser storage only; arrives in a sign-in link fragment that is removed before the first request; kept out of request URLs, telemetry and serialized preferences; first 401 asks once | Until cleared                                          | Treat as a credential, never as presentation; excluded from preference migration                                 | The production journeys in `tests/browser/dashboard.browser.ts` authenticate on a fresh browser; `tests/browser/sign-in-link.browser.ts` signs in from a link. `tests/contract/owner-message.test.ts` checks owner-token enforcement. |

## Owner-authored text

| Field                                                                                                      | Authority and source                                                            | Mutability                                                       | Writer, revision, audit                                                                                                                                                                                                                        | Applies                                                                                                      | Conflict or pending gate                                                                                                                                                                                                                                                                                                     | Tests                                                                                                                                                       |
| ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| One confirmed owner message (`/chats/:id/send`, 1 to 4,000 Unicode code points, plain text, no model call) | Durable core identity, one resolved DM or group target, gateway acknowledgement | Owner confirmation starts exactly one dispatch per submission id | `POST /owner-api/messages` commits a reservation (target, submission id, fingerprint, outcome unknown) before calling the host send transport; only the creator dispatches; `GET /owner-api/messages/:submissionId` reads the recorded outcome | On gateway acknowledgement (`acknowledged`); `refused` on definite pre-dispatch refusal; `unknown` otherwise | Resolve exactly one known chat; reject invalid input before dispatch; duplicate submission with matching content returns the recorded outcome, with different content or target returns 409; a lookup miss returns 404; never retry an unknown reservation with a new dispatch; restart looks up the existing identity first | `tests/contract/owner-message.test.ts` covers duplicate, concurrent and uncertain dispatch, restart, Unicode limits and redacted storage on a fake gateway. |

## Remaining installed checks

Exercise the protected routes on the installed build, including the owner credential, real host revisions,
rollback to the prior entry and preservation of writes since the switch. Keep private values out of the
release record. See [deployment](deployment.md) and [traceability](traceability.md).

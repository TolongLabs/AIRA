# Agents MCP

AIRA carries short messages between people and their own open coding sessions. It cannot start a session, wake it,
change native permissions or answer a permission prompt. This contract applies to the legacy gateway only.

1. [Connection](#connection)
2. [Authority](#authority)
3. [Commands](#commands)
4. [Gateway](#gateway)
5. [Delivery](#delivery)
6. [Privacy](#privacy)
7. [Operator Controls](#operator-controls)
8. [Activation](#activation)

## Connection

`agents.enabled` defaults to `off`. Off means no listener, note, tools or claims. The core still sweeps old files.
When on, require a bare HTTPS `agents.publicUrl`, a readable gateway key, strict gateway authentication and legacy mode.
Publish container `agents.port` (9884) only on loopback. The TLS proxy replaces `agents.clientIpHeader`, never appends.
An empty setting shares one address bucket. Disable access logs for paths, bodies and query strings. Validate Host
and any Origin. Reject unknown paths, sessions and arbitrary metadata URLs. Accept only the following routes.

| Endpoint                                                                                                          | Access And Limit                                                                   |
| ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `GET /healthz`                                                                                                    | 204, empty                                                                         |
| `GET /.well-known/oauth-protected-resource` with or without `/mcp`, `GET /.well-known/oauth-authorization-server` | 60 per minute per address                                                          |
| `POST /oauth/register`                                                                                            | Public clients with loopback redirects only, 8 KiB, 10 per hour, 200 registrations |
| `GET /oauth/authorize`                                                                                            | 60 per hour, sign the request for ten minutes without opening a login              |
| `POST /oauth/connect` and `/oauth/finish`                                                                         | Same browser, 4 KiB, three pending per address and 50 total                        |
| `GET /oauth/connect/status`                                                                                       | Login cookie, once a second                                                        |
| `POST /oauth/token` and `/oauth/revoke`                                                                           | 8 KiB, 30 per minute                                                               |
| `POST /mcp`                                                                                                       | Bearer key, 64 KiB, 60 per minute per key. GET and DELETE return 405               |
| `PUT /files/:token`                                                                                               | One use, at most `agents.maxFileBytes` (5 MiB)                                     |

Use OAuth authorization code with S256, resource equal to the MCP URL, scope `sessions`, and an exact registered
loopback redirect except the port. Fetch client documents only for the known Claude Code, Codex and OpenCode URLs.
Forbid redirects and mismatched ids. Cap at 16 KiB and five seconds, cache for a day. Treat registered clients as
unverified. Use secure, HttpOnly, SameSite=Lax per-login cookies, signed forms, no framing, storage or referrers.
Evict only unclaimed logins and unused registrations under pressure.

Explain app scope, sensitive text, data retention, operator access, WhatsApp copies, model exposure and history.
Name Cloudflare as a carrier only when the public address is under `workers.dev`. The first view always shows a
summary of what AIRA gets, where it goes and how long it stays, and one warning. The smallest layout shortens it. Privacy Details replaces the card's contents with the rest. The sign-in pages never scroll. The card
changes layout, splits the details into pages and shrinks last, so every disclosure stays reachable in any window.
Follow the system theme, embed the dashboard fonts and load nothing from another origin. Suggest an editable computer
name from the browser's operating system. Show the approver, app and computer before Finish.
Offer the `yes` command only after the claim, and ask the person to read the WhatsApp message first. Stop at the
server's deadline, even in an outage. Count it from the moment Connect was pressed, so a slow answer never
moves it. It also ends Finish. Return 503 for an internal fault, and let a
server or network fault be tried again.
Use same-origin fetch requests in CORS mode for both browser forms. This preserves the page origin even under
`no-referrer`. Keep the exact origin check for all requests. The forms request JSON explicitly, receiving the
link code at Connect and the checked loopback destination at Finish. Navigate only after the second user click.
For ordinary form clients keep the HTML and HTTP 303 responses.
Require a machine name and consent. Show a four-character random code containing a digit, with a copy button and
the time left. The allowed person must
type `link CODE` and `yes CODE` in their DM within ten minutes. The gateway helper and the core both ignore WhatsApp
code, bold, italic and strikethrough marks around a login reply. Bind the claim to that person. Five wrong claims in
an hour block further claims for an hour. Show the approver before Finish. Issue a one-use 60-second grant, bound to
client, redirect, verifier and resource. A reused grant ends its connection. Each login creates a fresh connection,
adding a suffix for duplicate machine and app names. Nothing is inherited. Use the DM label or a verified
identity's display name for an empty label. Never show a phone number or a native id as an approver.

Keep only hashes of 32-byte secrets. Access lasts one hour. Refresh lasts 60 days from use. Derive the next refresh
with HMAC under a private key so concurrent refreshes within 120 seconds agree. Later reuse ends the connection.
Revoke immediately and check the current resource on each call. Limit each person to ten active connections and each
connection to 30 sessions. Replace only a session idle for a day.

## Authority

The authenticated door supplies the actor. Only a current allowed person can use their own connection. Each
`check_in` binds a handle to the connection and a hash of the client session id. Prefer a harness-supplied id.
Every other call requires the same pair. A handle alone cannot move between sessions. When the client supplies both
values, a mix-up of both on the same key remains possible. Validate stamping and resume behavior before enrolment.

Each session begins in its owner's DM. Sharing requires an active enabled group and current bridge evidence that both
the person and bot belong. Use only bridge-proven aliases. Conflicts and unknown membership fail closed. Membership
must be younger than ten minutes to share and ten seconds to deliver. Recheck on confirm and claim. Unsharing,
a project change or a departure cancels pending group work. Other speakers cannot see, answer or manage the session.
Group replies never include machine, project, connection status or another person's session list.
For a member who mentions AIRA while quoting another person's group card, a refusal can repeat only the name
already displayed on that share. Recheck the share and the owner's membership at claim time. Otherwise use
“this session” without a name. Consume unmentioned replies silently.

The five tools are `check_in`, `report`, `ask_user`, `get_messages` and `send_file`. Serve both MCP eras through the
stateless SDK handler. Every successful call can carry the oldest ten waiting messages as structured content and
equivalent JSON text. Errors have a code and no messages. A repeated operation id returns just its first result,
even across report and question calls.
A report closes open questions on success. Limit questions to three open per session, waiting messages to 20,
finished cards to six per session per hour and all cards to 30 per person per hour. Excess reports update the list.

## Commands

Only a leading `/dev` runs a command. Ignore case, leading whitespace and a verified group address. An unquoted
question such as “what does /dev status-only 3 mean?” stays in ordinary chat, even if it ends in a valid command.
Keep the usual group addressing, quote and approval checks. List 20 sessions per page, with stable numbers and
group letters for 30 minutes. In DMs support help, page, share, unshare, status-only, data, forget and disconnect.
Groups get the speaker's shared names and states or the same empty answer for everyone. Build group lists at delivery.
Direct slash replies use [Title Case labels](tools.md#direct-command-answers). Other answers use the bound pack.

Before the first connection, DM `/dev` shows the setup guide. Give each supported app one bullet with its add and
login commands together, because they run in order. Then explain the browser approval, the code and Finish. The
`agents_lookup` setup topic returns the same commands.

### Access Requests

Three permissions stay separate: who may DM the bot, which groups it answers and who may connect a coding agent. A
request asks only for the last one and grants nothing.

While Agents is on, the poll lists each active, unmuted DM without agent access in `requests`, apart from the chat
marks. The adapter keeps that list in memory only and forwards a leading `/dev` from it. Sign-in codes, questions and
every other message stay ordinary chat, also after access ends. If the core refuses the request or stays unreachable
for five seconds, `/dev` becomes ordinary chat too. An older adapter ignores the list. Quotes, forwards and groups
never create a request. Someone with working access in one DM needs none, so another DM of theirs is not listed. Check
mute again at admission, and require the sender to be the person the DM belongs to.

Keep one `agent_request` row per person with the DM, state and times, never the text. A waiting request lapses after
seven days. A declined person can ask again after a day. A block lasts until the owner clears it. Repeating `/dev`
keeps the first request time. Reply with fixed text and no model call. A decline and a block give the same later
answer. Mark these replies in the outbox with the reason `access_pending` or `access_refused`. They are the only agent
text that can leave a DM where Agents is off, and a decision cancels one that no longer holds. Any waiting
delivery gives its chat an `off` mark when Agents is off there, because the adapter sends only to marked chats.

Do not keep the native id of these answers. They hold nothing about a session, so a reply to one is ordinary chat.

A receipt is checked before anything else, even while Agents is off, so a retry never gets a second answer. After five seconds without a usable
answer the adapter cannot know whether the core kept the request. It prefers a possible second reply to a lost message.

Approval enables Agents in the DM that asked and sends one DM that says to use `/dev`, unless access ends first. Refuse it with
`identity_conflict` when the bridge ties that DM to another person. The list shows the same conflict, and
`clear_conflict` removes that tie until the bridge reports it again. A request from a DM that is no longer active is
hidden. Only a waiting request can be approved. A block also removes any access the person still has, so it ends with
an unblock, a new request and a new approval. Declining, blocking and unblocking send nothing.

A restore that revokes access removes waiting and declined requests and keeps blocks. Decisions do not advance the
epoch, so any other restore returns requests to their state in the backup. One can wait for the owner again, and it
still grants nothing.

DM `/dev help` uses the grouped bullets of `/help`. Bold commands and put kebab-case argument labels in inline code.
Explain each command beside it. Show how to undo sharing and status-only mode. Use no sample or personal
values in this guide or the deletion hint in `/dev data`. Point to the DM `/dev` list for current values.
A bare subcommand missing its arguments or a command ending in a question mark also shows the guide without
making a change. Keep group management in DMs.
When enabled, answer conversational questions about these commands in either chat using the read-only
`agents_lookup` help topic. Return only the generic guide. Explain the relevant command in character without
preparing a draft, guessing identifiers or disclosing private sessions, machines or groups. Withhold the draft
tool when an ordinary message includes a `/dev` command example, including quoted or formatted examples.
A file path such as `./dev.sh`, `~/dev` or `/dev/null` alone does not count as a command example.

The optional `agents` block in `lines.yml` covers all sixteen moments. Each has one to five single-line variants of
at most 160 characters. Permit only one optional `{session}` slot and forbid it on confirmation, group-next, login,
cancellation, unavailable, gone and trouble lines. Avoid consecutive repeats. Check for factual claims.
Keep name case in every bubble. Quote every agent line, remove controls and neutralise numeric tags. Leave status
and actions outside the quote. Status-only mode drops incoming agent text before storage.

A short static note and a per-turn line expose counts. Only `agents_lookup` can return names, filtered before
matching. Include `agents_prepare` only when a session is available here. Keep the added cost within 500 tokens.
Preparing a message, file or next group result creates a draft. Return `NO_REPLY`, mark the turn declined and skip
memory. Show the destination and two choices, `1` to send and `2` to cancel. Accept clear whole replies like
“yes please”, “go ahead”, “no thanks” or “cancel it” regardless of case, spacing and common punctuation.
Require the same author and chat, a confirmed card delivery before the reply and a live draft under ten minutes old.
A short unquoted DM can decide a single pending draft. With multiple drafts, an open question or a pending login,
ask them to use WhatsApp Reply on the intended card. Require that reply in groups. Never guess from partial matches,
conflicting words or questions. Clarify uncertain decisions without changing the draft. Preserve explicit
`send K7` and `cancel K7` for old cards. Check any quoted id against its card. Login still requires the exact code.
Never reuse a code for a person within a day. Limit drafts to 100 per day.
Only the next finished or failed result consumes a confirmed group post. It lapses after a day.
On both transports a successful preparation ends the turn. Admit no later tool, answer or correction.
Return the last three real problems to that speaker in a DM, with only the code, time and known disconnect cause.
In groups return only `off_here` or `ask_in_dm`. Record no user text in diagnostics or the problem history.

A quoted answer goes to that session. Replying `edit: new text` to a message or file confirmation replaces the
draft and requires fresh approval. Only a quoted result, failure or question starting with “explain this” may
consume the text. Take it atomically, make one API-only, tool-free request
with no history and a 20-second timeout, and send only to the DM. Enforce the optional spend gate and
`agents.explainPerDay` (20) before consuming. Never log diagnostics or retry. Without an API role leave the text intact.

## Gateway

Keep the new options commented in the shared installer template. Previously released cores reject unknown keys.
The current schema applies the defaults even when an existing installation has no new keys.

Use `/data/agents/gateway.token` (0600). Write 32 random bytes as 64 lowercase hex characters and a newline.
`gateway.requireToken` supports off, warn and on for completions, context and
autofetch. Provision atomically in warn mode. Read only an owned private key in a 0700 directory. The host helpers
use the existing gateway environment variable `AIRA_HOST_DATA_DIR` as their root. The deployment probe, simulator and
bench use the key of their own scratch store. Log a missing credential with the matched route, never the header.
Check the bearer before reading bodies. Always authenticate the six POST routes under `/v1/aira/agents/`.
At shutdown refuse new claims, end waits and accept authenticated acknowledgements for outstanding deliveries
within the existing shutdown grace period. Finish outstanding acknowledgement responses before closing. A dropped
response must not stall shutdown. Accept repeated failure acknowledgements for a refused delivery even after its
retry becomes due or is cancelled, without changing its state.

| Route   | Purpose                                                                                                   |
| ------- | --------------------------------------------------------------------------------------------------------- |
| quote   | A native id is authoritative. A matching preview of an uncertain send means lost. Hold unresolved claims. |
| ingress | Deduplicate using chat and message id. Accept only authored actions.                                      |
| poll    | Return due ids, membership probes, enabled or marked chats and per-chat outage lines.                     |
| members | Refresh allowed participants and bridge-proven aliases. An empty response gives no evidence.              |
| claim   | Recheck authority and render current data into a five-second lease.                                       |
| ack     | Confirm, fail or mark uncertain. Retain native ids even after deletion.                                   |

Before Hermes builds any event, isolate potential bot replies, first-token `/dev` and whole code messages in marked
chats.

A code message is a DM that the core's login parser accepts: ignore the style marks, any JavaScript white space around
it and between its two words, and letter case. Hold it from any DM, and judge it only by the marks of a poll that
started after it arrived. If they enable its chat, send it to ingress without a quote lookup or a quoted id, and drop it
unless its authorship is proven. Otherwise it is ordinary chat. A code that replies to an agent card in a chat with
agents off stays an agent event, because the card may hold agent content. Codes have their own ordered queue per chat
and never delay other messages or their batch. A code wakes the poll, so the wait is usually under a second, plus the
next fetch. A running poll cycle finishes its sends first. The first such poll answered within 30 seconds decides, also
when the helper acts on it later: retries then stop 30 seconds after arrival, or 5 seconds after the first attempt
starts if that is later. Drop a code that no poll has judged within 30 seconds, and drop at once one longer than the
ingress text limit of 16,384 UTF-16 units. A failed helper cannot know newer marks: the offline filter drops every code
from a DM, whatever the saved marks say.

For an enabled DM with an open draft, poll also sets `approval: true` before card delivery. Offer short unquoted
authored replies (up to 96 Unicode characters before trimming) to ingress with `approvalOnly: true`. Match complete
decisions. A reply like “2 pm works” is ordinary chat. Only an explicit `ordinary: true` refusal releases these to
normal chat. Never record an agent turn for that refusal. Check raw origin, gateway sender rules, identity and
authorship in order. Never let a failed classifier pass a possible agent quote to the window, autofetch or group
context. Preserve ordinary chat. Persist marks before claiming. A verified group address followed by a leading agent
command stays isolated even if a second address prevents proof of the full text. Never execute such ambiguous text. Poll
every second. Hold a failed lookup for up to 30 seconds, then use the chat's outage line. Journal only ids and times.
Delete temporary files at startup and after sending.

### Adapter Installation

Keep the listener off during installation. With the selected gateway stopped, preserve its helper, journal and
seven reviewed files. Use a staged copy of the reviewed gateway and the release's `deploy/gateway` directory.
Install `legacy_photo.py` as `gateway/aira_legacy_photo.py` and `aira_agents.py` as `gateway/aira_agents.py`.
Both agent patches verify this exact pair, the Git pin and the complete seven-source tuple before any write.
A complete current or previous photo overlay may be present. Apply the three opt-in patches individually.

```sh
for name in legacy-photo agents-first bridge-mentions
do
  python3 deploy/gateway/patches.py --hermes-agent "$STAGED_TREE" --only "$name" --python "$PYTHON" || exit 1
done
for name in legacy-photo agents-first bridge-mentions
do
  python3 deploy/gateway/patches.py --hermes-agent "$STAGED_TREE" --only "$name" --python "$PYTHON" --check || exit 1
done
```

Run the [owner photo checks](deployment.md) on both baselines before installing the verified files. Verify the
ordinary reply path, quoted replies, marks, outage text and mentions with synthetic data. A missing or failing
helper after startup must still keep marked events from Hermes. Keep the filter and journal on rollback.
Follow the [activation checklist](#activation) before enrolling anyone.

To update an attached gateway, stop it, replace `gateway/aira_agents.py` with the release's file, then run the
`agents-first` command above, with and without `--check`. The first `--check` reports an earlier overlay as absent.
The apply run upgrades it in place.

## Delivery

Save the native id of a confirmed group-post request for a quoted reply when native mentions are unavailable.
Use one outbox. `agent_reply` bypasses mute and quiet hours. `agent_update` is suppressed on mute and held during
quiet hours. Acknowledging a card or DM list clears the outcomes it showed. Keep missed outcomes for 30 days,
including after session deletion. A claim can still arrive for five seconds after revocation. Retry definite failures
after 5, 30, 120, 600 and 1800 seconds. After two minutes a lost claim is unknown and cannot be retried.

Reserve messages transactionally and mark pickup only on a complete response write. A closed connection or restart
returns reservations. Resend includes only the last ten minutes, with the same ids. Limit pickups to ten in that
period. Calls wait up to 110 seconds for Claude Code or 50 seconds otherwise. Send progress every 15 seconds.
One wait per session replaces the earlier one. Cap at ten per key and 100 total. An idle agent must call again.
A legacy cancellation can arrive on a separate POST. Release matching waits on that authenticated connection
without pickup. If two legacy sessions on it used the same request id, release both. Never cancel a different
connection or a modern stream by request id. Keep request ids in memory only while waiting.

A confirmed file request grants one short-lived PUT bound to its connection, size and request. Claim before streaming.
Check exact length, extension, magic bytes and UTF-8 without NUL for text. Allow PDF, HTML, MD, TXT, CSV, JSON, PNG and
JPG. Discard partial bytes, allow up to three attempts and never serve the file. Send as a document and delete.

## Privacy

Each accepted adapter event records its internal ids, time, input character count and outcome in one command turn.
SQLite holds metadata only. Keep text and uploads in `/data/agents/{text,files}` with directory mode 0700 and file
mode 0600.
Fsync before publishing. Use a single copy per text. Expire instructions after 23 hours. Check text deadlines
on every read and claim. Sweep before serving and every minute using the earlier of wall and elapsed deadlines at
23 hours 50 minutes. Explanations inherit the source deadline. Delete orphan and future-dated files at startup.
Delete uploads on settlement or within an hour. Limit each person to 400 texts and 15 MiB of files. Stop at 200 MiB
total or any disk warning. Exclude agent tables from archival and exclude the spool, keys and epoch from backups.

Use guarded transitions. Before reducing access, advance a counter outside backups. Commit the new epoch and all
cancellations together. Unlink after commit. If the database lags or a required counter is missing, revoke all
connections and shares. Expire silent sessions after seven days. Keep native ids for one year after a session ends.
No agent text belongs in logs, diagnostics, memory, SQLite, snapshots or archives. Ordinary chat requests and names
already mentioned in chat remain in its history. The bridge can retain its last 512 messages in memory.

## Operator Controls

The Agents tab lives under Automations. Require owner sign-in for GET `/owner-api/core/agents` and PUT
`/owner-api/core/agents/people/:subjectId`. The classic prefix returns 404. Show listener and adapter readiness,
missing lines, people and counts only. Return `{status,people}` for both routes. Accept a single `change` field
with `allow`, `remove`, `disconnect`, `clear_conflict`, `decline`, `block` or `unblock`. Audit each change. Allow
enables the DM. `requestedAt` names the request the owner saw. A decision on a request and `unblock` require it. Return
409 with `stale_request` when it is no longer the live one, and with `identity_conflict` as above. List the oldest waiting request first and show the number waiting on the tab. The dashboard
lists only people who asked, have access, are blocked or have an identity conflict.
Return 400 with `pack_lines_missing` for an incomplete pack, and 404 for an unknown subject. An inherited
setting must pass the same pack check when an override is cleared or a chat becomes active.
`features.agents` defaults to false. Reject enabling or binding a pack without complete lines. Alert on a silent
adapter, stuck deliveries, overdue spool, key reuse, restore resets and neutral fallback lines.

## Activation

Ship disabled. The isolated probe used a real Claude Code client for ten short tasks, ten report pickups and ten
wait pickups. All ten tasks reported. Wait responses took about 0.3 seconds in the test server. The SDK replay
ran 300 session calls with and without synthetic stamping. The synthetic journal matched 100 shuffled quotes.
These probes do not establish day-long pickup, native permission behavior or phone delivery.

The isolated release rehearsal used disposable CLI profiles, synthetic identities and a local TLS proxy.
Claude Code, Codex and OpenCode completed consent. The SDK used those grants to test both protocol revisions.
Three concurrent refreshes per client after a simulated two-hour sleep kept all connections active. The Python
adapter delivered 24 cards to a simulated endpoint with a p95 of 1.07 seconds. The slowest of three open waits
picked up its answer in 97 ms. A disabled restart after 25 simulated hours found none of the 33 test strings.
A separate rollback ended an open wait and cancelled a pending card and partial upload.

1. Release the pack reader first. Verify direct replies. Deploy the gateway key in warn mode. Configure all senders
   and require a full day without missing tokens before enforcement.
2. Verify both patches and the photo fixture against the installed gateway. Test real clients, id stamping, permission
   prompts, resume, fork, refresh after sleep, and a full workday of pickup with operator sign-off.
3. Verify 20 reordered quotes and tree rendering on Android and iPhone. Check the live gateway for canaries.
   Obtain approval for each private pack. Enable only with an empty allowlist and a verified TLS proxy.
4. Verify the external route allowlist, replaced client address and rollback. Pilot one owner for seven days,
   then one group and one more person for seven days. Confirm p95 delivery within five seconds, at least 99%
   confirmed deliveries and no more than 5% ordinary turn overhead. Retire the old relay only after approval.
5. On a wrong recipient or escaped text, switch off and restart immediately. Cancel all unsent work, keep the
   sweep and quote filter active and verify no listener. Before an older image, remove unsupported config and
   pack keys and empty the spool securely. Keep the gateway quote filter installed.

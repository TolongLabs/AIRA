# Agents MCP

AIRA carries short messages between people and their own open coding sessions. It cannot start a session, wake it,
change native permissions or answer a permission prompt. It runs on the legacy gateway, and in direct messages on a
standalone install with an attached Hermes profile. See [Standalone Transport](#standalone-transport).

1. [Connection](#connection)
2. [Leaving](#leaving)
3. [Authority](#authority)
4. [Commands](#commands)
5. [Gateway](#gateway)
6. [Delivery](#delivery)
7. [Privacy](#privacy)
8. [Operator Controls](#operator-controls)
9. [Activation](#activation)
10. [Standalone Transport](#standalone-transport)
11. [Guided Setup](#guided-setup)

## Connection

`agents.enabled` defaults to `off`. Off means no listener, note, tools or claims. The core still sweeps old files.
When on, require a bare HTTPS `agents.publicUrl`, a readable gateway key, strict gateway authentication, and legacy
mode or a [standalone install](#standalone-transport) ([ADR-0249](../decisions/0249-run-agents-on-an-attached-hermes-profile.md)).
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
| `POST /sessions/leave`                                                                                            | No login, always 204, 1 KiB, 10 per minute per address and 60 in total             |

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
type `link CODE` and `yes CODE` in their DM within ten minutes. [Gateway](#gateway) says which messages count. Bind the claim to that person. Five wrong claims in
an hour block further claims for an hour. Show the approver before Finish. Issue a one-use 60-second grant, bound to
client, redirect, verifier and resource. A reused grant ends its connection. Each login creates a fresh connection,
adding a suffix for duplicate machine and app names. Nothing is inherited. Use the DM label or a verified
identity's display name for an empty label. Never show a phone number or a native id as an approver.

Keep only hashes of 32-byte secrets. Access lasts one hour. Refresh lasts 60 days from use. Derive the next refresh
with HMAC under a private key so concurrent refreshes within 120 seconds agree. Later reuse ends the connection.
Revoke immediately and check the current resource on each call. Limit each person to ten active connections and each
connection to 30 sessions. Replace only a session idle for a day.

## Leaving

A client hook can say that its session ended with `POST {publicUrl}/sessions/leave` and the body
`{"client_session_id": "..."}`. The id is the one the session checked in with. In Claude Code, the `session_id` that a
command hook reads on standard input is `$CLAUDE_CODE_SESSION_ID`, also after `/clear` and resume.

The route needs no login. Every POST that passes the listener checks gets the same empty 204: a known or unknown id, a
malformed or oversized body, or a call over the limit. A declared length over 1 KiB, or a call over a rate limit, is
answered at once with `Connection: close`, and nothing is read. A body in chunks stops at the first byte over 1 KiB. A
body that does not finish within 2 seconds gets the same answer and the connection closes. None of these changes
anything, and all of them count toward the rate limits. Without `agents.clientIpHeader`, all clients share one address
bucket. AIRA compares the string as given, with no trimming or case folding, and logs neither the id nor the body. It
writes the answer before it looks the id up. A caller on the same connection may still measure a difference. The Host
and Origin checks and a lapsed or revoked standalone route refuse this route like every other. The TLS proxy must
allow the path.

Leaving only moves the last-seen time of each session that checked in with that id back to 30 minutes ago, so by at
most 30 minutes and never forward. It leaves a time that is ahead of the clock as it is. The list then puts it under
“Not Active” as “Seen 30m”. It deletes nothing, cancels nothing and sends no message: open questions, waiting
messages, shares and numbers stay. The session's next tool call makes it active again.

A person with a leaked id can show that session as not active until its next call, which also replaces its “Needs You”
or “Stopped” label, and nothing else. They cannot read it or learn whether the id exists. The seven-day expiry and the
replacement of a session idle for a day can come at most 30 minutes sooner (a server clock that is set back between two
calls can add that step once more), and a confirmation card can warn that the
session was last seen 30 minutes ago. A stranger who fills the total limit can stop real exit signals. Those sessions
then move after 30 quiet minutes.

### Claude Code Plugin

The repository is also a plugin marketplace (`.claude-plugin/marketplace.json`) with one optional plugin,
`plugins/aira`. The connection works without it. After [Finish](#connection), a person can add it:

```sh
claude plugin marketplace add TolongLabs/AIRA
claude plugin install aira@aira --config public_url=https://aira.example.invalid
```

`public_url` is that installation's `agents.publicUrl`, without `/mcp`. The `/dev` setup guide fills it in. The same
install command changes it later. Claude Code reads the saved option from user or managed settings, never from project
settings. A new session picks up the change.

The plugin has two command hooks:

- `SessionStart` adds one line that asks the agent to call `check_in` on its first turn, if the AIRA tools are
  available. It makes no network call, so a session appears after its first message, not at launch.
- `SessionEnd` sends the hook's `session_id` to [the leave route](#leaving). It sends nothing unless the address is a
  bare HTTPS origin and the id has the form `check_in` accepts. It follows no redirect, skips `.curlrc`, keeps the id
  out of the command line, gives up after one second, prints nothing and always succeeds.

The end hook needs `sh`, `sed`, `tr` and `curl`, which macOS and most Linux systems have. On Windows it needs
[Git for Windows](https://git-scm.com/downloads/win), which provides all four. Native Windows without it is not
supported: do not install the plugin there. A session that ends without its hook moves under “Not Active” after
30 quiet minutes.

### Codex Hooks

`plugins/aira/codex/hooks.json` holds the same two hooks for Codex, and its end hook runs the same script
([ADR-0270](../decisions/0270-ship-codex-and-opencode-hooks-as-files-to-copy.md)). The end hook may take three seconds,
the most Codex allows, because a login shell starts first. On macOS or Linux, after
[Finish](#connection), replace the sample address with that installation's `agents.publicUrl`:

```sh
raw=https://raw.githubusercontent.com/TolongLabs/AIRA/main/plugins/aira
mkdir -p ~/.codex/aira
curl -fsS -o ~/.codex/aira/session-end.sh "$raw/scripts/session-end.sh" &&
  curl -fsS -o ~/.codex/aira/sample.json "$raw/codex/hooks.json" &&
  sed 's|https://aira.example.invalid|https://your.aira.address|' ~/.codex/aira/sample.json > ~/.codex/aira/hooks.json &&
  mv -n ~/.codex/aira/hooks.json ~/.codex/hooks.json
```

If `~/.codex/hooks.json` was there before, the last command leaves it alone. Add the two events to it by hand. To
change the address later, edit it there by hand too: running these commands again does not replace it. With another
`CODEX_HOME`, use that folder in place of `~/.codex`.

**A new hook does not run until you trust it.** Open Codex, send `/hooks` and trust both. Do this again after a change
to a hook, such as a new address. Codex reports a session that you quit, but **not a closed terminal window** or a
terminated process. Those sessions move under “Not Active” after 30 quiet minutes. Windows is not supported.

### OpenCode Plugin

`plugins/aira/opencode/aira.js` is one plugin file. On macOS or Linux, replace the sample address, then start OpenCode
again:

```sh
mkdir -p ~/.config/opencode/plugins
sample=$(curl -fsS https://raw.githubusercontent.com/TolongLabs/AIRA/main/plugins/aira/opencode/aira.js) &&
  printf '%s\n' "$sample" | sed 's|https://aira.example.invalid|https://your.aira.address|' \
    > ~/.config/opencode/plugins/aira.js
```

- `session.created` notes the id of each new session. The session of a subagent is left out.
- `shell.env` gives the agent's shell that id as `OPENCODE_SESSION_ID`, and notes it too, so a resumed session counts
  once it has run a command.
- `dispose`, when OpenCode exits, sends all noted ids to [the leave route](#leaving) at once and gives up after one
  second. It sends nothing unless the address is a bare HTTPS origin, follows no redirect, prints nothing and never
  fails.

A killed OpenCode reports nothing. The [rate limit](#connection) lets 10 leaves a minute from one address take effect.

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
There, page 1 saves the order for that speaker and group, and later pages use it for 30 minutes. A session keeps its
number. A later page leaves out one that is no longer shared there, and one that joined waits for the next `/dev`.
AIRA hears from a session only when the agent calls a tool, so the list never claims that one is open. In a DM, show
each signed-in app that has no session, and move sessions without a call for 30 minutes under “Not Active”. They keep
their numbers. When a list would pass 3,900 characters, leave out the signed-in apps first, then the “Not Active” part.
Each row keeps how long ago it was seen, and in that last layout a time drops the word “Seen” where it would be longer
than “Working”. The limit never costs a session or a missed update for either one.
Direct slash replies use [Title Case labels](tools.md#direct-command-answers). Other answers use the bound pack.

Before the first connection, DM `/dev` shows the setup guide. Give each supported app one bullet with its add and
login commands together, because they run in order. Then explain the browser approval, the code and Finish. The
`agents_lookup` setup topic returns the same commands. Both then offer the optional
[Claude Code plugin](#claude-code-plugin), and link to the optional [Codex](#codex-hooks) and
[OpenCode](#opencode-plugin) steps, which are too long for a chat.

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

A short unquoted DM can also be meant for a waiting question. When the person has exactly one open question, its card
arrived before the message, and no draft or claimed login is open, make a message draft from that text. Confirming it
saves an answer to that question. Nothing reaches the agent before that. Offer this once per question, so later
messages are ordinary chat. A leading slash, a send code, a `/dev` example or a question mark is ordinary chat too. If
making the draft fails for any reason, keep no draft, answer with the usual notice, and count that as the one offer.
`edit: new text` keeps the question. An answer to the question cancels the draft. If the question closes or expires
before the confirmation is sent, cancel the draft instead of sending it and say that nothing was sent. If it ends
later, a yes or an edit says the same. The text never becomes an instruction.
The confirmation's outbox `reason` holds the question id. Only that question is exempt from the open question rule.

A command or code is a leading `/dev`, a sign-in code or a send code, also beside a mention or with the white space of
either parser. A code may also carry style marks. A styled `/dev`, such as the path `~/dev`, is ordinary chat. It never
becomes a draft, an edited draft, an agent message or an explain request, also as a quoted answer or in a group. A
refused edit leaves the draft as it was. The core never releases such a text as ordinary chat, whatever the adapter
offered it as. It runs it as a command or code, or refuses it with the usual notice. The core offers no unquoted text
longer than the 96 characters that the helpers send.

A confirmation of an offered answer is lost when it ends unsent or unproven, or lapses before it is confirmed. A missing
draft file ends it unsent. Then cancel the draft, say once that nothing was sent, and allow a new offer for the next
message while the question is open. Never send the answer without a yes. A draft that already got a yes or a no is
not lost, however its confirmation ends, even when that answer came too early to count.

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

A command answer or a notice has no session to act on. For a reply to one, the quote answer adds `ordinary: true`. The
adapter then releases the reply to ordinary chat without the quoted text, because a list can name private sessions.
A command or code in such a reply still goes to ingress, in groups too. The helper reads the raw text, its authored and
ordinary-chat parses, and each with mentions removed. An older adapter ignores the field and keeps the refusal. A reply
to a session card never gets it, even after the session is deleted.

Before Hermes builds any event, isolate potential bot replies, first-token `/dev` and whole code messages in marked
chats.

A code message is a DM that the core's login parser accepts: ignore the style marks, any JavaScript white space around
it and between its two words, and letter case. Commands and send codes accept the same white space. Hold a code from any
DM, and judge it only by the marks of a poll that started after it arrived. If they enable its chat, send it to ingress without a quote lookup or a quoted id, and drop it
unless its authorship is proven. Otherwise it is ordinary chat. A code that replies to an agent card in a chat with
agents off stays an agent event, because the card may hold agent content. Codes have their own ordered queue per chat
and never delay other messages or their batch. A code wakes the poll, so the wait is usually under a second, plus the
next fetch. A running poll cycle finishes its sends first. The first such poll answered within 30 seconds decides, also
when the helper acts on it later: retries then stop 30 seconds after arrival, or 5 seconds after the first attempt
starts if that is later. Drop a code that no poll has judged within 30 seconds, and drop at once one longer than the
ingress text limit of 16,384 UTF-16 units. A failed helper cannot know newer marks: the offline filter drops every code
from a DM, whatever the saved marks say.

For an enabled DM with an open draft, poll also sets `approval: true` before card delivery. It does the same while a
question card that is due with this poll, claimed or sent can still take an unquoted answer. Offer short unquoted
authored replies (up to 96 Unicode characters before trimming) to ingress with `approvalOnly: true`. Match complete
decisions. A reply like “2 pm works” is ordinary chat. Only an explicit `ordinary: true` refusal releases these to
normal chat. Never record an agent turn for that refusal. Check raw origin, gateway sender rules, identity and
authorship in order. Never let a failed classifier pass a possible agent quote to the window, autofetch or group
context. Preserve ordinary chat. Persist marks before claiming. A verified group address followed by a leading agent
command stays isolated even if a second address prevents proof of the full text. Never execute such ambiguous text.
Poll every second. Hold a failed lookup for up to 30 seconds, then use the chat's outage line. Journal only ids and
times. Delete temporary files at startup and after sending.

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
including after session deletion. A claim is a five-second lease, so a send that was already claimed can still reach
the bridge for that long after access ends. Retry definite failures after 5, 30, 120, 600 and 1800 seconds. After two
minutes a lost claim is unknown and cannot be retried. A standalone install also follows
[Route Revocation and Liveness](#route-revocation-and-liveness).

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
The saved order of a [group list](#commands) holds opaque session ids and no names. Each page keeps its own copy. The
minute sweep deletes all of them when the order is 30 minutes old, whatever became of their delivery.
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

## Standalone Transport

A standalone core runs this service only while its attached Hermes profile holds the `agents` capability. Every rule
above applies unless this section changes it.

| Transport                                        | Agents                                      |
| ------------------------------------------------ | ------------------------------------------- |
| Hermes v0.23.4 with typed v2 and the photo files | Direct messages                             |
| Hermes v0.23.2 or v0.23.3, or a v1 attachment    | Refused with `agents_transport_unsupported` |
| The managed WhatsApp runtime                     | Refused with `agents_transport_unsupported` |

### Agents Adapter Generation

- The generation adds the reviewed `aira_agents.py`, byte for byte, and one wrapper, `aira_agents_transport.py`. It
  patches only the native adapter: the message fetch, the bridge attach and the disconnect.
- It builds on the exact installed [photo files](deployment.md#separate-web-photo-activation), whose bridge patch proves
  who wrote a message. The photo route itself may be active or revoked.
- The wrapper takes the profile home, core port and gateway credential from the verified typed marker, never from the
  environment. It calls the core on its own HTTP session, because the adapter's session carries the bridge credential.
- `before_hermes` runs on each fetched batch before Hermes builds an event. If a helper is missing or fails, a built-in
  filter still keeps possible agent messages from Hermes and drops them.
- With the helper missing, the built-in filter also drops a direct message that looks like an agent command, WhatsApp
  style marks included, in every chat, with one log notice. It drops codes by the [Gateway](#gateway) rule.
- The adapter sends nothing to a group.
- Ordinary messages that wait in the helper are handed to Hermes before a shutdown.
- Sender checks, authorship proof, the journal and native ids work as on the legacy gateway.

### Held Messages

The [Gateway](#gateway) rules hold here through the same helper. A shared example list checks the core's parser, the
wrapper and the built-in filter. A standalone install adds these rules.

- **Trusted marks.** A saved file from an earlier process proves nothing. The adapter trusts its marks once a poll of
  this process has saved them. A failed save makes them untrusted, with or without a route, until a later poll saves,
  and the built-in filter then treats every chat as marked.
- **Before the first poll.** Until the marks are trusted, `/dev` and possible card quotes wait with no core call, for up
  to 30 seconds. A card quote is then dropped. An unquoted `/dev` or send code in a chat with no saved mark becomes
  ordinary chat, also when a shutdown follows. A route change or a shutdown within the 30 seconds, before a poll has
  judged it, drops it.
- **Judged once.** The first successful poll of a message's own route judges it, by that poll's marks and requests. That
  verdict holds through a shutdown, a route change or a later failed save. An expired card quote is not judged. A card
  quote that was judged and still waits gets its own `quote` lookup.
- **Request window.** A request that a poll finds has its five seconds from the moment its queue reaches it, within the
  30 seconds from its arrival.
- **Pasted commands.** `/dev` and access requests are read with JavaScript white space around them, so a leading byte
  order mark does not hide them.
- **Approval answers.** A complete decision by the core's grammar, whatever the draft offers, that was offered to the
  core is never released on a timeout, a lost response, a route change or a shutdown. It is dropped, with the outage
  notice only on an unchanged route. Unrelated text such as `2 pm works` is released.
- **Old group cards.** In a marked group, a reply that quotes a bot message is checked with the read-only `quote` route
  only. `other` releases it. An agent card, a lost card or no clear answer by the deadline drops it. It is never sent
  to `ingress`, and nothing goes to the group. Without an active route, the saved marks decide: such a reply in a marked
  group is dropped. All other group messages are ordinary chat.

### Agents Capability Negotiation

`POST /v1/aira/agents/attach` takes the gateway credential and a strict body: `schemaVersion: 1`, `adapterVersion`,
`profile`, `parentRouteId`, `action`, `deadlineMs` at most ten seconds ahead, `helperSha256` for the exact file pair,
and `routeId` on `disconnect`. `connect` needs the connected typed v2 parent with that route and profile, and a digest
from the release's list. It writes the private receipt `standalone/hermes-agents.json` and returns a new `routeId`.
Every attach call, for the parent or for agents, first reads the route state as described under
[Route Revocation and Liveness](#route-revocation-and-liveness). While that state cannot be read, it gets `503` and
changes nothing.

The six agent routes then need the gateway credential and the header `x-aira-agents-route` with the current `routeId`.
Check both before reading a body, and again after it. A missing, old or revoked route gets `403 agents_route_refused`.
A valid route without its lease, or a route state that cannot be read, gets `503 agents_route_waiting`.

A `403 agents_route_refused` is final for the adapter. It ends that route generation in memory, drops its waiting
agent events without a retry or a message to the chat, and releases ordinary text and access requests. Every other
failure keeps the outage behavior.
`connect` for the route that is already current returns it unchanged.

### Route Revocation and Liveness

**Revocation.** A route is revoked by a `disconnect`, by a new `connect`, by any change of the typed parent, and when
the core sees a mismatch. A revoked route never authorizes again.

A mismatch that is seen is final. The gateway door, the status, a poll and the sweep read the route state through one
function. When the row or the activation names a route and the row, the activation and the receipts no longer agree,
because a file is missing, different or malformed, that read revokes the route: row, activation, work and listener.
A file that cannot be read because of an I/O error only refuses, and revokes nothing. Each decision opens each file
once.

Once a revocation has taken effect, waiting calls and the listener end, also when a later write fails. The unfinished
cleanup is retried by the minute sweep, and is owed again after a restart. It is owed only once the route's row is gone,
so a later route is never its target. A disconnect whose receipt could not be written is finished by the sweep after the
cleanup, so that the adapter's own retry can still finish both. The activation file notes that receipt, so it is also
finished after a restart. A note that cannot be written is kept only until the core stops.

1. A route authorizes only while its receipt, the activation file `hermes-agents-activation.json` and the single row of
   `agent_route` all name it. Only a `connect` writes the row. The activation file is outside the backed-up trees, so a
   restored backup stays dormant. A revocation deletes the row, then invalidates the file, and only then changes a
   receipt. A stop at any step leaves nothing authorized.
2. A restored receipt, a restored parent receipt or a restored activation file, in any order, authorizes nothing without
   a new `connect`. A copy of the whole data volume, database included, is outside this promise.
3. The web photo route invalidates its activation before it changes its receipt in the same way.

**Liveness.** The route authorizes new work only while its helper polls. The helper polls about once a second, and one
bridge request can hold a poll back for 30 seconds. The capability therefore lapses 30 seconds after the last
authenticated, valid `poll` on the current route. A `connect` or a core restart alone holds nothing until the first
poll. A poll on the same valid route after a lapse reopens it, and its work is still there. The core decides a lapse by
the clock. A poll that arrives after it first ends everything that waited, then opens a new lease. An invalid poll body
renews nothing.

**After a revocation or a lapse**, every request checks for itself. New requests on the agent routes and on the public
listener are refused at once. The listener closes with its open connections. A waiting MCP call ends with `unavailable`
and no messages. The minute sweep is only a backstop. Two routes stay open: `poll`, which ends a lapse, and `ack` on the
current route, which only records what the bridge already did.

The lease ends at 30 seconds, also for calls that already wait.

A public request belongs to the route that admitted it. MCP and sign-in handlers compare that route after each wait and
before each write or answer, and refuse once it changed. MCP does so after reading the body, before any method. The owner
route checks readiness and the route id again after the body, with no wait before the change.

**Work in flight.** Work belongs to the route it arrived on. A revocation cancels it: unsent cards and replies, waiting
and handed-over messages, open drafts, file requests, open questions and unfinished sign-ins. A later route never resends
it, and nothing more goes to the chat. The one exception is a message the bridge already accepted. Its acknowledgement
can still be recorded on a later route, so that a quote of it stays known. Connections and sessions remain.

**What remains unavoidable.** The core and the adapter check authority last just before the bridge request. A revocation
in that window, or during the five-second lease of a claimed card, cannot take back what the bridge accepted.

### Standalone Limits

- **Direct messages only.** The core reports groups as unavailable, refuses sharing and sends no group card, whatever
  the adapter claims. `/dev help` and the agent's own instructions leave out the group commands.
- **Own messages only.** Pickup, resend and file requests read only what the connected person sent from their own allowed
  DM. At start, the core cancels group work that a database from a legacy host still holds, records each cancelled
  message as an outcome and logs `agents.group_work_cancelled` with counts.
- **Off without the capability.** With `agents.enabled: on` and no capability, the core starts, opens no listener and
  reports `agents_transport_missing`. It must not fail startup, or an owner who detaches Hermes loses the whole core.
- **Same privacy.** `/data/agents` keeps its layout and stays out of backups. A restore revokes every connection.
- **Visibility.** `features.agents` and the Agents tab appear only while the capability is held.
- **Health fields.** On a standalone install, `GET /owner-api/core/health` always has the boolean
  `capabilities.agents`. It is true only while the service is on and the capability is held. `agentsReason` is present
  only while the service is on without the capability, and its one value is `agents_transport_missing`. A core from
  before this feature has neither field, and a reader treats a missing capability as false.

## Guided Setup

`aira agents setup` gives a standalone install a public address and turns the service on. `aira agents status` reads.
`aira agents remove` undoes it. All three follow the [CLI rules](deployment.md#cli-results-and-commands).

On an install with the managed WhatsApp runtime, all three refuse with `agents_transport_unsupported` before they
create anything, and the message says why. `remove` still cleans up a setup that was left there.

### Address Choices

| Choice                        | Needs                                        | Who Can Read Messages in Transit |
| ----------------------------- | -------------------------------------------- | -------------------------------- |
| Tailscale Funnel, recommended | A free Tailscale account with admin rights   | Nobody else                      |
| My own HTTPS address          | A domain and a TLS proxy that the owner runs | Whoever runs the proxy           |

Cloudflare is not offered yet. It needs a Worker in the owner's account, and its private-service feature is in beta.

**Spike:** prove on the pinned Tailscale image that Funnel keeps the host name, replaces the client address header and
passes a 35-second wait.

### Setup Steps

1. **Check, read only.** A healthy standalone core that is running, the capability or an attachment that can gain it,
   complete pack lines, Docker, and free names for the project and network. Report every missing item with its fix,
   then stop.
2. **Choose and plan.** Show the choices with the table above. Then show the provider account, address, containers,
   config changes and restart. `--dry-run`, Esc or a refusal here leaves nothing created or changed.
3. **Attach.** Add the agents generation to the stopped profile. A running gateway is refused with the command to stop
   it.
4. **Connect.** Start the connector project. The provider sign-in link is printed to the owner's terminal and nowhere
   else: it is never an argument of an opener, which every process on the host can read. The credential stays in the
   project's private directory, never in an argument, a log or output.
5. **Turn on.** Write `agents.enabled`, `agents.publicUrl` and `agents.clientIpHeader` as one config change and
   restart the core once. Then ask the owner to start the Hermes gateway, and wait up to ten minutes for the
   capability: only a polling gateway [holds it](#route-revocation-and-liveness), and the address is closed without it.
6. **Test from the public address with nobody allowed.** The metadata route answers. The dashboard, the gateway, an
   unknown path, a foreign Origin and plain HTTP are refused, and a forged client address changes nothing. On the owner
   API only 404 passes: a 401 means that the API is reachable. Retry for
   up to five minutes, because a new address takes time to settle.
7. **Hand over.** The gateway keeps running. Tell the owner to send `/dev` in their DM, then to approve that request under
   **Automations → Agents**. Access starts only from a [request](#access-requests).

With `--non-interactive`, `--address funnel|own` and `--yes` are required, and a needed sign-in is an error.

### Connector Project

- It is a separate Compose project, `<core project>-agents`, under `<home>/agents`, with no published port.
- The connector reaches only a forwarder, and the forwarder only port 9884 of the core. So nothing else may ever
  listen there: a standalone core refuses to start when `site.port` is 9884, whether agents are on or not. Its gateway
  listens on 9881 and its site on `site.port` (published as 9890), so neither may be 9884. The connector never joins the
  core's network. Images are pinned by digest, run read-only without capabilities and restart with Docker.
- The standalone template sets `AIRA_AGENTS_CONTAINER: '1'`, so the core listens inside its container. Port 9884 is not
  published on the host, except on loopback for the **own** choice.
- A core update replaces only the core. The forwarder finds the new one by name.
- Funnel is granted to this one device, not to every member of the owner's network.

### Setup Journal and Removal

Each step is written to a private journal before it runs. On a failure or the next run after a crash, undo in reverse:
close the address, restore the config, restart the core once, then remove what this run created. The saved config texts
stay in the journal until the ready state is written. An undo that finds the config step without them fails. The
adapter comes out only of a stopped gateway, so undo asks the owner to stop a running one and waits up to ten minutes.
If an undo step fails, exit 5 and name what remains. A second run on a finished setup changes nothing.

Closing the address never depends on a file write. A journal that cannot be written, as on a full disk, is one more
thing that remains: the connector is still stopped, and the journal and the ownership record stay.

A setup that stopped before it wrote a connector file or began the attach changed nothing, so `remove` only deletes
the ownership record. When the added line cannot be taken out of `compose.yml` because the core image cannot be
verified, `remove` says that it stays.

`remove` needs a stopped gateway. It closes the address first, ends every connection, turns the service off, removes
the project, network and credential, signs the provider device out, and takes the adapter generation out of the
profile. It keeps the owner's allowed people and chats. A stopped gateway holds no capability, so `remove` ends the
connections by one core start with a placeholder `publicUrl` (`https://removed.invalid`): a core ends every connection
made for another address. It does this also when the config has no `agents` section, which it then adds and takes out.
The signed-out device stays listed in the Tailscale admin console until the owner deletes it. Changing the address signs
everyone out, so both commands say so before they ask.

A failed provider sign-out fails the removal, which can be repeated: the connector is stopped, so the address is closed,
and the credential stays. A timeout in a sign-out call counts as a failed sign-out, and the project is stopped all the
same. When the connector cannot start again to sign out, exits at once or never answers its status, the command says to
delete the device in the admin console, and the next `aira agents remove` finishes without the sign-out.

While the generation is installed, `attach-hermes` and `attach-web-photos` refuse changes with `agents_attached`. The
one exception is `attach-web-photos --disable`, which only withdraws a right and leaves the adapter files in place.
`aira update` refuses while web photos are active, and this exception lets the owner revoke them.

### Ownership

Nothing is changed or deleted unless this home can prove that it made it. A file name or a project name is no proof.

- Before the journal and before any change, setup writes `<home>/agents/owned.json`: the `installId`, the canonical home
  path, the SHA-256 of each file it writes there, the two folders it makes, the routes it negotiates and the SHA-256
  of the helper pair it installs.
- `setup` and `remove` refuse with `agents_not_owned` and change nothing when the record names another installation or
  another path. A copy of a home carries the same `installId`, so the path decides. A moved home is refused too: move it
  back, then remove.
- `remove` deletes a file only when its bytes match the record, or when it is in a recorded folder. Everything else
  stays and is named.
- The adapter in a Hermes checkout is changed only when its marker's `parentRouteId` and `routeId` are the recorded ones
  and the core receipt names no other route. The marker's keys stay as the adapter reads them.
- The adapter's own state in the profile (`aira-agents-chats.json`, `aira-agents-attempts.json`, `aira-agents-tmp`)
  must not exist before setup, which refuses with `agents_path_conflict`. It is deleted only when the record says that
  this home began the attach.
- When the marker is lost and the record names an attach, `remove` rebuilds it from the record and runs the normal
  removal. Helper files are ours when their bytes are the release's or match the recorded digest. Unfamiliar bytes
  refuse, and the record stays. `setup` refuses with `agents_attached` while the record names an attach.
- Without a record, `remove` changes nothing. It refuses when a project runs from this home or an adapter is installed.
- A Compose project of the same name that runs from another directory is never touched. When the journal says that this
  install created one, `remove` and undo report that the address may still be open, and exit 5.
- Before a token goes to a local port, or the core is restarted, Docker must show that the core project runs from this
  home's Compose file, and for a token that its running container publishes that port.

`status` and every message say only what was observed. A failed listing, health read or provider answer is `unknown`,
never `down`, `absent` or `closed`. A provider answer without a text `BackendState` is no answer. Only `NeedsLogin`,
`NeedsMachineAuth`, `Stopped` and `NoState` mean signed out. With a lost journal, `status` still looks for the project
and the adapter.

### Worker Acceptance Test

`bun run test:agents-setup` runs the whole path unattended on a disposable install, with a fake provider on local TLS,
a synthetic WhatsApp transport and a real MCP client. It uses no account, tunnel, phone or model. It reports each case
with the revision, expected and actual result, and a skipped case is not a pass. It then scans output, logs and
artifacts for the synthetic credentials.

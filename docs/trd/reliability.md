# Reliability

Who gets a turn, what stops one, how failures are contained, and how mute and quiet rules reach every delivery path.

[Agent delivery](agents.md#delivery) adds `agent_reply` and `agent_update` to the shared mute and quiet gate.

## Turn Admission

![Turn admission: arrival, replay, batching, queueing, claim, newest-only reply](../diagrams/turn-admission.svg)

Admission runs in two places. The per-chat queue serialises turns before a turn opens. Resolve and the checks
below run inside the turn, in this order. The first failing check ends the turn with the stated outcome.

| #   | Check                                                              | Outcome When It Fails                              |
| --- | ------------------------------------------------------------------ | -------------------------------------------------- |
| 1   | One turn per chat. The queue holds this rule before any turn opens | The message joins the pending batch for that chat. |
| 2   | Chat is known, active, and bound to a valid character              | No reply. Failure record and operator alert.       |
| 3   | Sender is allowed in this chat. Scheduled turns skip this check    | No reply. Record only.                             |
| 4   | Delivery allowed for its kind; replies and research always pass    | No send. Record with reason `muted` or `quiet`.    |
| 5   | Spend cap. Research delivery skips it                              | The pack's limit line. A media notice is dropped.  |

- **Group addressing is the gateway's.** The core runs no mention, reply, or free-response check. The gateway
  forwards only addressed group messages, and the core answers every group message it receives. See
  [System](system.md#gateway-contract).

In standalone mode, service initialization and chatbot readiness are independent. Admission refuses gateway work
before parsing while the chatbot lacks an applied model. This is an expected setup state, not a turn failure or a
storage error. Legacy admission and shutdown retain their existing semantics. See
[standalone service readiness](system.md#standalone-service-readiness).

## Mute And Quiet

- Mute and quiet hours are settings. See [Data](data.md).
- **One function decides.** `mayDeliver(chat, kind, now)` is the only code that answers whether a message may be
  sent. Replies to a user message are always allowed. Proactive messages, reminders set by others, scheduled
  routines and media failure notices ([Media Pipelines](media-pipelines.md#failure-notice)) are blocked while muted
  or quiet.
- **It runs twice for scheduled turns:** at admission, and again immediately before the reply is returned, because a
  mute can arrive while the turn runs.
- A reminder a member set for themselves fires during quiet hours but not during a mute they set.
- Research deliveries always pass this check, like replies.

## Batching

One turn runs per chat. Messages that arrive while a turn runs wait in that chat's pending batch. The next turn
starts at once when the running turn ends: its messages have waited already.

- Before a turn starts, each new message restarts the batch timer. The wait ends `turn.batchMs` after the latest
  message, and at most three times `turn.batchMs` after the first pending message, however many keep arriving.
- One merged turn answers only its newest message. The reply goes to the newest request. The other merged requests
  get an empty reply, which the gateway seam sends as `NO_REPLY`. A repeat of one of them gets the same.
- A message that holds command-shaped text (`/name` at the start or after whitespace) is never merged. It runs as
  its own turn: the queue splits the pending batch before and after each command, and a turn claims only the
  messages up to its newest one.
- Attachments stay on their waiter in memory and are read after the batch starts. A restart answers from the stored
  text but loses the attachment reference. There is no photo-specific wait: a caption sent after a bare photo merges
  through the batching window above.

### Repeat Requests

A repeated message id runs no second turn. The inbound row is keyed by chat and message id, so the same id is
inserted once. A repeat resolves like this:

| Repeat State | Outcome                                                                |
| ------------ | ---------------------------------------------------------------------- |
| Answered     | The stored reply, replayed.                                            |
| Dropped      | Empty, replayed.                                                       |
| Running      | Waits for that turn, then reads what it stored. Retried up to 3 times. |
| Otherwise    | Runs again as a retry.                                                 |

A turn can also claim an earlier stored message that no turn answered, for example one left by a crash. It never
claims or reads a member's command-shaped message for ten minutes from its arrival: until then that message runs only
as its own turn, when it is repeated. After that it is an ordinary stored message, claimed and seen like any other. The
rule reads any `/name` token, also inside plain text. A turn's window holds its own messages, newest first, up to the
larger of `context.maxMessages` and the number of messages it answers. With context off or `context.maxMessages` 0, it
holds up to 100, or every message it answers, so that the unanswered ones it claims and the earlier text from the
gateway are read. A member's message claimed this way follows the claiming turn. A row that code stored (a reminder,
research findings, a job or a notice) does not: its own request runs or replays by the table, whatever the claiming
turn did.

- While that turn runs, a repeat of the message waits for it.
- A member's turn that delivers a reply after a successful last model call answers the message. The turn's close
  marks it dropped in the same transaction, so a repeat gets the empty reply.
- A turn that ends any other way releases the claim, so a repeat runs: a failed, declined, cancelled or interrupted
  turn, a scheduled turn, or a reply written by code alone or after a failed model call. The identity line that code
  writes after two flagged replies is such a reply.
- A turn that handed a confirmation to [Agents](agents.md#delivery) has answered it and its own messages, however it
  closes.
- A turn that fails with no reply and rejects its request releases its own messages too.
- A repeat that joins a newer waiting message in one batch claims up to the latest of them.
- A [managed chat](access-requests.md#turns-and-delivery) also marks each message id at admission. A repeat passes
  that mark only while the message is unsettled: it has no inbound row yet, or its row is open with no turn running
  or waiting for it. Every other repeat stays refused.

#### Work a Lost Turn Committed

A repeat can reopen a message whose turn was interrupted, or failed with no reply, after a tool had committed a change.
A committed command is not run again. For plain text, the model is told what was done. Everything else runs.

- The lost turn is the message's own turn, and only when it acted as the repeated message's sender. Another member's
  repeat is told nothing of it. In a merged batch the turn acted as its newest sender, so the change it names can be
  one that another member of the chat asked for. Scheduled turns and owned photo turns are not counted.
- A receipt for a call that changed nothing, such as a busy research request or a forget search, does not count.
- A command of the repeated message, direct or skill-style, whose own tool committed is answered by code from its
  receipts, with no model call for it. Each change is one line. The message's other commands run. A direct command is
  matched to the receipt of its own place in the message, so an equal command beside it can still run.
  A receipt whose place no longer fits, because a command was switched off since, counts for one of the same tool.
- A model that runs after a lost turn, for plain text or another command, gets the committed changes in an
  `already_done` block. Its tools are offered as usual: only the block says what not to do again.
- A file that a receipt names and storage still holds is attached. One that is gone is said to be gone.
- The repeat's turn takes over the receipts, so a second loss finds them. They stay while a newer message of the same
  sender from that turn still waits for its repeat. The repeat runs alone, never merged with a newer message.
- A repeat settles its own message, and what its reply answers under the rules above. A reply that holds code's words
  about a lost turn answers no other stored message.
- A message that a newer turn answered while its repeat waited gets the empty reply.

### Owned photo turns

An owned photo MID is isolated before batching, persists its isolation with receipt, and cannot be
claimed by an ordinary pending turn, including after restart. Only the same chat, sender, event
and eligible attempt can retry. A newer same-member cancellation may retire an unclaimed request;
it cannot recall a claim. Other waiters are context only, not members of the photo turn.

A prepared checkpoint is returned before turn close so the adapter can claim and acknowledge.
The dispatch interval is bounded by the remaining turn deadline with time reserved for final
close and text; 12 seconds is the initial hypothesis, to be measured with synthetic upload delays
before choosing the default. At expiry, an unclaimed item is retired and a claimed item without
evidence is uncertain. Finish even when the adapter never resumes, and recover sealed checkpoints
before general interruption. Uncertain attempts are not sent again. Stop new grants, settle or
retire pending checkpoints, retain consumed tombstones and revoke the route before rollback.
Keep ingress suppression through the replay horizon.

## Deadlines

| Limit                    | Default                                           | Applies To                                                               |
| ------------------------ | ------------------------------------------------- | ------------------------------------------------------------------------ |
| `llm.turnDeadlineMs`     | 45000                                             | All model work in one turn                                               |
| `tools.defaultTimeoutMs` | 15000                                             | One tool call                                                            |
| `judge.timeoutMs`        | 1500                                              | One judge call on the reply path                                         |
| `media.timeoutMs`        | 30000                                             | One media read, at most two thirds of the time left in the turn deadline |
| `media.linkWatchMs`      | [Watch default](media-pipelines.md#configuration) | All segment watches of one YouTube link, within the media timeout        |

When the turn deadline passes, the runner is cancelled and the turn ends with the pack's slow line. The runner has
its own per-turn deadline timer: it fires at the deadline, the run aborts with a transient failure, and the timer
is cleared in `finally`. Nothing waits without a limit.

## Containment

- A handler, a judge call, a media read or a memory job that fails is recorded and contained. It never ends the
  process.
- The core answers the gateway with a deliverable reply in every case. See [System](system.md#gateway-contract).
- Background work runs outside the reply path and cannot delay a reply.
- An uncaught exception is logged with the turn id, the turn ends with the pack's error line, and the process stays
  up.
- Storage that fails around a turn resolves an empty reply and sends nothing. Nothing was acknowledged, so no pack
  line is sent.

## Feedback Sync

The `feedback_sync` background job runs every `feedback.pollMinutes` only while at least one report is `open`. Runs do
not overlap. It POSTs to the Apps Script endpoint with a 10-second timeout, and all network I/O and batch validation
happen outside a database transaction. With no open report, no outbound call happens.

The response cap fits a full 100-row batch at the field limits, including JSON escapes. A redirect can forward the
shared-secret POST only within the configured origin. Apps Script can redirect to a different HTTPS origin for a GET
without the secret body.

A wrong secret, timeout, network failure or malformed response writes `feedback_sync_failed`, keeps the cursor and
waits for the next interval. The poller also contains local storage failures and records them when storage is writable.
A rejected submission advances its sequence with a `feedback_rejected` row. Neither failure reaches a chat or delays
a reply.

## Start-Up And Shutdown

- Start-up validates `config.yml`, every character pack, the database schema and every chat's binding. A deployment
  fault stops start-up with one clear message. A fault in one pack or one chat disables that pack or chat only, and
  alerts the operator.
- The full start-up order, with the storage checks and the recovery pass, is in
  [Persistence](storage.md#start-up-sequence). A health endpoint reports ready only after all of it passes.
- On SIGTERM the core stops admitting turns, lets running turns finish up to `shutdown.graceMs` and closes the
  database. Drain starts each queued batch at once, then waits for the running turns or the grace timeout.
  [Persistence](storage.md#shutdown) owns what happens to jobs, and where shutdown falls short.

## Social Link Check

With `social.check.enabled` true, the core runs the [live cases](harness.md#social-link-check) once a week, as a
`job_run` of kind `social_check`. It is off by default, so an installation sends no such request unasked. A standby
core does not run it. It starts after the service is ready and never delays a reply or shutdown.

- It skips paid cases. It reads a missed case once more after 10 minutes.
- A type is a platform and a case `type`. It fails when one of its cases ends `fail` twice.
- It raises one `social_check` alert when a type that passed in the last finished run now fails. The alert's log line
  and its `alerts.jsonl` line name each platform and type, from the
  [fixed word lists](harness.md#social-link-check) only.
- An `inconclusive` case raises no alert. It logs `social.check_inconclusive`, and the type keeps its last result.
- A `gone` case raises no alert. It logs `social.check_needs_link`, and the type keeps its last result.
  When every real post of a platform with two or more is `gone`, the reader is the likely cause, so each type fails.
- The next run starts 7 days after the last one that ended `ok` or `failed`, or at once when that run is dated in the
  future. A stop ends a run as `interrupted`, and
  the next start runs it again.
- A run that never ended, as after a crash, counts as started. The next run starts at least 1 day after it.
- A missing or invalid case list ends a run as `no_cases`, which does not count. The core tries again at the next
  start, or 1 day later while it keeps running.

## Operator Alerts

An alert is a durable JSON line appended to `alerts.jsonl` on the data volume, plus a failure record.
The operator reads this file; direct delivery to the owner's chat is not configured. Each line contains the alert
kind and timestamp, never message text or identity. A `social_check` line also names its `types`, each a platform and
a case type. Alerts are rate limited per kind. `social_layout` differs in both, as below.
A reply-loop call that crosses 80% or 100% of the monthly budget raises a spend alert. **Gap ([#765][gap-765]):** memory, research and
Agents spend can cross either mark with no alert. An unmarked gateway request gets no reply and a failure record, with
no alert. Start-up faults raise a deploy health alert when storage is available.

Kinds:

- invalid pack or binding, and migration or deploy health failure
- auth failure on a model role, breaker open, and spend at 80% and 100%
- memory job failed after its last retry, feedback sync failure, and a social link type that stopped working
- storage (low space, a write error or a failed snapshot), `backup_stale` and `turn_interrupted`
- the `agents_*` kinds of [Agents MCP](agents.md)

`social_layout` reports a post page that holds the post and that AIRA could not read. It is raised from the first case,
with the failure kind `media_unreadable`. A later reader that fills the whole post stops the alert, because the member
lost nothing. A post that stays partly filled or unread raises it
([ADR-0297](../decisions/0297-alert-only-when-an-unreadable-page-costs-the-member.md)). Its line also names the
`platform`, `linkType` and `reader`, and never a URL, post ID, chat ID or text. Its rate limit is per platform and link
type.

## Configuration

| Key                    | Default             | Effect                                                     |
| ---------------------- | ------------------- | ---------------------------------------------------------- |
| `turn.batchMs`         | 1500                | Window that merges quick messages                          |
| `shutdown.graceMs`     | 20000               | Time for running turns at shutdown                         |
| `alerts.minGapMs`      | 900000              | Minimum gap between alerts of one kind                     |
| `social.check.enabled` | false               | The weekly [social link check](#social-link-check)         |
| `records.windowDays`   | Set in `config.yml` | Window rows older than this are not read                   |
| `context.maxMessages`  | 40                  | Chat setting: [window rows per turn](data.md#setting-keys) |

Code lives in `src/turn/pipeline.ts` (queueing, admission, batching, deadlines), `src/turn/deliver.ts` (the
delivery rule), `src/turn/window.ts` (claims and reads), and `src/storage/turns.ts` (inbound rows, open and close).
Window mechanics (claims, ordering, replay of merged messages) are owned by
[System](system.md#gateway-contract).

[gap-765]: https://github.com/TolongLabs/AIRA/issues/765

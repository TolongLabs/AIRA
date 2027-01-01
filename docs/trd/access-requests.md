# Access Requests

How a chat on the [managed WhatsApp runtime](whatsapp-runtime.md) gets permission to talk to AIRA. An unknown chat
stays silent and becomes one private request. Only the owner's explicit decision opens it.

This module applies to the managed runtime only. Host-managed installations and
[attached Hermes profiles](deployment.md#hermes-attachment-transaction) keep their own admission rules.

Status: candidate. All evidence is synthetic.

Contents:

1. [Access Rules](#access-rules)
2. [Bridge Gate](#bridge-gate)
3. [Runtime Connection](#runtime-connection)
4. [Request Record](#request-record)
5. [Owner Decisions](#owner-decisions)
6. [Requests Page](#requests-page)
7. [Activation](#activation)
8. [Turns and Delivery](#turns-and-delivery)
9. [Closures](#closures)
10. [Revocation](#revocation)
11. [Group Requests](#group-requests)
12. [Limits](#limits)

## Access Rules

- The core is the authority. The bridge gate enforces the same decision earlier, before any content is read.
- Before activation, only a request record and replay marks exist. There is no chat row, identity row, message, file,
  receipt, typing sign, model call, tool call or reply. A sender never receives a code or a refusal.
- Approval sends nothing and replays nothing. Only a message that WhatsApp accepted after the activation cutoff can
  reach a turn.
- A direct-message grant covers one conversation. A group grant covers mentions in one group. Neither implies the
  other, and neither gives owner, administration or coding-agent rights.
- The managed scope requires link protocol 3 with the capability `admission`. A protocol 1 or 2 turn for a managed chat,
  an unknown capability or a partial binding is refused.

## Bridge Gate

The runtime loads one AIRA module, `aira-gate.mjs`, into the bridge's process before `bridge.js` starts. One reviewed
line in the inbound loop of `bridge.js` calls it as an observer. The files on the host stay the original ones. The
module is part of the image. While Node loads `bridge.js`, the module checks the SHA-256 of the original source, inserts
the line at its one place in memory and checks the SHA-256 of the result. A small registry beside the module,
`gate/registry.json`, holds both, and the SHA-256 of the module itself; the bundle registry stays as it is, because its
bytes are the bundle id. Any other bytes, no place or more than one, or a missing module or registry end the process
before the bridge runs. The runtime starts no `run` bridge unless the gate registry names the bridge of the bundle and
the module file has the registered hash, which the runtime checks itself, outside the module. A pairing bridge loads no
gate.

The pinned bridge itself stays [closed](whatsapp-runtime.md#closed-by-default), also for an approved chat: its own code
drops every inbound message. The gate alone hands an approved message to the runtime, over a private process channel. So
a fault, an exception or a missing gate can lose a message but can never open the bridge, download a file or reach a
Hermes command. The gate never throws into the bridge.

For each inbound event, the gate reads the message key, the server timestamp, the event type, the message kind and the
push name. It checks in this order:

1. Drop an event that is not `notify`. History sync, offline backlog and retries arrive as another type.
2. Drop an event from the account itself, and any status, broadcast, channel or unknown address kind. The account is
   read with the identity grammar of the [link protocol](whatsapp-runtime.md#link-protocol),
   `<number>[_agent][:device]@<server>`.
3. Drop an event with no message id, or with a server timestamp that is missing or not a whole second.
4. **Evidence about a grant:** an event that names a form of an open or loaded grant, and whose forms that grant does
   not all hold, or that names two grants, hands over no text. The gate suspends every grant that the event names,
   before anything else, and reports the metadata with `closes`, their addresses and epochs. The ten second limit does
   not apply. A suspended epoch hands over nothing for the life of the process. See [Closures](#closures).
5. If the scope has an open grant for the current epoch and the timestamp is later than its cutoff, hand over the chat,
   the sender, the message id, the timestamp and the plain text. Any other message kind is dropped. A quoted message, a
   link preview and every other field stay behind.
6. Otherwise, if the scope has no open grant, report the metadata to the runtime for the core.

**The Other Form:** WhatsApp often names a person by one form only. Before steps 4 to 6 the gate therefore reads the
session's own number records, which the pinned library keeps from what WhatsApp told it: one from the phone to the LID
and one from the LID to the phone. The inserted line hands the gate the library's key store for this. The gate reads
both records from the store itself, never through the library's lookup functions: those fill one direction from the
other, and one of them asks WhatsApp's servers. No contact can write a record: the library takes such pairs only from
WhatsApp's server and the account's own devices.

- **One form in the event:** the other form counts only when both records exist and name each other. Then the event is
  judged and reported as if it had named both. With one record, none, or two that disagree, the event keeps its one
  form, and it makes no request approvable.
- **An overtaken grant:** when the event names one form of a grant that holds both, the gate reads the two records of
  the grant's own pair instead. The grant ends when either record names somebody else, also when the other one is
  missing: the number or the LID may have moved to another person, and the reply would go to them. The report then holds
  the pair of the grant with `conflict`. A missing record ends nothing. When the grant's pair changes during the lookup,
  the gate looks again, before it judges any later event. When both records still name the pair, the event is judged and
  reported with both forms, also for the pair of an activation that failed.
- **Both forms in the event:** the event is WhatsApp's own statement and needs no record. A record that names another
  number or LID for either form is a **conflict**: the report says so with `conflict`, the core treats it as a
  contradiction, and it is evidence against every grant that the event names.
- **No answer:** a record whose read fails, or has no answer within one second, counts as missing. That opens nothing,
  and takes nothing from what the other record says. A record that proves a conflict does not wait for the other one.
- **Order:** events are judged in the order they arrived, each after its own lookup, against the grants at that moment.
  A notice of a group is never delayed, and a mention of that group that still waits for its lookup is dropped.

For a mention in a group the same lookup finds the other form of the sender. There a conflict leaves the sender with
the one form that the message came by.

The report of a direct chat holds the address kind, the conversation address, its phone or LID twin when the event or
the session's records supplied one, the message id, the server timestamp, and a push name cut to 80 characters. It holds
no text, caption, media, quote or mention. Group traffic follows [Group Requests](#group-requests) instead of these
steps. A gate without a current grant list, or with one older than ten seconds, drops everything and reports nothing.

The runtime and the gate talk over Node's process channel. Each message has exactly these fields. The runtime sends
the full list every second. `address` in a grant or a load is the phone address of a person or the group address, `lid`
is the person's LID or null, and `kind` is `dm` or `group`. For a group, `lid` is null. `sentAt`, `cutoff` and
`serverTime` are whole seconds; `clock` and `localAt` are milliseconds of the runtime's clock. `text` is at most
32 768 characters, the gateway's limit for one turn.

| Direction | `type`    | Fields                                                                                 |
| --------- | --------- | -------------------------------------------------------------------------------------- |
| To gate   | `grants`  | `seq`, `grants` of `kind`, `address`, `lid`, `epoch`, `cutoff`                         |
| To gate   | `load`    | `requestId`, `epoch`, `kind`, `address`, `lid`                                         |
| To gate   | `open`    | `requestId`, `epoch`, `cutoff`                                                         |
| From gate | `report`  | `kind` `dm`, `address`, `mid`, `sentAt`, optional `twin`, `conflict`, `name`, `closes` |
| From gate | `report`  | `kind` `group`, `address`, `event` (`join`, `mention` or `removed`), `mid`, `sentAt`   |
| From gate | `message` | `kind`, `chat`, `sender`, optional `twin`, `mid`, `sentAt`, `epoch`, `text`            |
| From gate | `seen`    | `serverTime`, `localAt`, at most one a second                                          |
| From gate | `loaded`  | `requestId`, `epoch`, `clock`, `seen` (`serverTime`, `localAt`) or null                |
| From gate | `opened`  | `requestId`, `epoch`                                                                   |

`twin` of a message exists only for a group and holds the sender's other form. A list with a `seq` that is not higher
than the last one changes nothing. A message of any other shape closes the gate until the next valid list. A closed
channel closes it for the life of the process. The gate reports a direct chat, and the mentions of one group, at most
once every ten seconds, evidence about a grant apart. An event that names both forms counts apart from one that names a
single form, because it can be the only one that shows both. A report with `conflict` counts apart as well, so the limit
drops no first contradiction about a waiting request. The gate remembers at most 1 000 of these. It loads only
with `bridge.js` as the process's entry.

The account's own identities, and every participant and sender, are read without their agent and device parts, as the
link reads an account: `<number>[_agent][:device]@<server>`.

## Runtime Connection

The runtime and the core exchange access data over the [link protocol](whatsapp-runtime.md#link-protocol), with the
link credential. The link stays the only authority: nothing here is exchanged unless the core answers `run`, and every
route below needs the current runtime id and a synchronization that is less than ten seconds old and was judged whole.
The same synchronization must also show a [confirmed bridge](whatsapp-runtime.md#link-protocol): one that runs now, is
connected and has shown the bound account, with the current attempt and generation. Without it the `run` answer holds no
`access`, and every route below answers 409 `stale_binding`. So a bridge that has just started gets no grant before the
core knows its account.

A synchronization names `capabilities`: exactly `["admission","groups"]` for a runtime that supports groups, or
exactly `["admission"]`, which serves direct chats only. The core answers `run` to no other list. With `run`, and only
then, its answer holds `access`:

| Field        | Holds                                                                                      |
| ------------ | ------------------------------------------------------------------------------------------ |
| `generation` | The generation of the binding, which later pairing attempts do not change                  |
| `grants`     | Every open grant as the gate needs it: `kind`, `address`, `lid`, `epoch`, `cutoff`         |
| `commands`   | The `load` and `open` steps that wait for an answer, each with its `requestId` and `epoch` |

A grant is in `grants` only while its scope is `active`, its chat holds a valid history floor, and the stored phone
address and LID are the ones that the scope's keyed hashes were made from. An inconsistent record is never published,
admitted or claimed. The runtime passes the list to the gate after each answer; an answer without `access` passes an
empty one. The core repeats a command until it is answered or its activation ends, and the runtime carries out each
command once. When the gate acknowledges `open`, the runtime takes that prepared grant over at once, with its epoch and
cutoff, so the first message does not wait for the next synchronization. The next list of the core replaces it, unless
that list still repeats exactly this `open`: the core has not had the answer, so the grant stays, unless it is closed.

The runtime gives the `access` of an answer only to the bridge that was running and connected when that synchronization
was sent, while it still is. A bridge that replaced it gets an empty list until its own confirmed synchronization.

A runtime verifies a group with the bridge's own `GET /chat/<group address>` on loopback, with that bridge's token.
The linked account's phone or LID, as the session's credentials name them, must be among the participants. An empty
list or a failed request verifies nothing. It verifies the account before it reports a `join` or a `mention` and before
it passes a `load` to the gate, and the account and the sender before it sends a turn to the core. It reuses one answer
of a group for at most five seconds, never for a `join` or a `load`, and holds at most 1 000 answers. A failed check
drops the mention or the message, and passes a `join` on as `removed`, because the gate has closed on it. For a `load`
the runtime answers `unverified` with `requestId` and `epoch`, and the activation fails with `membership_unverified`.
The group's name from that answer is added to the report, cut to 80 characters. A `removed` event is passed on without
a check.

One lookup gives one verdict, and no second lookup is made to read it: **present**, **account out** or **unknown**.
A participant list that names others but not the linked account, while the account's own addresses can be read, means
that the account is out. For a message or a mention, also a mention for which the gate holds no grant, the runtime then
closes the group at once and reports `unverified`, however long the lookup took. A `join` in that state is passed on as
`removed` and a `load` is answered `unverified`, as above. A sender who is not listed loses that one message. An empty
list, a failed request or unreadable own addresses are unknown: they prove nothing, so they close nothing, because the
pinned bridge answers with an empty list while it reconnects.

| Route                    | Body after `schemaVersion`, `runtimeId` and `generation`                       |
| ------------------------ | ------------------------------------------------------------------------------ |
| `/v3/aira/access/report` | `reports`: 1 to 50 reports without their `type`; a group's may hold `name`     |
| `/v3/aira/access/answer` | `answer`: one `loaded` or `opened` message of the gate, or `unverified`        |
| `/v3/aira/access/turn`   | One message of the gate; see [Turns and Delivery](#turns-and-delivery)         |
| `/v3/aira/access/claim`  | `epoch`, `mid` and `deliveryId`                                                |
| `/v3/aira/access/ack`    | `epoch`, `mid`, `deliveryId` and `outcome`: `confirmed`, `failed` or `unknown` |

A group's report may also be `unverified`. The core answers a report with 200 only when it has applied each `join`,
`removed` and `unverified` in it, or knows it as already applied. When it cannot, for example while the private key
cannot be read, it answers 503 `access_unavailable` and the runtime keeps them.

All are `POST` with a strict body and `schemaVersion: 3` in the answer. A turn that admission refuses, also a repeat,
gets 200 with `no_reply`; without an applied model it gets 503 `model_setup_required` before admission. `claim` returns
the grant's address as `chat`, a person's phone address or a group address. A claim or ack without an open grant for
that epoch gets 409 `delivery_unavailable`. So does a claim that names another epoch than the one under which the
delivery was made. The core keeps that epoch in memory, so after a restart of the core no earlier delivery is claimed.
The core hands the runtime one activation at a time, from `load` to `open`.

A body that breaks its shape gets 400 `invalid_body`. A runtime that is not the current one gets 409 `runtime_conflict`,
and a closed link or another generation gets 409 `stale_binding`. No refusal says whether a chat is known. A report that
the core cannot judge because its access key cannot be read gets 503 `access_unavailable`; a report that a limit or a
policy drops is accepted. The runtime keeps at most 50 ordinary reports and drops the oldest. They go with a
synchronization only. It sends a private report that the core did not take again with the next synchronization, at most
ten times in all. It drops a private report once a listed grant holds every address form of it, also while its request
is under way. A report with `conflict` is never dropped for that, and the limit of 50 drops other reports before it. A
mention is sent once, because its group may have closed since. A lost report returns with the sender's next message. A
report with `closes` is not one of them: see [Closures](#closures). The runtime writes no address, name, message id or
text to its log or to a file.

## Request Record

These tables hold this state. Their columns are defined in the migration, and none has room for message text.

| Table           | Holds                                                                                                 |
| --------------- | ----------------------------------------------------------------------------------------------------- |
| `access_scope`  | One row per binding key: state, epoch, policy revision, first and last seen, character, cutoff, nonce |
| `access_seen`   | A keyed hash of each message id seen for a scope, with its server time                                |
| `access_change` | The decision history: scope, action, actor, epoch and time. No address or name                        |
| `access_block`  | A blocked person or group: the block key and the time                                                 |
| `access_chat`   | Marks a chat as managed; holds its `history_floor` and every address form that was approved for it    |
| `access_meta`   | A check value that detects a replaced key                                                             |

The binding key is a keyed hash of the installation id, the linked account, the generation of the binding, the kind
(`dm` or `group`) and the canonical address. The canonical address of a group is its group address. A group has one
scope for each binding, which counts its [membership generations](#group-requests). The canonical address of a person
is the phone address. A LID joins it only when WhatsApp supplied both forms: in one event, or in two records of the
session that name each other, as [Bridge Gate](#bridge-gate) defines. A LID without a phone, a pair that contradicts an
earlier pair, or a pair reported with `conflict` marks the scope `ambiguous`. A request that knows only the LID becomes
one for the phone with the person's next message that supplies both. An ambiguous scope can be declined or blocked,
never approved. Contradicting evidence on an open grant revokes it.

A scope is **intact** while its stored phone address and LID are the ones that its keyed hashes were made from, and,
once it has a chat, that chat is of the scope's kind, has one of those addresses and has a valid history floor. One
check decides this for publication, admission, claim, approval and every step of an activation. A grant also needs an
active chat.

When a LID had a scope of its own, the two become the scope of the phone, with the marks and the history of both. A
block, a grant and an activation of the phone stand. Otherwise a decline of either one keeps running until its later
end, and without one a request that waits keeps waiting. Two that wait become one, from the earlier first message to the
later expiry. Joining makes no new request, so neither a limit nor the ten second rule drops it. The ten second rule
also drops no report that shows a request a form it does not hold, such as one that an expiry deleted, and not the first
one that contradicts it. The report that
joined them leaves a mark of its own, which says nothing about its message: a repeat of the report reopens and counts
nothing for fourteen days, also when the scope has no room for other marks.

A new form for an open grant is judged before the grant is used again. A block on either form revokes it. Otherwise the
core joins the form, raises the epoch of an active grant, which the next list holds, and cancels its running turn. The
ten second limit does not apply to this report. A running turn of the earlier epoch ends without a reply. An
`activating` scope returns to `requested`, and the owner approves again. The message that taught the pair is not
answered, and neither is another one that arrives before the runtime holds the new epoch, normally within two seconds.
Such a report about an active grant writes no replay mark.

The core ends what a report must end first. Only then does it check the limits and the room for a replay mark, and only
with both does it create or reopen a request. A report that ends a grant marks its message id.

The runtime may send a private report again whose answer was lost. The core knows a repeat by the mark of its message,
and by a keyed hash of the message id and every address form, which it keeps in memory for the last 5 000 private
reports. A repeat still ends a grant, teaches an open grant a new form and blocks a new form of a blocked person.
Otherwise it changes nothing, whatever the owner has decided in between: it opens no scope, restores or replaces no
address and does not count for the ten second limit. It marks no request as contradicting; contradicting evidence still
ends an open grant. It joins no two records when a block is on either side or nothing new is learned, so an id that the
owner's page holds stays. A mark alone does not stop a first join, the first report that shows a record a form it does
not hold, or the first contradiction of a request known by its LID alone, when no block is on either side. Such a report
still reopens no closed scope. After a restart of the core only the marks are left, so a repeat of a message that was
ignored or dropped before can then count as a new one. One report that fails stops no other one in its request; the core
then answers 500 or 503 for all, and the repeats change nothing.

A block outlives the link: its key is a keyed hash of the installation id, the kind and the canonical address alone. A
new link, a new account or a new generation does not lift it. Every known form of the address is blocked together. An
expired request has lost its address, so the block then takes in a missing form when the same scope reports it. A
request can still wait beside the block of one of its forms. Its approval is refused with 409 `stale_decision`.

The key of these hashes is 32 random bytes in the private file `<data>/standalone/access.key`. The core creates it only
while the access tables are empty. A missing, damaged or different key closes every managed scope and gives 503
`access_unavailable`, whatever status its chat shows; the core still starts and replaces nothing. The same holds when
any column of these tables that the core reads is missing. When the request records themselves cannot be read, a chat
that was approved before stays closed to every other route under each of its approved forms, which `access_chat` keeps
on its own, and other chats work. An unlink then cannot end the grants, so it stays open with 503 and the link stays
closed until the store is repaired. `aira whatsapp remove` on the host still deletes the session. The table
`access_chat` is the exception: it alone says which chats have a history floor, so without it no chat window can be
read, also of other chats.

States:

```text
requested -> activating -> active -> revoked
    |             |
    |             +-> requested   (a failed activation)
    +-> declined -> requested     (a new message after the cooldown)
    +-> blocked  -> unblocked
    +-> expired
```

- A second message from the same scope updates `last_seen` and nothing else. It never extends the expiry.
- `requested` expires after seven days. `declined` ignores the scope for 24 hours. `blocked` stays until the owner
  unblocks it. `unblocked`, `expired` and `revoked` hold no permission; a new message makes a new request.
- The address, the push name and a group's name are stored for the owner's screen only. They are deleted when a scope
  expires, and the keyed hash remains for a block. The forms that were approved for a managed chat stay with that chat.

## Owner Decisions

All routes follow the rules of [Owner Routes](whatsapp-runtime.md#owner-routes). They name a scope by an opaque
`requestId`. No answer, URL, log or error holds an address, except the `identity` field of the list.

| Route                                     | Body                                                        |
| ----------------------------------------- | ----------------------------------------------------------- |
| `GET /owner-api/core/access`              |                                                             |
| `POST /owner-api/core/access/:id/approve` | `nonce`, `policyRevision`, `character`, `characterRevision` |
| `POST /owner-api/core/access/:id/decline` | `nonce`, `policyRevision`                                   |
| `POST /owner-api/core/access/:id/block`   | `nonce`, `policyRevision`                                   |
| `POST /owner-api/core/access/:id/unblock` | `nonce`, `policyRevision`                                   |
| `POST /owner-api/core/access/:id/revoke`  | `nonce`, `policyRevision`                                   |

The list returns, for each scope, `requestId`, `kind`, `identity` (`name`, `address`, `verified`), `firstSeen`,
`lastSeen`, `expiresAt`, `state`, `nonce`, `chatId` when active, `reason` `membership_unverified` for an approval that
a failed membership check ended, with one shared `policyRevision`: a hash of the
limits, the kinds that can be approved and the current binding. Each nonce works once and lives for ten minutes. A used,
expired or foreign nonce gives 409 `stale_decision`. While the runtime does not report `groups`, the list marks each
group with `unavailable` and an approval of one gives 409 `group_unavailable`. Decline, block, unblock and revoke never
wait for the runtime. A changed policy gives 409
`stale_policy`. A missing or changed character gives the refusals of
[Activation With a Character](site.md#activation-with-a-character).

A name is untrusted text. The page shows it as plain text next to the verified number, never alone.

Every other write that could open a managed chat follows this module. `PUT /api/chats/:id/status`, the Replies switch,
bulk Activate and imports refuse `active` for a managed scope without an open grant, with 409 `approval_required`.
Setting a managed chat to `pending` revokes its grant.

## Requests Page

`/chats/requests` belongs to the Chats destination. It exists only in a standalone installation with the managed
runtime. Elsewhere the direct URL shows the capability notice of [Site](site.md), no link leads to it and it sends no
request.

- **Entry:** the Chat Directory shows a **Requests** link with the number of `requested` scopes, as text up to `99+`.
  The page reads the list on opening, on window focus and every 30 seconds while it is visible.
- **Sections:** **Waiting for Your Decision**, **Approved Chats** and **Declined and Blocked**. `expired` scopes are
  not listed, and `revoked` ones only with the reason `membership_unverified`, under **Approved Chats**. An empty
  section says so in one line, and a failed read is never shown as empty.
- **Times:** each time is shown relative to now, as "3 minutes ago", and in full with its time zone. An expiry is
  rounded down and kept current while the page is open.
- **Row:** the verified number first, then the name in quotation marks with the words "Name on WhatsApp", the first and
  last message time, the expiry and the state. A chat without a verified or stored number also shows a reference, the
  last six characters of its random request id, so that two such chats differ. When two listed rows would show the same
  reference or shortened group id, each shows more characters, until they differ. The page never shows message content,
  because none exists. It keeps numbers and names out of the URL, the document title, storage, notifications and
  errors.
- **Approve DM** opens the decision dialog as a review and writes nothing. The review names the number, offers the
  characters of [Starter Selection](site.md#starter-selection) with a preview, and says: "Only this private chat is
  approved. Nothing is sent, and earlier messages stay unanswered." Its **Approve DM** button sends the one decision.
- **After approval** the row says **Active** only when the core reports `active`, and asks the owner to have the contact
  send a new message. While the core reports `activating`, the row says so and offers nothing.
- **Before the Next Read:** once the core has confirmed a decision, the row shows its result as the state and says so
  in words, also when the following read fails. It offers nothing until a read succeeds.
- **Group Row:** **Group** with the shortened group id (its last six digits) as the heading, the group's name in
  quotation marks with the words "Name on WhatsApp", the first and last time, the expiry and the state.
  While groups are unsupported the state reads **Unavailable**. The row then offers no approval, and an approval review
  that was open for it closes. Decline, Block, Unblock and Revoke stay, so that the owner can always end access. A group
  whose approval a membership check ended says that AIRA could not confirm that it is still there, and that a new
  mention makes a new request.
- **Approve Mentions** opens the same review for the group and writes nothing. It offers the characters in the same
  way and says: "The character you choose will answer in this group. Every current and future member can ask by
  mentioning AIRA. Everyone in the group can read the replies. No private chat is approved. Nothing is sent now, and
  earlier messages stay unanswered." After a choice the first sentence names the character. After approval the row asks
  for a new message that mentions AIRA. A group has Decline, Block and Revoke like a direct chat. Decline and Block keep
  AIRA silent and do not leave the group.
- **Ambiguous identity:** Approve is disabled with the reason. Decline and Block stay available.
- **Decision Dialog:** every decision, also Decline and Unblock, goes through one modal dialog. A button in a row only
  opens it. It names the chat and its name on WhatsApp, and says what the decision does: a decline pauses the requests
  of the chat for 24 hours; a block lasts until it is lifted, also after a new link; a revoke stops new replies, and one
  reply that was already on its way can still arrive; an unblock approves nothing. At most one dialog is open, and
  nothing behind it can be used, so a list that moves puts no other decision under the pointer. Sending closes it.
- **One Version:** the dialog belongs to the address, `nonce` and `policyRevision` that it was opened with. Once the
  list has brought others, its decision button is gone, and only **Review Again** takes the row as it is now, also when
  the old values return. When the row no longer allows the decision or the request expires, the dialog closes and the
  page says so. While the list could not be read, the dialog says that and offers **Retry**.
- **Settling Time:** the decision button is disabled for the first half second on a visible page, while the character
  list is open, and for half a second after that list closed, after each change of what it would send and after the
  page was hidden. So the second click of a double click never decides.
- **Decisions:** every action uses the `nonce` and `policyRevision` of its dialog. A refusal is said in the row, and the
  page reads the list again. The character of a refused approval is still chosen when the owner opens the review again;
  after a character refusal it has to be chosen anew. When the row no longer offers that decision, it does not ask to
  decide again, and it names the character that was chosen. The page never repeats a decision by itself, also not
  after a sign-in. A decision waits 45 seconds for its answer, longer than an activation may take. A 5xx answer, a lost
  response or no answer in that time is an unknown result: the row allows no action until a read that started
  afterwards succeeds. An older read never replaces a newer one, and a read whose address was refused withdraws no
  newer one. A refusal of the current owner credential always withdraws the page, whichever request met it: the
  sign-in then reads the list again.

## Activation

Approval opens one scope in two phases. Both the core and the bridge stay closed until the last step.

1. **Prepare.** In one transaction the core uses the nonce, checks the policy, the binding, the character and the
   ambiguity mark, raises the epoch and stores `activating`. No chat exists yet.
2. **Load.** The runtime receives the prepared grant, loads it closed, and answers with the epoch, its clock and the
   newest server time that it saw on this connection, with the local time of that event.
3. **Cut off.** The core takes the latest of its own clock, the runtime's clock and the estimated server time, and adds
   an allowance of the measured clock difference plus two seconds. It refuses with `clock_unverified` when the core and
   the runtime differ by more than five seconds, when the server time differs by more than thirty seconds, or when the
   connection has seen no server time.
4. **Commit.** One transaction re-reads the epoch, the policy, the link generation, the character and the stored
   forms against the prepared grant, creates the chat with its character as `active`, and stores the cutoff and
   `history_floor`. A chat row that already exists for this address keeps its history, and the floor hides it: no
   window, quote chain, pending claim or memory extraction of the managed scope reads a row from before the floor.
   Memory from an earlier approved period stays: nothing from a time without a grant was ever stored.
5. **Open.** The runtime opens the gate for that epoch and confirms it. Only then does the owner see **Active**.

If any step fails or takes longer than thirty seconds, both sides stay closed and the scope returns to `requested` with
a reason. A failed activation, and the revocation of a scope that is `activating`, cancel its waiting command at once,
so that it holds no other activation back. After a restart, an `activating` scope returns to `requested`. An `active`
scope stays closed at the bridge until the runtime has confirmed the current epoch again.

A bridge that has just started has seen no server time until a message arrives, so an approval then fails with
`clock_unverified`. Nothing is approved. The page asks the owner to have the contact send another message and to approve
again; that message gives the connection WhatsApp's time.

The page then asks the owner to have the contact send a new message. A message from before the cutoff is never answered.

## Turns and Delivery

`POST /v3/aira/access/turn` carries the link credential and a strict body: `schemaVersion: 3`, `runtimeId`,
`generation`, `epoch`, `kind`, `chat`, `sender`, `mid`, `sentAt` and `text`, and for a group the sender's other form as
an optional `twin`, which is of the other address type than `sender`. Before `ensureChat`, any
identity write and any other work, the core requires all of the following in one transaction:

- the current runtime, generation and epoch, and an `active` scope whose binding key matches `chat` and `kind`;
- `sentAt` later than the cutoff, not in the future beyond the allowance, and not more than ten minutes old;
- for a group, a sender who is a person and not the linked account, and whom an `allowedSenders` restriction of the
  chat admits by either address form;
- a message id with no mark in `access_seen`. The same transaction writes the mark.
- an intact scope, as [Request Record](#request-record) defines it.

A repeat of an accepted id starts no second turn and issues nothing once its message is settled, waiting or running.
One case runs: the same sender repeats a message that a crash or a rejected request left unsettled, as
[Repeat Requests](reliability.md#repeat-requests) defines it. The repeat passes every check above, the cutoff and the
age by the time of its mark. It writes no mark, counts against no limit of marks, and runs one turn. A message that a
cancellation removed from the queue is dropped.

The runtime asks for a turn once and never asks again. So a lost managed message is answered only if WhatsApp or the
bridge delivers it again.

An id first seen
before activation is refused for the life of its mark, also after a restart. Marks live for fourteen days, at most
2 000 per scope. The mark of a join, and that of a message or a group notice whose report ended an approval or an
activation, are apart. When a scope is full, new traffic is refused until marks expire; an old mark is never dropped
early. Two records that are joined keep all their marks, so the joined scope can hold more than 2 000 and refuse new
turns as `marks_full` until enough of them expire. This is accepted.

A managed chat has no Hermes route and no attached profile. Its turns use the same pipeline and the same private
delivery ledger as the typed route, under a route id that the core derives from the binding, so an unlink or another
account ends every claim. That id starts with `wa-` and is no UUID, so no version 2 request names it. A version 1 or 2
turn, and a photo ingress, for an address that a request or grant holds is refused; the turn routes answer 409
`managed_chat`. The capabilities of the route are exactly `['text']`: no document, photo, sticker, reaction or
scheduled reminder is offered or promised in a managed chat, and the reply says so where a tool needs one.

A group turn has kind `group`, the group as its chat and the real sender, by phone when WhatsApp supplied it, also
when an `allowedSenders` restriction knows the sender by the other form. The sender's name is not sent. A group turn
never joins another message in one turn: it claims its own message alone, also when an interrupted turn holds it. Its window
ends at that message before any size limit applies, and holds another member's message only when that message was
answered. A group turn runs with media, autofetch, reminders and group context collection off.

The turn's answer holds `disposition` and `deliveries`, a list of at most one `text` descriptor. The turn carries the
admitted epoch. The core requires exactly that epoch again before model work, before each tool call, before a tool
commits a change, when the turn is closed, when a delivery is issued and when it is claimed. Every committed change of a
managed chat to `pending` also cancels its running turn. The claim returns `epoch`, `chat` and `text`. The runtime does
not send when the epoch differs from its newest list, when that grant is closed, or when more than two seconds passed
since it asked for the claim. It checks this immediately before the send, and sends only through the bridge's own
`/send` on loopback with that bridge's private token. It never
repeats a send: no answer from the bridge is `unknown`. One chat has one turn at a time, in the order of arrival, with
at most 20 waiting messages; at most four chats run at once. What waits when the bridge stops is dropped.

## Closures

The runtime can know that a grant may no longer stand before the core does. It then closes that epoch of the scope
itself:

- **At Once.** Contradicting evidence about a person, or a `join`, a `removed` or an `unverified` of a group, closes the
  epoch before anything is awaited. The grant leaves the gate's list, what waits is dropped, and nothing is sent,
  claimed or delivered for it. The gate suspends the epoch by itself too.
- **For Good.** A closed epoch stays closed until the core lists a later one, whatever an older list still names.
- **Until Taken.** While the core has not answered the closing report with 200, every epoch of that scope is closed, no
  `load` is carried out for it, and the runtime sends the report again with each synchronization. Such a report is not
  counted in the 50 ordinary ones and is never dropped by a limit, also when an answer is lost or the bridge is
  replaced. More than 50 go in several reports, and each is kept until the core has answered for it. Evidence about an
  epoch that the core has already replaced closes nothing newer, and is told in the same way. A new generation of the
  binding ends all closures, because the core has then ended every grant.
- **Before the Binding Is Known.** A bridge can give a notice before an answer of the core has told the runtime which
  binding that bridge serves. When the same bridge is then told a new generation, that notice stays closed and owed. A
  notice of any other bridge ends with the old generation. Right after the runtime process starts, a notice of a bridge
  that never learned its binding can be told under the next one. It can make a request, never an approval.
- **Groups in Order.** A group has one outstanding report, its newest notice. A notice removes the mentions of that
  group that still wait, and the result of a membership lookup that started before it is discarded. A `join` whose
  lookup has no result, also because its bridge stopped, is sent as `removed`.

Closures are held in the runtime's memory alone, because the runtime writes no address to a file. If the runtime
process itself ends before the core has taken one, it is lost and the core still lists the grant. For a person, the next
event with the same evidence closes it again. For a group, an account that is out receives no message there and fails
the membership check, and a notice that WhatsApp delivers again closes the group again. An account that was removed and
added again, with neither notice delivered to the new process, is answered under the earlier approval. The owner can
revoke it. This is accepted.

**Late Evidence:** a closing report names no epoch. Evidence that the core takes after the owner has approved the person
again therefore ends the newer approval too. This is accepted, because it closes and never opens.

**Accepted Losses:** while the core learns a second form of an approved person, about two seconds, their messages are
lost, and during an activation the owner has to approve again. From the connection of a bridge until the core's next
answer the gate holds no grant, so a message of an approved person that arrives then is lost until they write again.

## Revocation

The core closes the scope first: one transaction raises the epoch, sets `revoked`, sets the chat to `pending`, and ends
every pending delivery and reminder of that chat. It then cancels a running turn. The runtime closes its gate at the
next synchronization, within ten seconds at the latest, and no claim succeeds in the meantime.

A send that is under way cannot be recalled. So one reply that the runtime had already claimed when the owner revoked
can still go out. The send starts at most two seconds after the runtime asked for that claim. A long reply that the
bridge splits may arrive whole. No later reply is claimed. The page says so.

Unlinking and a different account end the binding, which revokes every grant. Linking the same account again keeps it.

## Group Requests

A group is a separate scope kind. It is offered only while the runtime reports the capability `groups`: without it no
group is requested, approved or granted. Groups are **supported** only while that runtime could also be given grants
now: its synchronization is fresh, judged whole and shows a
[confirmed bridge](whatsapp-runtime.md#link-protocol). While they are not, every group row is unavailable and no group
is approved, granted or admitted. The stored approval stays, and serves again when the runtime is back, unless the owner
has revoked it. The policy revision follows the reported capability alone, so a runtime that is away for a moment voids
no decision on a private chat.

- **Events:** the gate reads WhatsApp's own group notices. A `join` is an `add` that names the linked account by phone
  or LID, or a `create`. A `removed` is a `remove` or `leave` that names the account. The pinned library delivers live
  and replayed notices alike, so their age decides: a `join` notice counts as a join only within 60 seconds of its
  server time, and an older one is passed on as `removed`. So a replay can close and never open. An invitation, a
  reconnect snapshot, history, a rename and another person joining make nothing. A notice about the account is reported
  also while the gate has no current grant list. A notice's server time never counts as `seen` time.
- **Mention:** the gate takes a group message only as `notify`, from a person who is not the account, whose mention
  list (`contextInfo.mentionedJid` of a linked text, also a disappearing one) names the account's phone or LID. Text
  that looks like a mention does not count. The message holds one kind and a text field, checked by the names of its
  fields alone. The sender's group key may stand beside it, as in a member's first text, and is never read. Every other
  group message is dropped before its text is read. A media caption, a quote and a link preview are never read, and
  nothing is kept as group context.
- **Without a Grant:** a verified mention after a missed join is reported as `mention`. A group report holds the kind,
  the group address, the event, the message id and the server time, and no sender.
- **With a Grant:** a verified mention later than the cutoff is handed over with the group, the sender and its other
  form, the message id, the time and that one message's plain text. A `join` or `removed` notice closes the grant in
  the gate at once, also while the gate's grant list is too old to serve anything.
- **Membership Generation:** the scope counts it. A join, and a mention that reopens a closed scope, raise it, void the
  row's nonce and make one new request. Removal or leaving closes the grant and ends a waiting request. A join while a
  grant is open closes it first. A decision on the older row is stale, and a new membership needs a new approval. A
  notice whose id the scope has seen opens nothing. It still ends an approval, because the gate has closed on it. A
  declined or blocked group stays so. The core ends an approval before it checks a limit or a full mark table for the
  new request; a request that those refuse is not made and does not count a membership. A join or a mention that is not
  a repeat voids the row's nonce before those checks, so no decision on the older membership can follow it. A check that
  ended an approval names that reason, also when it reports a message id that the scope has seen.
- **Time:** the gate's `seen` server time comes from messages, not from notices. Right after a new link an approval can
  fail with `clock_unverified` until any message has arrived.
- **Mention Text:** the model sees the raw number of the mention in the text, and a command such as `/help` after a
  mention is not recognised as a command.
- **Sender:** the grant names the group, not its members. A member gets no direct-message grant, no owner or
  administration right and no identity merge. An existing `allowedSenders` restriction is kept.
- **Decline** keeps AIRA silent and does not leave the group.

## Limits

| Limit                          | Value                                        |
| ------------------------------ | -------------------------------------------- |
| Open requests per installation | 100. More are counted, not stored            |
| New requests per hour          | 30                                           |
| Reports per scope              | 1 every 10 seconds; no join or removal waits |
| Push name                      | 80 characters                                |
| Grants per installation        | 500                                          |

A limit drops the report. It never opens a scope and never answers the sender.

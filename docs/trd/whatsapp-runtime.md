# Managed WhatsApp Runtime

An opt-in, separately managed WhatsApp connection for a standalone installation. The owner links a dedicated
account from the private dashboard. This module owns its lifecycle, states, link protocol and closed-by-default rule.

Status: candidate. All evidence is synthetic. It does not extend the published
[compatibility evidence](../INSTALL.md#compatibility-evidence), and it proves nothing about a real account.

Contents:

1. [Runtime At a Glance](#runtime-at-a-glance)
2. [Ownership and Isolation](#ownership-and-isolation)
3. [Host Commands](#host-commands)
4. [Pairing States](#pairing-states)
5. [Owner Routes](#owner-routes)
6. [Link Protocol](#link-protocol)
7. [Closed by Default](#closed-by-default)
8. [Recovery and Removal](#recovery-and-removal)

## Runtime At a Glance

- The runtime is one container on the installation's own image. Its process starts the pinned public Hermes WhatsApp
  bridge and nothing else from Hermes. There is no Hermes gateway, model, command handler or pairing-code reply in it.
- The [explicit attachment](deployment.md#hermes-attachment-transaction) of an independent Hermes profile stays
  available and unchanged. One installation uses one of the two, never both. The core enforces this: while a Hermes
  route is connected, it answers the runtime with `idle` and refuses a new pairing with 409 `hermes_route_active`.
  While a runtime is in contact or a pairing is open, it refuses every Hermes attachment with 409
  `whatsapp_runtime_active`.
- The core never starts a host process. The host command prepares the runtime. The runtime then asks the core what to
  do.

## Ownership and Isolation

| Item              | Location                                | Rule                                                                                         |
| ----------------- | --------------------------------------- | -------------------------------------------------------------------------------------------- |
| Bridge bundle     | `<home>/whatsapp/runtime/<bundleId>/`   | Read-only mount. Content-addressed. Published atomically                                     |
| WhatsApp session  | `<home>/whatsapp/session/`              | 0700. The runtime only. Never in a backup, log or API answer                                 |
| Compose file      | `<home>/whatsapp/compose.yml`           | Its own Compose project, `<project>-whatsapp`                                                |
| Host receipt      | `<home>/whatsapp/runtime.json`          | 0600. `schemaVersion`, `installId`, `bundleId`, `imageId`, `bundles`, `daemonId` and `stage` |
| Link credential   | `<data>/standalone/whatsapp-link.token` | 0600. 32 random bytes, separate from the owner and gateway credentials                       |
| Binding and state | `<data>/standalone/whatsapp.json`       | 0600. Written by the core only                                                               |

The bundle holds the bridge files of Hermes revision `8fc0374447313e276f6b9a2764bfc750190c966a`, each checked against
a SHA-256 in the reviewed registry, and the packages of the pinned `package-lock.json`. The host downloads the files by
exact revision. `npm ci --ignore-scripts --omit=dev` runs in a disposable container of the installation's image, so
every package is checked against the integrity value in the lock. AIRA's image does not contain these packages.

`treeId` is the SHA-256 of the whole published directory, taken right after that install. It hashes one line per entry,
sorted by the bytes of the relative path: `f <sha256> <path>` for a file and `l <target> <path>` for a symbolic link,
each ended by a newline. Any other entry type is refused. The host checks it before each reuse, and the runtime checks
it before each bridge start.

The receipt is written before anything it names appears. It lists every published bundle id with its `treeId`, and the
id of the Docker daemon that runs the project. A bundle directory that the receipt does not name, a session entry that
is not a regular `*.json` file, and a file with a second hard link are foreign: every command refuses them and deletes
nothing. The runtime refuses such a session file too.

The registry is the file `dist/src/whatsapp-runtime/bundle.json` of the installed image, and `bundleId` is its SHA-256.
Its `files` list holds one `path` and `sha256` per file, with no repeated path.
The host reads it from that image, so the host and the core cannot disagree after an update. The source repository is
fixed in the host command. A file that differs stops the preparation.

The container runs as the installation's user with a read-only root, no capabilities, `no-new-privileges`, a memory
limit and no published port. It joins the installation's private Compose network to reach the core. It has no Docker
socket, no owner credential, no model key and no mount of the data directory. The bridge listens on the container's
loopback address with a random per-start token.

Preparation never reads, adopts, patches, updates or stops another Hermes installation, profile or container.

A record that is larger than its reader takes, holds more than 64 opening brackets, names a field twice, has a
`schemaVersion` that is not an integer or is no valid JSON is damage. The host receipt, the attachment records and the
update record are then `whatsapp_state_conflict`, also while the core reports a connected route, on every Python
version.

The host account that owns the installation is trusted: it can read the session and replace any file. These rules stop
other accounts, containers, remote parties, mistakes, damage, restored backups and interrupted work. They do not claim
to stop that account from deceiving its own installation.

## Host Commands

- `aira whatsapp prepare --dry-run` prints the plan and changes nothing in the installation: image, bundle, files,
  download size, disk, Compose project and network. Like every command, it records one redacted operation event.
- `aira whatsapp prepare --apply` carries out the plan after a TTY confirmation, or with `--yes` when unattended. It
  holds the installation's `deploy.lock`.
- `aira whatsapp status` reads the host receipt, the container with the image it really runs, and the core state. While
  a stopped replacement left two containers, the image is that of the one that runs. It never prints a code or account.
- `aira whatsapp remove --apply` stops and removes the runtime and deletes its session after the same confirmation.
  `--dry-run` lists what it would remove. It needs the same Docker daemon as preparation, by its id, checked again under
  the lock. A Docker answer that cannot be read, or lacks a field that the check needs, is an error, never an empty
  list. Before it deletes anything, no container of any project may still mount the session, something in it or a
  directory above it up to `<home>`, also when a bind mount shows it, or one file of it, under another path. The first
  preparation refuses such a mount too, before it creates the session. A wider mount, such as a host monitor's of `/`,
  does not count as a use of it. A mount source that the installation's account cannot look up is judged by its path; a
  path of the installation itself that cannot be looked up is a conflict. The list of containers must be as long as the
  daemon's own count and name each container once.

Preparation needs positive evidence that the running core belongs to the selected installation: the core's Compose
project, as the manifest names it, must list exactly `<home>/compose.yml`. A copy of an installation has no such
evidence while the original runs. `prepare`, `status` and `remove` check this before any authenticated request to the
core, and all three answer `standalone_required` when the core's project lists other files. The answer names the file
that must be listed and the way out of an extra Compose file, a copy or a moved folder. A copy is then only a
directory, which its owner can delete. `status` checks this before it looks at anything else. A project that Compose
does not list is not this installation's either: no authenticated request is made for it, not even one under the
manifest's project name, and `status` and `remove` right before each such request, also before a repeated one, prove
three things again: the project lists exactly that file, the container that was observed is still `running`, and it
still publishes the same loopback mapping. One answer of `docker inspect` about exactly that container decides the last
two, and it is the last call before the request: the mapping that Docker saved for a stopped container never counts.
Anything else sends nothing. The `aira whatsapp` commands are for a standalone installation only: on any other they
answer `standalone_required` before they observe or ask anything, and check it again on the manifest that they read
under the lock.

The Compose project must have exactly the rendered file, without an override. That file is generated: preparation
overwrites it and removal deletes it, with any edit in it. Compose always gets exactly that path, never a file that it
finds by itself. While containers of the project exist without the file, the command lists them by their project label,
and removes them by their ids. Preparation stores a receipt that names every earlier bundle and the new one, publishes
the new one, and only then takes down or deletes anything of the earlier runtime. So a failure up to that point leaves
the earlier bundles, containers and receipt as they were: a publication that fails, or that cannot be written through to
the disk, takes the new bundle back first and then puts the earlier receipt back. If the bundle cannot be taken back,
the new receipt stays, because it names every bundle, and a repeat completes the preparation. That repeat first writes
the published directory through to the disk. Right before the first write of the receipt, preparation proves the
directory again against what it planned with: the receipt is unchanged, and no entry of the directory has appeared or
been replaced, by device and inode. Only the staging directory and a `runtime/` that this preparation created are
exempt, as the identities recorded when they were made. Otherwise it publishes nothing. Every later receipt write first
proves that the stored file is still the one it wrote last, and so is the Compose file. An earlier bundle is pruned only
while it is the directory that the plan found and, as asked again right then, no container mounts it. A container that
is not the runtime's and mounts it, or a parent of it inside `<home>/whatsapp`, is a refusal: the bundle and its receipt
entry stay. A publication that fails puts the earlier receipt back only when the new bundle is proved gone from its
published path. Taking a runtime down removes only the containers that were approved, or without an approval proved
under the lock: another one in the last proof stops it. A change found then stops the preparation, which deletes and
writes nothing more. Staging takes minutes, so three checks are made three times, in the plan, after publication and
right before the container starts: that the directory is still ours, that it holds no host mount, and that no container
reaches the session. After the last of them preparation checks the core's three private credentials again, and that the
Compose file is still what it renders from what is there, and nothing but the start follows. A foreign mount or a
credential that changed since the plan stops it, and nothing starts. A finished preparation leaves one bundle.

When the state has changed between the shown plan and the lock, an attended command stops with
`whatsapp_state_conflict` and asks the owner to repeat it. A confirmation covers exactly the containers, files,
directories, receipt and pairing that were found, and for `prepare` the three private credentials, not later ones with
the same names. A preparation that another command finished meanwhile is such a change too. Only a container in the
state `running` may meanwhile rewrite its session files: in any other state every session file counts, by its content
too.
Removal therefore reads the session again once the runtime has stopped. A pairing that completed until then stops an
attended removal, and foreign content stops every removal, before anything is deleted. When a stopped replacement left
two containers, preparation takes both down once the new bundle is published and starts one; the session stays.

Removal deletes only the entries of the directory that it proved under the lock. An entry that has appeared or was
replaced since then is `whatsapp_state_conflict`, and nothing more is deleted. The session goes first. Before anything
goes, the last inventory must show no container of the runtime at all, and everything that is left must be what was
approved, or without an approval what was there once nothing wrote any more, read once and compared with that one
reading from then on, whether a container existed or not. A bundle that another container mounts stops a removal before
its first deletion.

Only a file that does not exist is absent. A receipt or runtime directory that cannot be looked up stops `prepare`,
`remove`, `status` and `attach-hermes` with `whatsapp_state_conflict`, and gives `aira update` a warning. An attachment
or update record that cannot be looked up or read stops `prepare` the same way: what a readable one would mean is not
assumed. `status` also refuses to report absence while a project or files of a runtime remain without their receipt,
also those of a killed first preparation, and `aira update` gives a warning for them. Its `imageCurrent` compares with
the image that the core runs, and is `null` while that is unknown. A core or image that cannot be inspected, or a
listing that names a container twice, is `docker_unreachable`, never an unhealthy core or a missing label.

Every Docker answer that preparation or `aira whatsapp status` depends on is checked where it enters. A failed,
malformed or repeating answer is `docker_unreachable`: never `image_unsupported` or `standalone_required`, never "not
current" and never a successful status. So is a container that Docker could not run (exit 125, 126 or 127). The registry
is read with `cat`, so any exit of that container but 0 or 1 is such a failure too. An image that ran and has no valid
registry is `image_unsupported`. The native platform gate, which setup shares, keeps its own codes. A container state
that Docker does not define, an invalid published port, an empty bind source, more than one answer where one is
expected, and a restart policy that cannot be inspected are such answers too. A published host is checked as Docker
wrote it, only a mount of a type that Docker defines, other than `bind`, may lack a source, and a container count that
fails or is no number is refused at once: only a valid count that differs is asked again, and a failed inspection is
refused. Of a published port only the line ending is removed before the whole answer is matched. So are a repeated JSON
field, a blank project listing, more than one core container, a port binding field that is not text, a port that is not
plain decimal digits and a bind source that is not an absolute path. A host without `systemctl` is not: whether Docker
starts at boot is then unknown, as for every other command. `aira status` and `aira doctor` are not held to these
checks.

Staging directories carry the installation id in their name. The command deletes nothing below a mount point and nothing
that it cannot prove to be its own. One final proof stands before every deletion below `<home>/whatsapp`, before the
receipt goes, before a runtime is taken down and before it starts, with or without a container. After the last question
to Docker it compares everything that is left: the directory is ours and holds no host mount, every entry has the device
and inode it had, and while no bridge can write the session, the session holds the same content. No other container may
mount the session, or what is about to be deleted, file or directory, anything below it, by device and inode, or a
parent of it inside `<home>/whatsapp`. Everything that one command is about to delete is checked before the first of it
goes. When the proof fails, the command changes nothing more and answers `whatsapp_state_conflict`. In the clean-up
after a failure, the staged files then stay, and the command reports that first failure.

Results follow [CLI Results and Commands](deployment.md#cli-results-and-commands). The plan refuses, before any write:

| Condition                                                                  | Code                      | Exit |
| -------------------------------------------------------------------------- | ------------------------- | ---- |
| Not a standalone installation, or no healthy core of its own               | `standalone_required`     | 4    |
| The image does not carry the label `io.tolonglabs.aira.whatsapp-runtime=1` | `image_unsupported`       | 3    |
| Less than 1 GiB free at the installation                                   | `disk_space`              | 3    |
| An attached Hermes route exists                                            | `hermes_route_active`     | 4    |
| `<home>/whatsapp` or the Compose project exists with foreign content       | `whatsapp_state_conflict` | 4    |
| A download or package fails its hash                                       | `artifact_invalid`        | 1    |

A repeated `--apply` with the same bundle and image changes nothing. An interrupted one leaves `stage: prepared` and
is safe to repeat. A failure before publication removes only the staged files.

`aira update` moves an existing runtime to the new image after its own commit, under the same lock. A failure there is a
warning: the update stays, and `aira whatsapp prepare --apply` completes the move. A repeated `aira update` that finds
the image current completes it as well. When one command tries twice, only the last attempt's outcome is reported. While
the runtime and the core differ in build or bundle, the core answers with `desired: idle`.

`aira attach-hermes` refuses with `whatsapp_runtime_active` and exit 4 while a host receipt exists.

## Pairing States

```text
absent -> prepared -> awaiting_scan -> linked_unapproved -> ready
                          |                  |               |
                          +-> expired        +-> cancelled   +-> unlinked
                          +-> cancelled      +-> failed      +-> failed
                          +-> failed
```

- `absent`: no runtime has reported. `prepared`: a compatible runtime reports and no account is linked.
- `awaiting_scan`: one attempt is open. `linked_unapproved`: WhatsApp accepted the link, the pairing process ended, and
  the owner has not confirmed the account. The bridge does not run in this state.
- `ready`: the owner confirmed the account. The bridge runs [closed](#closed-by-default). With an applied model the
  chatbot [reports ready](system.md#standalone-service-readiness). It is not a claim that a chat
  is approved or that a reply arrived.
- `expired`, `failed`, `cancelled` and `unlinked` keep a reason code and allow a new attempt.

Each attempt has a random id and a `generation` that only grows. An attempt lives for at most three minutes. A new
attempt, a cancel or an expiry invalidates every code of the earlier one. An event for another attempt or an earlier
generation is refused and changes nothing.

Each state has required fields: an open attempt has an id and an expiry; `linked_unapproved` and `ready` have an attempt
id, a bundle id and a binding. Only an ended state has a reason; `ready` has none, no expiry and no pending cleanup. An
attempt has a positive generation. No binding has a later generation than the record, every binding in an open attempt,
also one whose grants are still to end, has an earlier one, and no binding is both the live one and one still to end.
`failed` with `wrong_account` has no live binding. A stored record that breaks this is
[damaged](#recovery-and-removal). So is a link credential that is not exactly 64
lower-case hexadecimal digits and a newline. The host and the core apply the same form. When any two of the owner,
gateway and link credentials are equal, the core refuses to start before it accepts any of them, because the runtime
could otherwise act as the owner. It compares the three that it really loaded with each other, in one place. The host
refuses to mount the link credential in both cases. Preparation recreates the container when that credential or the
session directory has been replaced, also by one with the same content.

**Unknown is not absent.** A read proves something only when it returns content, or says that the entry is not there or
is of another kind. Any other failure proves nothing: it never ends a binding, never opens the link and is never
answered as if it had been read. A record that the core cannot read, also while it recovers, is [damaged
state](#recovery-and-removal). The runtime reports a session that it cannot read as `unknown`.

**Refused means nothing happened.** Every check that can refuse an owner request or an event runs before its result is
staged. After a refusal, neither the stored record nor a result still to be stored holds anything of that operation,
while earlier writes still to be stored and noted contradictions stay. A synchronization is different: what it reports
is an observation, and it is noted also when its answer is refused for a damaged file.

Two results of this rule are accepted. A Hermes receipt that cannot be read counts as an attached route, so it can end
an open pairing, never a binding; the owner starts the pairing again. An event that arrives while the core cannot read
its record is refused for good, so a pairing whose `linked` event met such a moment expires.

**Doubt closes the link.** The core may answer `run` only while all of this holds: the stored record, read again for
that answer, equals the one in memory, the latest synchronization of this runtime was judged completely, and no
contradiction is open. A contradiction is a wrong account or a missing session. The core notes it before any step that
can fail, and it outranks a pending result: a later recovery never opens the link over it. A failed or uncertain write,
a failed invalidation of grants, a wrong account or an unexpected error closes the link in memory first, before any
other step. The core then answers `idle`, shows `online: false`, and opens the link again only after it has read the
stored record back, checked it and written the pending result.

A contradiction ends the binding it is about, wherever the core holds that binding: in the stored record, in a result
still to be stored, or in a later attempt that has not linked again. Recovery settles every noted contradiction first:
it never publishes a result that a contradiction has already overtaken. The grants still to end are a list of bindings,
each listed once. The core stores the list before it ends any of them, together with or before the recovered state, and
a recovery ends all of them before it opens the link. A linked state becomes `failed` with `wrong_account` or `unlinked`
with `session_missing`; so does the ended run that showed the wrong account. The core remembers every generation that
showed it, so a report of an earlier run never replaces that of a later one. A later attempt that only kept the binding
keeps its own state without it. An open one goes on: the owner started it on purpose, its pairing starts from an empty
session, and its link makes a new binding that the owner confirms.

Three limits are accepted. The core cannot know how long an arrival was on its way, so it measures from the arrival: a
heartbeat that a network holds after the runtime gave it up can show a code for five more seconds, or `online` for ten,
when its bridge is already gone. A contradiction whose result could not be stored is kept in memory only: if the core
also restarts, the bridge can start once more until the runtime reports the contradiction again. And one bridge at a
time relies on a runtime that runs its own timers: a process whose timers stand still until more than ten seconds after
its last answered request can overlap with its successor until its next check. A removal has no exclusive form: a pause
that long between a freshness check and the removal behind it can still delete one file of a successor.

One limit of the dashboard pane is accepted too. While the private state is damaged, the pane does not look by itself.
The repair is made on the host and ends with a restart, and the next focus or reload then reads the new state.

An attempt and a code end at their stored time or after the same span on the monotonic clock, whichever comes first. A
changed wall clock never extends them.

The core reads both clocks when a synchronization or an event enters it, before it reads any file. A code's expiry, the
lease, the last word on a pairing bridge and the times in the limits above count from that moment. A code whose deadline
passed while the core processed it is never kept or returned. The runtime likewise measures the five seconds that it
tolerates an unread or incomplete session from the start of the read.

The core keeps a code in memory only. It drops the code on replacement, when the pairing bridge is gone, expiry, scan,
cancel and shutdown. The owner gets a code only while the pairing bridge is known to be alive: until the code's own
expiry, and at most five seconds after the last sync that reported that bridge. A code event needs such a sync first.
Before any, it gets 503 `starting`; after a sync that shows the bridge gone or connected, it is refused for good.
Scanned or gone is a fact about the attempt, not about a connection: neither side ever takes it back, so the attempt
shows no further code. A `pairing` synchronization with another attempt id or generation says nothing about that bridge.
A restart during `awaiting_scan` becomes `failed` with `interrupted`. The reason codes are `interrupted`, `timeout`,
`owner_cancelled`, `wrong_account`, `logged_out`, `passkey_required`, `runtime_lost`, `bundle_mismatch`,
`session_missing` and `bridge_exited`.

The binding is one value: the installation id, the linked account and the generation at which that account was linked.
The three never change and are never combined otherwise. A later attempt has its own generation; the binding keeps the
one it has. A link of the same account keeps the binding. A link of another account, an unlink, a wrong account or a
missing session ends it, and the core then invalidates every grant of exactly that binding, before the bridge can start.
A binding whose grants are still to end stays in the stored record until they have ended, so that a restart ends them
too. The record also holds the bundle id.

Ending the grants of a binding may happen more than once: after a crash or a failed write, the core asks again for the
same three values. Whoever holds grants keys them by those three, has ended them durably when it returns, and reaches
the same state each time.

When the running bridge reports an account other than the bound one, the core stops it with `wrong_account`. The bridge
stays stopped even when the core cannot store that result. The dashboard owner is never derived from the linked account
or from a sender.

## Owner Routes

All routes need the owner credential and the Host and Origin checks of
[Standalone Owner Authentication](site.md#standalone-owner-authentication). Each answer is `no-store`. A legacy
installation answers 503 `capability_unavailable`.

| Route                                   | Body                          | Answer                                                                                                             |
| --------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `GET /owner-api/core/whatsapp`          |                               | `schemaVersion`, `state`, `reason`, `generation`, `attemptId`, `expiresAt`, `online`, `account`                    |
| `POST /owner-api/core/whatsapp/pair`    | `{ "expectedGeneration": n }` | 202 with the new attempt; 409 `pairing_in_progress`, `stale_generation`, `runtime_absent` or `hermes_route_active` |
| `POST /owner-api/core/whatsapp/code`    | `{ "attemptId": id }`         | `size`, `modules` and `expiresAt`; 409 `code_pending`; 410 `code_expired`                                          |
| `POST /owner-api/core/whatsapp/cancel`  | `{ "attemptId": id }`         | The state                                                                                                          |
| `POST /owner-api/core/whatsapp/confirm` | `{ "attemptId": id }`         | The state; 409 `not_linked` or `stale_generation`                                                                  |
| `POST /owner-api/core/whatsapp/unlink`  | `{ "expectedGeneration": n }` | The state                                                                                                          |

`account` is present for the owner only, in `linked_unapproved` and `ready`, and holds the phone number to compare with
the bot phone. `modules` is the drawn code as a bit string, row by row. The page draws it and keeps it out of the URL,
storage, history, titles, alternative text and clipboard. The code request is a POST, so that no cache, prefetch or
history entry holds it.

The page says that WhatsApp can restrict an automated account and advises a dedicated one. It names the steps on the
phone: **Settings**, **Linked devices**, **Link a device**. It shows the remaining time as text, and offers Cancel and
New Code by keyboard.

## Link Protocol

The runtime calls the core's gateway listener with `Authorization: Bearer <link credential>`. The core refuses any
other credential with 401, and the link credential opens no other route.

**Every arrival is judged by who sent it, for which pairing, and its order.**

- **Who:** the runtime id. Only the holder of the lease changes anything.
- **Which pairing:** the attempt id and the generation together. A heartbeat or an event that matches only one of them
  counts for nothing.
- **Order:** `seq` for synchronizations and `ordinal` for codes. A network can deliver an earlier one later.

The core keeps the highest `seq` of every runtime id since its own start, so that no other runtime's arrival resets it.
It keeps at most 4,096 ids. Beyond that it refuses an unknown id with 409 `runtime_conflict` until it restarts, because
forgetting one would let its late reports count again.

`POST /v3/aira/link/sync` runs once a second. The body is strict: `schemaVersion: 3`, `runtimeId`, `seq`, `bundleId`,
`buildSha`, `phase` (`idle`, `pairing`, `paired`, `running` or `stopping`), `session`, `account`, `connected`,
`attemptId` and `generation`. `session`, `account`, `attemptId` and `generation` are null when they do not apply. `seq`
rises with each synchronization of one runtime; one that is not higher than the highest one seen from that runtime is
refused with 409 `stale_event` and changes nothing. The answer is `desired` (`idle`, `pair`, `run` or `unlink`),
`attemptId` and `generation`. A `pair` or `run` answer names an attempt and a positive generation. The runtime treats
one that does not as no answer: it refreshes no contact and touches no session. The body may also name `capabilities`;
`run` needs exactly `["admission","groups"]` or `["admission"]`, and its answer then holds
[`access`](access-requests.md#runtime-connection).

A synchronization that cannot be read, because its body is not JSON or breaks the schema, counts as far as its sender
and `seq` can be read. When it names another runtime than the holder of the lease, or a `seq` that the holder has
passed, it changes nothing. When it names the holder and a higher `seq`, the core remembers that `seq` and drops its
earlier judgement. When its sender or its `seq` cannot be told, the core drops the judgement. An event that cannot be
read changes nothing.

- `session` is the attempt id that created the stored WhatsApp session. The runtime writes it beside the session when a
  pairing starts, and reports null without usable credentials: the fields that the pinned library needs to log in again
  must be present and well formed. The runtime creates that file exclusively, so it never replaces one that appeared
  after its own deletion; a start that finds one is tried again. A running bridge rewrites its credentials in place, so
  credentials that are incomplete while a bridge runs are tolerated for five seconds only; after that the session is
  missing. When a read of the session fails instead, the runtime repeats the last attempt id that it really read, for
  five seconds at most and only while it has not changed the directory since, and then reports `unknown`. The core ends
  nothing on `unknown` and answers `run` only on the attempt of the binding, so a running bridge stops and a binding
  stays. The runtime checks the complete session again right before every start in `run`. The core answers `run` only
  when `session` equals the attempt of the binding.
- `account` is `{ id, attemptId, generation }`: an account that a bridge in `run` has shown, with the attempt and the
  generation of that bridge. The core judges it against the binding that this bridge ran for. A linked binding takes
  only a report with its own attempt and generation. A binding that a later attempt keeps without having linked again,
  or that an ended run keeps, takes a report of an earlier generation too, from the binding's own generation on. For any
  other binding the report changes nothing and counts as answered. The core answers `run` only while no such account
  differs from the bound one. It proves nothing about a bridge that runs now. The `id` is the phone number of the
  identity that the bridge reported, `<number>[_agent][:device]@s.whatsapp.net`. Only that server names a phone number:
  an `@lid` identity, another server or no server is no account, and ends the run or the pairing with `bridge_exited`.
  The runtime keeps each observation until the core has answered it, also when the bridge disconnects first, sends no
  `failed` or `linked` event of that attempt and generation before then and no `unlinked` event while any observation of
  that attempt is open, sends every observation of one bridge run before it starts the next one, and stops the bridge by
  itself when a second account appears. It starts such a run again only when the core asks for it after the report of
  that account is answered: a core that stored the contradiction never does, and one that forgot it in a restart does.
- `connected` is true only while a bridge is connected now, and only about the bridge run that the `account` of the same
  sync came from. `online` needs it and the bound account. In a pairing it means that the code was scanned, and it stays
  true until the attempt ends: the runtime drops its queued codes, takes no further one and reports it at once. `online`
  also needs the `attemptId` and `generation` of that synchronization to be those of the record. A bridge for which all
  of this holds, in the phase `running`, is **confirmed**. Only a confirmed bridge gets
  [access](access-requests.md#runtime-connection): `run` alone lets a bridge start, not answer.
- **One bridge:** the runtime starts to stop the bridge after five seconds without a valid answer. It ends it by force
  no later than eight seconds after it sent the last answered request, and at once when that moment has passed, also
  when its own timers ran late. The core admits another runtime only after ten seconds without contact. It first ends
  what the lost runtime left open. If it cannot, the new runtime gets `idle` and no lease. In the first ten seconds
  after its own start, the core answers `idle` to a runtime that has no running bridge, gives it no lease, changes no
  binding because of it. Only the phase tells whether a bridge exists: `pairing`, `running` or `stopping`. An `account`
  without a bridge gets 503 `starting`, so the runtime keeps it and reports it again. In that window the core also
  refuses Hermes attachments when a binding is `ready`, also when it could not load the link
  ([Damaged state](#recovery-and-removal)). Both sides measure these times with a monotonic clock. The
  runtime checks that its answer is still fresh after the bundle check, and again immediately before every change to the
  session directory and before it starts the bridge. When it stops a pairing bridge for lack of contact, it ends that
  attempt with `runtime_lost` and drops its queued codes; when it stops one because the core answers `idle`, with
  `interrupted`. A bridge process that could not be created never existed: it ends nothing, and the next fresh answer
  tries again, for a pairing until the attempt expires. An attempt fails only when its bridge really ended, the bundle
  is proven to differ or the session directory holds something that is not a session file. An interrupted deletion, a
  failed read of the bundle or another disk error ends nothing: the bridge stays stopped, the runtime reports nothing
  and repeats the step after the next fresh answer. A code that cannot be drawn because of a disk error is skipped.
- **New bundle:** after an update, a compatible runtime with a reviewed newer bundle keeps the binding, and the core
  stores the new bundle id.

`POST /v3/aira/link/event` carries one strict event with `schemaVersion: 3`, `runtimeId`, `attemptId` and `generation`:

| `type`     | Extra fields                                | Effect                                         |
| ---------- | ------------------------------------------- | ---------------------------------------------- |
| `code`     | `ordinal`, `size`, `modules`, `expiresInMs` | Replaces an earlier code in memory             |
| `linked`   | `account`                                   | `awaiting_scan` becomes `linked_unapproved`    |
| `failed`   | `reason`                                    | Ends the attempt or the run with a reason code |
| `unlinked` |                                             | Confirms that the session is deleted           |

A `failed` event never carries `wrong_account` or `session_missing`: only a synchronization establishes a
contradiction, and it ends the grants.

`expiresInMs` is what remains of the code when the event is sent, at most 60,000. The runtime takes it from its
monotonic clock and the moment the bridge showed the code, so neither a retry nor a changed wall clock extends it. The
core forgets an expired code. `ordinal` rises with each code of an attempt. The core takes one only when it is higher
than the last it took, so a repeat changes nothing and an earlier code never comes back.

A second runtime id within ten seconds of the first is refused with 409 `runtime_conflict`. One installation never runs
two bridges for one account. An event is done after 200 with `{ "accepted": true }` or after a final refusal. A runtime
keeps an event that got `runtime_conflict` or `starting` and sends it again after its next accepted synchronization.
These refusals are final, whatever their status: `invalid_body`, `stale_event`, `bundle_mismatch`,
`whatsapp_unavailable`, `gateway_auth_required` and `gateway_malformed`. Anything else judges nothing, so the event is
kept: a transport failure, any other answer, and `service_unavailable` or `gateway_failed`. When the `failed` event of a
run is refused for good, the runtime may start that run again once the core asks.

## Closed by Default

Before each bridge start, the runtime checks every bundle file against the registry, and builds the bridge's
environment from an empty one. It also checks `treeId`. A proven difference is `bundle_mismatch`: a file that is
missing, of another type or with other content. A read that fails proves nothing. It sets bot mode, an allowlist policy
for direct messages with an empty
allowlist, a disabled group policy, and no owner forwarding, read receipts or debug output. It passes on no
inherited variable. The session directory must be private and hold only session files. A pairing deletes only the
session files of an earlier attempt, and refuses to start when anything else is present. Any difference keeps the bridge
stopped.

With these values the pinned bridge rejects every direct message, group message and status before it extracts text,
downloads media or queues an event. The runtime reads the bridge's output to detect its state. It writes none of that
output anywhere, because the bridge names chats in it. Runtime logs hold fixed event names and reason codes.

This module alone sends and forwards no message. A `run` bridge also loads the
[bridge gate](access-requests.md#bridge-gate) and has a process channel to the runtime; approved chats follow
[their own contract](access-requests.md).

## Recovery and Removal

- **Restart:** the bridge starts only after the core confirms `ready`, the same generation and the same bundle.
- **Core stopped:** the bridge ends within ten seconds.
- **Unlink:** the core invalidates grants and leaves `ready` first. The runtime then stops the bridge, deletes the
  session, with any staging file of an earlier marker write, writes the deletion through to the disk, and only then
  reports `unlinked`. It checks before each removal, here and before a pairing, that the answer it acts on is still
  fresh. A deletion that stops half-way reports nothing and is repeated. The pinned bridge cannot log a device out, so
  the phone keeps listing it. The page always tells the owner to remove the device on the phone.
- **Damaged state:** when the binding file or the link credential is unreadable, invalid or no longer the one the core
  loaded, WhatsApp closes. The core checks both files again before every answer to the runtime and to the owner, in
  every state, so damage during a pairing or a run counts too. It still runs otherwise and never replaces a file. The
  owner routes answer 503 `whatsapp_unavailable`. The runtime gets no valid answer, so the bridge stops. The core
  creates the link credential only while no binding is stored: a binding without its credential is damage. After damage,
  a pairing event or a new attempt needs a newly judged synchronization. To recover, restore `whatsapp.json` and
  `whatsapp-link.token` in `<data>/standalone` from one backup, or move both aside to start without a binding. Then
  restart AIRA and run `aira whatsapp prepare --apply`.

  A core that finds damage at its start has no link for the whole life of the process: the runtime gets no valid answer
  and its bridge stops. In the first ten seconds, while a bridge of the earlier process may still run, the core refuses
  every Hermes attachment with 409 `whatsapp_runtime_active`, unless the stored binding file is absent or reads as valid
  with a state other than `ready`. After those ten seconds it refuses none.

- **Remove:** touches only the paths and the Compose project in the host receipt. It leaves chats and settings intact.
- **Restore:** a backup holds the binding and the link credential, never the session. When a runtime reports
  another `session`, or none, for a linked binding, the core moves it to `unlinked` with `session_missing` and
  invalidates its grants.

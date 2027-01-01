# Guided Start

How `aira start` leads a first-time owner from a supported checkout to a verified WhatsApp reply. It adds no second
way to install, configure or approve anything: each step uses the command or the dashboard page that owns it.

Status: candidate. All evidence is synthetic. A guide that names the command says which release lacks it.

Contents:

1. [Start Rules](#start-rules)
2. [Start Steps](#start-steps)
3. [Terminal Behavior](#terminal-behavior)
4. [Start Results](#start-results)
5. [Synthetic Journey](#synthetic-journey)

## Start Rules

- **No State of Its Own.** Each run, and each step, computes the place from authoritative state: the installation as
  `aira status` observes it, the managed runtime as `aira whatsapp status` reports it, and [Setup
  Progress](site.md#setup-progress). The run starts at the earliest unfinished step. An interruption at any moment needs
  no cleanup, and a repeated run repeats no finished step.
- **Consent per Change.** Only two steps change the computer: the installation and the WhatsApp runtime. Each shows its
  plan first and changes nothing until the owner chooses it. The first highlighted choice of a plan never is the one
  that changes something. The plan says in one sentence whether AIRA updates itself, that a message sent during an
  update may stay unanswered, and the command that turns it off
  ([Standalone Automatic Updates](deployment.md#standalone-automatic-updates)). `--no-auto-update` leaves a new
  installation manual.
- **What Was Shown Is What Is Applied.** The installation plan binds the directory, the installation's identity, the
  image and both ports. The setup applies exactly these, and compares them under the deployment lock before it uses
  them. When one differs, also a port that setup would retry because another program took it, the command says that the
  plan changed, starts nothing and asks again with a new plan. A retried port is proposed in that plan and is saved only
  when the owner chooses it. `.env` lists under `AIRA_PICKED_PORTS` the ports that no owner chose with a flag. A later
  plan replaces such a saved port when it is taken. A port that the owner chose with `aira setup` stays, and a plan with
  it ends with `port_conflict` while it is taken. An unfinished installation whose service already runs is committed
  only when its container runs the planned image; otherwise the command ends with `repair_required` and prints the
  recreate command below. An image reference that setup would refuse is never printed: the command ends with
  `config_invalid` and a fixed text.
- **Every Doubt Under the Lock Refuses.** Under the deployment lock, before anything is written or started, the setup
  also proves the following for a reviewed plan. A refusal changes nothing.
  - The directory holds this standalone installation, or nothing but the lock. A deployment without a manifest is not
    an empty directory: the guide never adopts a host-managed installation and ends with `standalone_required`.
  - The ownership of the Compose project comes from a successful listing. A listing that fails or cannot be read ends
    the run with that error.
  - A stopped container is started only when its inspected image and port bindings are those of the plan. A different
    image or different bindings end with `repair_required`, and an inspection that fails ends with
    `docker_unreachable`. For different bindings the command prints the recreate command below.
- **An Answer Belongs to Its Installation.** After a question, and before it prints a sign-in link or confirms, the
  command observes again. When the installation or its current step changed, it drops the answer, says so and continues
  from what it now observes. A sign-in link and its dashboard address come from one installation.
- **Proof Before the Owner Credential.** The command sends no authenticated request before the strict observation has
  proved that the Compose project lists exactly this installation's file. Right before each request, the confirmation
  included, it proves again that the manifest is unchanged and that the same container still runs with the same
  ports, by the rule of `aira whatsapp`. An installation whose project runs another file, such as a copy, is refused
  with `standalone_required`, and the comparison under the deployment lock refuses it too. A direct `aira setup` on such
  a copy ends with `service_unverified` before any request or container change. The health checks inside an
  installation that the owner chose follow [`aira setup`](deployment.md#cli-results-and-commands).
- **Secrets Stay in the Dashboard.** The terminal never asks for, shows or stores a key, a pairing code, a phone number,
  a name or a message. The one exception is the sign-in link of [Owner Sign-In](deployment.md#owner-sign-in), under the
  rules of `aira login`.
- **No Sending.** The command never sends a message, calls a model or repeats a delivery. It only reads.
- **A Finished Installation Stays Finished.** With `state: complete` the command says so, names the dashboard and ends,
  also while a service is down; it then names `aira doctor`. A host-managed (legacy) installation is refused with
  `standalone_required` before any question and any request.
- **Progress Without a Service.** While AIRA does not run, the command reads the core's private record
  `<data>/standalone/setup.json`, only to learn that the setup is `complete`. The record counts only as the core writes
  it: owner-only, `schemaVersion` the number 1 and `at` an ISO date and time in UTC, seconds included, as the core's
  own schema reads it. Any other or unreadable record
  changes nothing: the installation is then the unfinished step. An installed service that runs and does not answer is
  `service_unavailable`, not an unfinished installation.

## Start Steps

| Step            | Done when                                                 | What the owner does                                                   |
| --------------- | --------------------------------------------------------- | --------------------------------------------------------------------- |
| Check Computer  | The checks of `aira setup` pass, read-only                | Nothing, or the remedy that the check names                           |
| Install AIRA    | The installation is `installed` and its service `running` | Reads the plan: directory, ports, image, disk. Chooses **Install**    |
| Choose a Model  | `milestones.model`                                        | Opens the model page, enters the model ID, key and prices, applies    |
| Link WhatsApp   | `milestones.whatsapp`, and the runtime can receive        | Reads the runtime's plan, chooses **Prepare**, scans in the dashboard |
| Approve a Chat  | `milestones.chat`                                         | Sends a private message from another phone and lets AIRA answer it    |
| Check the Reply | `milestones.reply` is `sent`, then `state` is `complete`  | Sends a new message, then says whether the reply arrived              |

- **Choose a Model** explains the choices before it opens the page: Anthropic, or a service with an OpenAI-compatible
  address. For each it says that messages go to that provider and that the provider bills them, and that the owner sets
  a spend limit with the provider, on the provider's own site. The model page takes the model ID, for an
  OpenAI-compatible service the API endpoint, then the key, and the token prices, then saves and applies. The command
  names them in that order, because a new endpoint clears the key. While the applied prices are empty and the provider
  reports no cost, the monthly cap counts a call as free, so the command names the prices before the apply. The command
  names these fields, and no control that the page does not have. It recommends the first, names no price and stores no
  choice.
- **Link WhatsApp** is done without the managed runtime when an attached Hermes profile is connected. With an attached
  but disconnected profile the command prepares nothing. It sends the owner to System, Service Health, where Hermes
  Route shows the complete `aira attach-hermes` commands. The runtime plan names the directory, the image, the bridge
  bundle, its revision and files, the download, the disk, the project and the network.
- **Approve a Chat** says that AIRA stays silent on the first message. With the managed runtime the owner approves the
  request under Chats, Requests, and approving sends nothing. An attached Hermes profile has no Requests page: the owner
  opens the new chat under Chats, goes to its Access tab, chooses a character and presses **Turn replies on**. Without
  a terminal, `next` is then `Chats > Access`.
- **Check the Reply** asks for a new message, and says that a message sent right after the approval is ignored, so the
  owner sends one more when no reply comes within a minute. It keeps three facts apart: a reply was generated, WhatsApp
  accepted it, and the owner saw it. Only the owner's own answer completes the setup, through the confirmation of Setup
  Progress. **No Reply Arrived** changes nothing and names `aira doctor` and the log command. `generated` without `sent`
  for two minutes shows the same help, and then asks the same question, because a route without delivery receipts never
  reports `sent`. The two minutes end only on a successful fresh reading, and they start again when a reading shows
  another state than `generated`. **No Reply Arrived** is highlighted first.
- While it waits, the command reads the state every two seconds. After ten minutes without a change it pauses. A model
  apply can restart the core, so a waiting command reports `service_unavailable` only after one minute of failed reads.

### Runtime States

While no reply exists yet, a managed runtime that cannot receive makes **Link WhatsApp** the unfinished step, also when
it was linked before and also during a wait. An earlier unfinished step does not show **Link WhatsApp** as done
either. The command then never sends the owner to WhatsApp. It reads the state as
`aira whatsapp status` reports it, and a failed read ends with that command's own code, never as "not prepared". A
report that says nothing about receiving, because the core's state or image is unknown, or a `ready` core does not say
whether it is online, is `service_unavailable`.

| Runtime State                            | What the Command Says                               | `next`                          |
| ---------------------------------------- | --------------------------------------------------- | ------------------------------- |
| No runtime, or an unfinished preparation | Shows the runtime plan                              | `aira whatsapp prepare --apply` |
| Container stopped                        | The runtime is stopped; shows the plan              | `aira whatsapp prepare --apply` |
| Image not the one that the core runs     | The runtime runs an older image; shows the plan     | `aira whatsapp prepare --apply` |
| Core state `absent`                      | Press **Check Again**, then **Show Code**, and scan | `System > Service Health`       |
| Core state `prepared`                    | Press **Show Code**, and scan                       | `System > Service Health`       |
| Waiting for a scan                       | Scan the code under System, Service Health          | `System > Service Health`       |
| `linked_unapproved`                      | Check the number there and press **Confirm**        | `System > Service Health`       |
| `expired`                                | The code expired; press **New Code**                | `System > Service Health`       |
| `failed`, `cancelled`, `unlinked`        | The attempt ended; press **New Code**               | `System > Service Health`       |
| `ready` and not online                   | Linked but not connected; check the bot phone       | `aira doctor`                   |

## Terminal Behavior

- The command asks one question at a time. **Up** and **Down** move, **Enter** chooses, **Esc** goes back to the
  previous question or, at the first question and while waiting, pauses. **Ctrl+C** pauses at any moment. Pausing prints
  how to resume and leaves everything as it is. During an installation or a preparation, an interruption follows the
  rules of that command.
- The highlight does not wrap around the list. Keys typed before a question appears are discarded.
  **Ctrl+Z** and **Ctrl+\\** do nothing while a question is open or the command waits.
- A terminal that closes pauses too: the command writes nothing more to it and exits 0. A terminal that closes during
  the final report changes neither the result nor the exit code.
- The command that resumes keeps an installation that was chosen with `--home` or `AIRA_HOME`: it is
  `aira start --home <directory>`, quoted for the shell and never broken over lines. Every other `aira` command that
  `aira start` tells the owner to run carries the same `--home`, also in `next`, in a warning and in a recovery text.
  No punctuation follows such a path.
- `SIGTERM` and `SIGHUP` pause too. `--open` and `--no-open` work as for `aira dashboard`. The command never passes the
  sign-in link to the browser opener. When a browser took the page, the command says on which desktop it was opened
  and prints the address, because the owner may look at another desktop.
- It works at 60 columns, and restores the terminal mode on every exit, also after a signal or an error.
- Before each question about a plan, one line says what comes next and that nothing changes until the owner chooses it.
- `--no-open` prints the sign-in link and opens nothing. Over SSH the command prints the tunnel command of `aira login`.
- Without a terminal on both input and output, or with `--json` or `--non-interactive`, the command asks and changes
  nothing. It reports the current step and the command or page that comes next.

### Styled Form

On a terminal that can show it, the command draws one connected thread. Everything else gets the plain form: the same
words, without color or moving lines. The styled form never says something that the plain form does not say, except
what a finished step chose.

- **Signs.** A rail on the left connects the steps. `✓` is done, `◆` is the current step, `○` waits, `▲` is a warning or
  unfinished work, and `✖` is an error. The head of a step also says its number in words. No state depends on color.
- **Finished Steps.** A finished step folds into one line that says what was chosen. Its plan, its questions and its
  sign-in link leave the screen. A step that is higher than the window, or a window that changed its width, keeps its
  lines.
- **Plans.** A plan stands in a frame with aligned labels. The frame has no right side, because a path or an address is
  never broken.
- **Long Work.** A download, a start and a wait show one moving line. An installation or a preparation ends it as done
  or as not finished.
- **Lines to Copy.** An address or a command that stands alone has no rail beside it.
- **Banner.** AIRA's name is drawn once, when the run starts on a computer without AIRA.
- **When.** Input, output and errors all go to one terminal of at least 60 columns, its locale is UTF-8, and `TERM` is
  neither `dumb` nor `linux`. `NO_COLOR` or `AIRA_PLAIN`, set to any value, selects the plain form; `AIRA_PLAIN` is
  for screen readers. `--json` and `--non-interactive` never use the styled form.

`aira setup`, `aira whatsapp` and `aira agents` use the same signs, frames and moving line under the same conditions.
There a question before a change has **Change Nothing** first. In the plain form they print and ask what they always
did.

## Start Results

The result follows [CLI Results and Commands](deployment.md#cli-results-and-commands) and adds `start`:

```json
{ "step": "whatsapp", "completed": ["computer", "install", "model"], "paused": true, "next": "aira start" }
```

`step` is `computer`, `install`, `model`, `whatsapp`, `chat`, `reply` or `complete`. A pause, a finished setup and a
report without a terminal exit 0. A blocked computer exits 3 with the code of the check that failed. A refused or failed
installation or preparation exits with that command's own code. A core that cannot be read is `service_unavailable` with
exit 1: it is never shown as an unfinished step. Every failed computer check exits 3, also a refused installation
directory. An attached but disconnected Hermes profile and **No Reply Arrived** are pauses, with `next` set to `System >
Service Health` or `aira doctor`. Without a terminal, `next` is the command or dashboard page of the current step.

Docker can run a container without its published ports after a start that failed on a taken port. Only a successful
inspection of the running container shows that a port is missing; a lookup that fails is `service_unavailable`. A
repeated setup cannot repair that container. The command then ends with `repair_required`, exit 4, and prints the one
Docker command that recreates it from the installation's own files; the data stays. A setup that leaves such a container
keeps its own code, and the command prints the same remedy. The recreate command was tried on Docker 29.1.3 with a
stand-in container, not with AIRA's image: after a start on a taken port the next start ran without its ports, and the
command restored both.

## Synthetic Journey

`bun run test:journey` creates a disposable installation in a private directory with its own ports and project, and
removes only what it created. It runs no Docker command, cleanup included, before a local engine is pinned, and removes
an image only after it tried to build that image there. It drives the real CLI through a pseudo-terminal and the real
dashboard in a browser. The model provider, the WhatsApp transport and the sender's phone are simulated, and no request
leaves the host. So the command line alone, under test, takes the bridge files and packages from a local copy
(`AIRA_BRIDGE_FIXTURE`) with a fake WhatsApp library in it, and installs an image built from the checkout instead of
pulling a release. Docker, both containers, the core, the runtime, the pinned bridge and the dashboard are real. The
journey is not part of `bun run test`, and CI does not run it: it needs the local bridge copy and the base image.

Every Docker call of the journey and of its CLI runs goes to one local daemon, resolved once and reached over a Unix
socket. The base image must already be on that daemon. A list or a log that cannot be read fails the journey; it is
never read as empty. When something is left, the journey keeps its directory and names what is left.

It passes only when the first message stays unanswered, one approval leaves exactly one active chat, the sender's, a
message sent as the terminal instructs gets exactly one reply, a restart repeats nothing, and a neighboring installation
has not changed. It also covers Esc and resume at every step, a missing Docker, an occupied port, a failed apply, an
expired code, a declined request and a failed delivery. A passing journey says nothing about real WhatsApp delivery, and
its output says so.

# Guided Start

How `aira start` leads a first-time owner from a supported checkout to a verified WhatsApp reply. It adds no second
way to install, configure or approve anything: each step uses the command or the dashboard page that owns it.

Status: candidate. All evidence is synthetic. No guide names the command before a release contains it.

Contents:

1. [Start Rules](#start-rules)
2. [Start Steps](#start-steps)
3. [Terminal Behavior](#terminal-behavior)
4. [Start Results](#start-results)
5. [Synthetic Journey](#synthetic-journey)

## Start Rules

- **No state of its own.** Each run, and each step, computes the place from authoritative state: the installation as
  `aira status` observes it, the managed runtime as `aira whatsapp status` reports it, and
  [Setup Progress](site.md#setup-progress). The run starts at the earliest unfinished step. An interruption at any moment
  needs no cleanup, and a repeated run repeats no finished step.
- **Consent per change.** Only two steps change the computer: the installation and the WhatsApp runtime. Each shows its
  plan first and changes nothing until the owner chooses it. The first highlighted choice of a plan never is the one that
  changes something. Starting is no consent to updates, and the plan says that AIRA does not update itself.
- **Secrets stay in the dashboard.** The terminal never asks for, shows or stores a key, a pairing code, a phone number, a
  name or a message. The one exception is the sign-in link of [Owner Sign-In](deployment.md#owner-sign-in), under the
  rules of `aira login`.
- **No sending.** The command never sends a message, calls a model or repeats a delivery. It only reads.
- **A finished installation stays finished.** With `state: complete` the command says so, names the dashboard and ends,
  also while a service is down; it then names `aira doctor`. A host-managed (legacy) installation is refused with
  `standalone_required` before any question.
- **Progress without a service.** While AIRA does not run, the command reads the core's private record
  `<data>/standalone/setup.json`, only to learn that the setup is `complete`. Any other or unreadable record changes
  nothing: the installation is then the unfinished step. An installed service that runs and does not answer is
  `service_unavailable`, not an unfinished installation.

## Start Steps

| Step            | Done when                                                 | What the owner does                                                    |
| --------------- | --------------------------------------------------------- | ---------------------------------------------------------------------- |
| Check Computer  | The checks of `aira setup` pass, read-only                | Nothing, or the remedy that the check names                            |
| Install AIRA    | The installation is `installed` and its service `running` | Reads the plan: directory, ports, image, disk. Chooses **Install**     |
| Choose a Model  | `milestones.model`                                        | Opens the model page from the sign-in link, enters the key, applies    |
| Link WhatsApp   | `milestones.whatsapp`                                     | Reads the runtime's plan, chooses **Prepare**, scans in the dashboard  |
| Approve a Chat  | `milestones.chat`                                         | Sends a private message from another phone, approves it under Requests |
| Check the Reply | `milestones.reply` is `sent`, then `state` is `complete`  | Sends a new message, then says whether the reply arrived               |

- **Choose a Model** explains the choices before it opens the page: Anthropic, or a service with an
  OpenAI-compatible address. For each it says that messages go to that provider and that the provider bills them, and
  that the owner sets a spend limit with the provider, on the provider's own site. The model page takes the key, saves
  and applies: the command names no control that the page does not have. It recommends the first, names no price and
  stores no choice.
- **Link WhatsApp** is done without the managed runtime when an attached Hermes profile is connected. With an attached
  but disconnected profile the command prepares nothing and names `aira attach-hermes`.
- **Approve a Chat** says that AIRA stays silent on the first message and that approving sends nothing.
- **Check the Reply** keeps three facts apart: a reply was generated, WhatsApp accepted it, and the owner saw it. Only
  the owner's own answer completes the setup, through the confirmation of Setup Progress. **No Reply Arrived** changes
  nothing and names `aira doctor` and the log command. `generated` without `sent` for two minutes shows the same help,
  and then asks the same question, because a route without delivery receipts never reports `sent`. **No Reply Arrived**
  is highlighted first.
- While it waits, the command reads the state every two seconds. After ten minutes without a change it pauses. A model
  apply can restart the core, so a waiting command reports `service_unavailable` only after one minute of failed reads.

## Terminal Behavior

- The command asks one question at a time. **Up** and **Down** move, **Enter** chooses, **Esc** goes back to the previous
  question or, at the first question and while waiting, pauses. **Ctrl+C** pauses at any moment. Pausing prints how to
  resume and leaves everything as it is. During an installation or a preparation, an interruption follows the rules of
  that command.
- The highlight does not wrap around the list. Keys typed before a question appears are discarded.
  **Ctrl+Z** does nothing while a question is open or the command waits.
- `SIGTERM` and `SIGHUP` pause too. `--open` and `--no-open` work as for `aira dashboard`. The command never passes the
  sign-in link to the browser opener.
- It uses the terminal's own colors, marks the highlighted choice with a character and not by color alone, honors
  `NO_COLOR`, works at 60 columns, and restores the terminal mode on every exit, also after a signal or an error.
- `--no-open` prints the sign-in link and opens nothing. Over SSH the command prints the tunnel command of `aira login`.
- Without a terminal on both input and output, or with `--json` or `--non-interactive`, the command asks and changes
  nothing. It reports the current step and the command or page that comes next.

## Start Results

The result follows [CLI Results and Commands](deployment.md#cli-results-and-commands) and adds `start`:

```json
{ "step": "whatsapp", "completed": ["computer", "install", "model"], "paused": true, "next": "aira start" }
```

`step` is `computer`, `install`, `model`, `whatsapp`, `chat`, `reply` or `complete`. A pause, a finished setup and a
report without a terminal exit 0. A blocked computer exits 3 with the code of the check that failed. A refused or
failed installation or preparation exits with that command's own code. A core that cannot be read is
`service_unavailable` with exit 1: it is never shown as an unfinished step. Every failed computer check exits 3, also
a refused installation directory. An attached but disconnected Hermes profile and **No Reply Arrived** are pauses, with
`next` set to `aira attach-hermes` or `aira doctor`. Without a terminal, `next` is the command or dashboard page of the
current step.

## Synthetic Journey

`bun run test:journey` creates a disposable installation in a private directory with its own ports and project, and
removes only what it created. It drives the real CLI through a pseudo-terminal and the real dashboard in a browser. The
model provider, the WhatsApp transport and the sender's phone are simulated, and no request leaves the host. So the
command line alone, under test, takes the bridge files and packages from a local copy (`AIRA_BRIDGE_FIXTURE`) with a
fake WhatsApp library in it, and installs an image built from the checkout instead of pulling a release. Docker, both
containers, the core, the runtime, the pinned bridge and the dashboard are real. The journey is not part of
`bun run test`.

It passes only when the first message stays unanswered, one approval opens one chat, the second message gets exactly one
reply, a restart repeats nothing, and a neighboring installation has not changed. It also covers Esc and resume at every
step, a missing Docker, an occupied port, a failed apply, an expired code, a declined request and a failed delivery. A
passing journey says nothing about real WhatsApp delivery, and its output says so.

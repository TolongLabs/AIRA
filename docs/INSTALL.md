# Install and Operate Standalone AIRA

Standalone AIRA opens the private owner dashboard before a model or messaging account is connected. It does not
migrate an existing legacy installation. See [legacy host installation](trd/deployment.md#install) for a
host-managed installation.

## Supported Host

- Linux amd64 with systemd; tested on Ubuntu 24.04.
- Git, Python 3.10 or later (standard library), local rootful Docker Engine and Compose v2 or later.
- An ordinary non-root owner with Docker access, at least 2 GiB of free disk space and Docker enabled at boot.
- For [automatic updates](#automatic-updates) (not in v1.11.0 or earlier): a systemd user manager with lingering.

The CLI does not install packages, invoke `sudo`, join groups or edit shell startup files. Node.js and Bun are not
needed on the installation host. No model key, Hermes or registry login is needed for setup. See the
[compatibility evidence](#compatibility-evidence) for native arm64 verification and unverified environments.

## Install and Open the Dashboard

```sh
git clone --branch v1.11.0 https://github.com/TolongLabs/AIRA.git
cd AIRA
./aira setup
```

1. Setup pulls `ghcr.io/tolonglabs/aira:stable`, verifies the service and prints the actual dashboard URL. A usable
   local desktop opens it; `--no-open` prints without opening. Opener failure does not stop the installed service.
2. On an SSH host, run `./aira dashboard`. It prints a forwarding command like this one, where `9890` is the real
   site port and can differ:

   ```text
   ssh -N -o ExitOnForwardFailure=yes -L 9890:127.0.0.1:9890 <user>@<host>
   ```

   Copy the printed command and put your own login in place of `<user>@<host>`, brackets included. Run it on your laptop
   and keep it open. Then open `http://127.0.0.1:9890/overview` on the laptop, not the printed URL: that one names the
   port on the host. If port 9890 is busy on your laptop, change the first port in the command and use the same port in
   the URL.

3. On the installation host, run `./aira dashboard --show-token` in an interactive owner terminal. Paste the token into
   the dashboard sign-in bar and select **Sign in**. JSON and non-interactive modes never print the token. Never
   put it in a URL, command argument or support log.

`./aira login` replaces steps 2 and 3. It needs a core of v1.9.0 or later: a newer launcher alone cannot sign in to the
v1.8.0 dashboard. Run it in an interactive owner terminal, including an authorized SSH session with a TTY. On an SSH
host it first prints the tunnel command: run that on your laptop and keep it open. Then open the sign-in link. The link
holds your owner token in its fragment, which the browser never sends and the dashboard removes at once. Do not share
it. If the tunnel port is busy on your laptop, change the first port number in the tunnel and the port in the link.
`aira login --new` replaces the owner token, and every signed-in browser must sign in again.

The CLI also installs `~/.local/bin/aira` and a private versioned runtime in `~/.local/share/aira/cli/`. Use that
launcher, or continue using `./aira` from the checkout. If the launcher is not on `PATH`, setup prints its path.
The commands below assume `aira` is available; substitute the printed path or `./aira` if necessary.

## Which Version You Have

These commands install the v1.11.0 launcher. The guide inside a tag is frozen, and this page is the corrected one. It
can also describe commands your release lacks.

**Coming from v1.8.0:** `start`, `whatsapp`, `login`, `pack`, `agents`, `update notices` and `attach-web-photos` are new
in v1.9.0. They need both the launcher and the core of v1.9.0, so do both updates below: the core first, then the
launcher.

- **Launcher and guide:** they come from the tag you cloned. Run `git describe --tags` in that checkout.
  `aira --version` prints the launcher's own version number, not the release tag.
- **Core:** a fresh setup and `aira update` pull `stable`, which points to the most recently promoted release. It can
  differ from both your checkout and the latest published release.
- **Core update:** `aira update` changes the core only. The installed launcher stays as it was.
  [Automatic updates](#automatic-updates) also move only the core.
- **Launcher update:** clone the newer tag into a new folder and run `./aira setup` there. Replace `vX.Y.Z` with
  the release tag. Setup keeps the installed image, ports and data, and does not attach, update or restart Hermes.
  It does start a stopped AIRA service.

```sh
git clone --branch vX.Y.Z https://github.com/TolongLabs/AIRA.git AIRA-vX.Y.Z
cd AIRA-vX.Y.Z
./aira setup
```

## Guided Start

`aira start` leads you from a supported host to a WhatsApp reply that you have seen. It uses the same steps as the rest
of this guide. Like `setup`, it turns [automatic updates](#automatic-updates) on for a new installation (not in v1.11.0
or earlier). Before the first installation, run it from the checkout:

```sh
./aira start
```

1. **Check Computer** and **Install AIRA:** read the plan, then choose **Install**.
2. **Choose a Model:** in the dashboard, choose the provider and enter the model ID, then the **API endpoint** for an
   OpenAI-compatible service, then the key. A later change of the endpoint clears the key. Enter the model's token
   prices too, and only then save and apply: AIRA's own [monthly cap](trd/models.md#spend) counts a call as free while
   the applied prices are empty and the provider reports no cost. Your provider bills you, so also set a spend limit on
   the provider's own site.
3. **Link WhatsApp:** read the plan, choose **Prepare**, then scan the code in the dashboard. See
   [Link a WhatsApp Number](#link-a-whatsapp-number).
4. **Approve a Chat:** message the linked number from another phone. AIRA stays silent. Then [approve the
   request](#approve-people-and-groups). With an attached Hermes profile there is no Requests page: open the new chat
   under **Chats**, go to **Access**, choose a character and press **Turn replies on**.
5. **Check the Reply:** send a new message, then say whether the reply arrived. Only your answer completes the setup.

Only the installation and the WhatsApp runtime change the computer, and neither starts before you choose it. **Esc**
goes back from a plan that you have to confirm. Everywhere else it pauses, as at the question about the reply and while
the command waits. **Ctrl+C** pauses. During an installation or a preparation, it interrupts
that command, which is safe to repeat. Run `aira start` again to continue at the first unfinished step. The terminal
never asks for a key, a pairing code or a phone number. For a screen reader, start it as `AIRA_PLAIN=1 ./aira start`:
it then prints plain lines without signs or moving text. The [guided start contract](trd/guided-start.md) has the full
rules.

## Installation and State

The default install folder is `~/aira/`. If that is a source checkout, the default falls back to
`~/.local/share/aira/install/`. Select another install with `--home PATH` or `AIRA_HOME`; an explicit `--home`
takes precedence. Otherwise the CLI uses its private locator and default candidates. Ambiguity requires an explicit
selection. Read-only discovery never creates a new installation.

| Location in the install     | Purpose                                                               |
| --------------------------- | --------------------------------------------------------------------- |
| `install.json`              | Install identity, management channel, verified image and actual ports |
| `compose.yml`, `config.yml` | Compose service and read-only core configuration                      |
| `.env`                      | Private deployment inputs (mode 600)                                  |
| `data/`                     | Owner-written database, packs, files and verified backups             |
| `data/standalone/`          | Private owner/gateway credentials, model revisions and route state    |

Both published listeners bind to loopback, prefer site 9890 and core 9881, and select other free ports when needed.
Use `aira dashboard` to discover the actual mapping. Setup retries an automatic bind race; an explicit
`--site-port` or `--core-port` conflict fails. Successful setup and update keep the assigned ports. The container
runs as the installing user's UID and GID, and `restart: unless-stopped` lets it resume with Docker after boot.
An intentionally stopped container remains stopped, including after reboot. `aira setup` explicitly resumes it;
`status`, `dashboard` and `doctor` do not start it.

## Configure a Model

The Overview separates service, configuration, Hermes and chatbot state. A new service is running with `setup_required`
configuration and an inactive chatbot. In **Host Settings**, choose a main API model, enter its credential, save a
revision and apply it. The saved revision is distinct from the applied revision until the
core restarts and verifies it. A confirmed activation failure preserves the previous applied revision. A timeout means
the CLI could not confirm completion; the restart can still finish. Run `aira config get` to read the actual applied
revision before retrying. Do not assume a timeout rolled back the revision.

The fictional Example pack is available in Character Studio. A global assignment is supported; real packs belong
only on the private data volume. Connect Hermes only after choosing the desired settings.

The same typed config actions are available from the host:

```sh
aira config get
aira config set-model --role main --provider openai-compatible --model MODEL_ID \
  --base-url PROVIDER_BASE_URL --prompt-key
aira config activate
aira config set-character --level global --pack example
```

Replace `MODEL_ID` and `PROVIDER_BASE_URL` with your provider's values. The supported roles are `main` and
`fallback` for `anthropic` and `openai-compatible`. The optional `media` role uses Gemini only on cores
that advertise it. Configure it in **Host Settings** or with
`aira config set-model --role media --provider gemini --model MODEL_ID --prompt-key`, then apply the revision.
This configures the media model; inbound media also requires the explicit candidate attachment below.
Automatic social link media reading remains unavailable.
Use `--prompt-key` or `--key-stdin`, never an
API key argument. Before you activate, set `--input-price`, `--output-price` and `--cached-price` in US dollars per
million tokens. They start at zero, and the monthly cap then misses each call whose cost the provider does not report.
`--expected-revision` refuses a stale write. See [typed configuration commands](trd/deployment.md#typed-configuration-and-diagnostics-commands)
for additional flags. Setup and activation do not contact a paid model as a health probe; configure a real provider
only when ready to use one.

## Link a WhatsApp Number

AIRA can run its own WhatsApp connection, without a Hermes installation. Use a **spare number** that you can keep for
AIRA, not your own. An installation uses either this runtime or [your own Hermes profile](#attach-hermes-deliberately),
never both.

> **WhatsApp Can Restrict Automated Accounts.** You can lose the number, so use one that you can do without. Tested on
> real WhatsApp with one account, one person and one group, text only: pairing, approval, a reply, revoke and a group
> mention.

1. Read the plan. It changes nothing in the installation:

   ```sh
   aira whatsapp prepare --dry-run
   ```

2. Prepare the runtime and confirm. It needs 1 GiB of free disk space, downloads the pinned bridge from GitHub and
   checks each file:

   ```sh
   aira whatsapp prepare --apply
   ```

3. In the dashboard, open **System → Service Health** and choose **Show Code**. If the button is missing, choose
   **Check Again**.
4. On the phone with the spare number, open WhatsApp's linked devices and scan the code. If it expires, choose
   **New Code**.
5. If this number was linked here before, first open **Chats → Requests → Approved Chats** and revoke each approval
   that you no longer want. After a logout on the phone, they serve again as soon as you confirm the same number.
6. Compare the number that the dashboard shows with the spare number, then choose **Confirm**. Linking approves nobody
   new.

`aira whatsapp status` shows the runtime without a code or number. `aira update` moves the runtime to the new image. If
only that move fails, the update stays, and `aira whatsapp prepare --apply` completes it.

`aira whatsapp remove --apply` stops the runtime and deletes its WhatsApp session. Chats and settings stay. It cannot
log the device out of WhatsApp: also remove it under **Linked devices** on the phone. Removing the runtime does not
move its chats to Hermes: a chat that was once approved here gets no answer through a Hermes profile that you attach to
this installation later.

A backup never holds the session. After a restore, or on another computer, pair again. The earlier approvals
usually end, and you approve those chats again. A backup from after a logout on the phone can keep them, so check
**Approved Chats** before you confirm the number.

### Approve People and Groups

An unknown person or group gets no answer. A private message makes a request under **Chats → Requests**. A group makes
one when AIRA is added to it, or when a member mentions AIRA. Other group messages make none. There are at most 100 open
requests and 30 new ones an hour.

- **Approve DM** opens one private chat with the character that you choose. **Approve Mentions** opens one group, where
  AIRA answers only a message that mentions it. Approving a group approves none of its members privately.
- **Decline** ignores the chat for 24 hours. **Block** lasts until **Unblock**, which approves nothing. **Revoke** ends
  an approval. One reply that was already on its way can still arrive.
- Approving sends nothing. Ask for a **new message** afterwards: AIRA ignores what was sent before the approval, and
  for a few seconds after it. When no reply comes within a minute, ask for one more.

These chats are text only. Photos, documents, stickers, voice messages, reactions, reminders and
[Agents](#agents) are not available in them. A request expires after seven days. A first message can occasionally be
lost; the person then has to write again.

### WhatsApp Problems

| Code or Sign                           | What To Do                                                                                                                                                                                                                                                                                                                         |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `standalone_required`                  | Run `aira status` and check the folder: it has to be your own standalone installation, not a copy and not a host-managed one. To prepare the runtime, AIRA must be running. When the message names credentials, run `aira doctor`, or restore the private state from a backup if it says so.                                       |
| `image_unsupported`                    | The core has no WhatsApp runtime. Run `aira update`.                                                                                                                                                                                                                                                                               |
| `hermes_route_active`                  | A Hermes profile is attached. This installation already uses that route.                                                                                                                                                                                                                                                           |
| `whatsapp_runtime_active`              | Run `aira whatsapp remove --apply` before you attach Hermes.                                                                                                                                                                                                                                                                       |
| `whatsapp_state_conflict`              | Follow the printed recovery. After a change, repeat the command. A damaged record has to come from a backup.                                                                                                                                                                                                                       |
| `artifact_unavailable`                 | A download failed. Wait, then run `prepare` again.                                                                                                                                                                                                                                                                                 |
| `artifact_invalid`                     | A downloaded file or a package is not the expected one, and AIRA did not use it. Your session is untouched, so delete nothing. Run `prepare` again later. If it fails again, report it with the printed operation number. Remove the runtime only when the printed recovery says so: that deletes the session, and you pair again. |
| Approval fails with `clock_unverified` | Ask for any new message, then approve again. When it keeps failing, check the clock of the computer.                                                                                                                                                                                                                               |
| Linked but not online                  | Check that the phone is online, then run `aira doctor`.                                                                                                                                                                                                                                                                            |

## Attach Hermes Deliberately

This is the route for a Hermes gateway that you already operate. The [managed runtime](#link-a-whatsapp-number) needs
none.

Standalone attachment supports the stock public **Hermes v0.23.4** source at the exact
[pinned revision](https://github.com/NousResearch/hermes-agent/tree/8fc0374447313e276f6b9a2764bfc750190c966a).
Use the [upstream release](https://github.com/NousResearch/hermes-agent/releases/tag/v0.23.4) for its installation
instructions. Attachment does not install Hermes, pair an account or change group admission rules. Use an independent
selected profile that you already operate; a multiplexed or unfamiliar source/profile is refused. Do not downgrade
or overwrite a working legacy Hermes installation to satisfy this pin.

1. Check the selected profile without changing it:

   ```sh
   aira attach-hermes --profile default --dry-run
   ```

2. Review the result. If this is the intended profile, apply the reviewed adapter and confirm the prompt:

   ```sh
   aira attach-hermes --profile default --apply
   ```

3. Run `aira doctor` and check the dashboard. If the chosen independent gateway was stopped, it stays stopped;
   start it only when ready with `hermes -p default gateway start`. Apply checks a running
   gateway and restarts it only when the attachment changes. Replace `default` in all commands with the same named
   profile if appropriate.

For an alternate source tree or Hermes home, specify `--hermes-dir PATH` and `--hermes-home PATH` on both dry-run
and apply. The ordinary defaults use `~/.hermes/hermes-agent` and `~/.hermes`. A deliberate unattended apply needs
both `--apply` and `--yes`; dry-run does not modify the selected profile. Apply can refuse the
plan before it makes changes. If the attachment itself fails, a verified recovery reports `attach_failed`, and an
incomplete one reports `rollback_failed`. Keep every backup and follow the printed recovery instructions. See the
[attachment contract](trd/deployment.md#hermes-attachment-transaction).

The supported standalone messaging baseline remains ordinary admitted WhatsApp text in DMs and groups, retaining
Hermes admission rules. The existing legacy integration is unchanged. The following candidate work is separate
from the supported messaging baseline.

## Agents

Agents MCP sends you a WhatsApp message when a coding agent finishes or needs an answer, and you reply from your
phone. Coding agents run on other computers, so these commands give your install a permanent HTTPS address and turn the
feature on. Only the Agents MCP routes answer at that address. The dashboard and the gateway stay private. The
[Agents MCP contract](trd/agents.md#guided-setup) has the full rules.

### Before You Start With Agents

- A standalone install with your own **Hermes v0.23.4** gateway, attached with typed v2. The managed WhatsApp runtime
  cannot carry agents, and all three commands refuse it.
- The web-photo files. They may stay revoked. `aira update` refuses while photos are active.
- Character packs that have `agents` lines.
- One address: **Tailscale Funnel** (a free Tailscale account with admin rights; only you can read the messages in
  transit), or **your own** HTTPS proxy (whoever runs the proxy can read them).

### Set Up Agents

1. Stop the gateway, then attach:

   ```sh
   hermes -p default gateway stop
   aira attach-hermes --profile default --protocol v2 --apply
   aira attach-web-photos --apply --yes
   ```

2. Check the plan. It creates nothing:

   ```sh
   aira agents setup --dry-run
   ```

3. For Funnel, do the two admin console steps that the plan prints: enable HTTPS certificates, and add the tag policy.
4. Run setup. Confirm the plan, open the printed Tailscale link in your browser and confirm the account by name:

   ```sh
   aira agents setup
   ```

5. When setup asks, start the gateway in another terminal with `hermes -p default gateway start`. Setup then tests the
   public address. A new address can take a few minutes.
6. Send `/dev` to AIRA in your own WhatsApp DM.
7. In the dashboard, open **Automations → Agents** and approve that request.
8. Send `/dev` again. Run the commands it returns on the computer where your agent works, approve in the browser, send
   AIRA the code it shows, then choose **Finish**.

Without a terminal, pass `--non-interactive --address funnel --yes`. A Tailscale sign-in is then an error.

For your own address, run `aira agents setup --address own --public-url https://agents.example.org`. Point your proxy at
`http://127.0.0.1:9884` on this host (`--port` changes it). The proxy must keep the host name, refuse or redirect plain
HTTP, and **replace** the `x-forwarded-for` header with the client address. `--client-ip-header` names another header.

Each person sees only their own sessions. AIRA cannot start a session or wake an idle one.

### Check and Remove Agents

```sh
aira agents status
hermes -p default gateway stop
aira agents remove
```

`remove` closes the address, signs every connected session out and takes the adapter out of Hermes. It keeps your
allowed people and chats. It deletes only what setup made and names anything else that it leaves. Then delete the
signed-out `aira-agents-...` device in the Tailscale admin console, and start the gateway again. To change the address,
remove and set up again. Everyone must then sign in again.

### Agents Problems

| Code or Sign                     | What To Do                                                                           |
| -------------------------------- | ------------------------------------------------------------------------------------ |
| `agents_transport_unsupported`   | Use your own Hermes v0.23.4 gateway with a typed v2 attachment.                      |
| `agents_photo_files_missing`     | With the gateway stopped, run `aira attach-web-photos --apply --yes`.                |
| `pack_lines_missing`             | Add `agents` lines to the named packs.                                               |
| `agents_not_ready`               | Run setup again, and start the gateway when it asks.                                 |
| `agents_funnel_not_granted`      | Add the tag policy from the plan and enable HTTPS certificates.                      |
| `agents_public_check_failed`     | Check the address, its proxy rules and its certificate, then run setup again.        |
| `agents_rollback_failed`, exit 5 | Fix what the message names, stop the gateway, then run `aira agents remove`.         |
| `agents_not_owned`               | This home did not set agents up. Run the command on the home that the message names. |
| `agents_attached`                | Run `aira agents remove` before you change the attachment.                           |
| `aira update` refuses            | Stop the gateway and run `aira attach-web-photos --disable --apply --yes`.           |

With agents installed, `attach-web-photos --disable` still works. Photos cannot be turned on again until you run
`aira agents remove`.

## Compatibility Evidence

The verified foundation adds opt-in, synthetic-only compatibility evidence. It does not establish real account
pairing or live delivery. The supported messaging baseline is unchanged:
[#402](https://github.com/TolongLabs/AIRA/issues/402) was closed on 26 Nov 2026 without a live test.

| Area                   | Evidence and Boundary                                                                                                                                                                        |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Native Linux           | Local rootful amd64 and arm64 install, update, rollback, restore and image publication tested on native CI runners. Arm64 is a verified host/image candidate, not a broader messaging claim. |
| Stock Hermes           | Synthetic admission, identity, attach and native text dispatch against exact v0.23.2, v0.23.3 and v0.23.4; unknown or modified source refused.                                               |
| Typed text and reports | Explicit v2 text and receipt-backed generated Markdown/PDF document delivery tested with a loopback fake bridge on all three pins. No real account or live send.                             |
| Direct inbound media   | Explicit candidate route for PNG/JPEG, Ogg/MPEG audio or voice, MP4 and PDF, one bounded direct cache file and applied Gemini role. No live message or provider call.                        |
| Core-owned reminders   | Explicit scheduler generation, self-reminders, native lifecycle polling and one-time claim/ack. No host cron or live delivery claim.                                                         |
| Other transport        | Arbitrary outbound files/media; quoted or remote media; sticker and reaction delivery; location and polls remain unavailable.                                                                |
| Host environment       | Remote Docker refuses. Rootless, Docker Desktop, WSL2, macOS and other OS/CPU rows remain unsupported. The isolated X11 desktop result below is not an actual owner-desktop claim.           |

See [exact text versions](https://github.com/TolongLabs/AIRA/pull/413),
[native image checks](https://github.com/TolongLabs/AIRA/pull/416),
[typed text](https://github.com/TolongLabs/AIRA/pull/418) and
[portable report document checks](https://github.com/TolongLabs/AIRA/pull/420) for evidence.

Typed transport is not the default. Its explicit candidate attachment requires the selected independent profile
to be stopped for a state change. Only the generated report can be delivered as a document; arbitrary paths,
other media, and legacy `MEDIA:` directives are not accepted. Stock Hermes may render reactions, polls or
contacts as ordinary text summaries; this is not structured capability support. For the precise capability and rollback rules,
see the [typed attachment contract](trd/deployment.md#hermes-attachment-transaction).

The direct-media candidate is separately selected with
`aira attach-hermes --profile default --protocol v2 --capabilities text,document,receive-image,receive-audio,receive-video,receive-pdf --dry-run`.
Only apply after the selected independent profile is stopped and the dry-run is verified. It uses the
[bounded direct-media contract](trd/media-pipelines.md#standalone-direct-media) and requires the
applied optional Gemini role. This is synthetic evidence, not an expansion of the supported baseline.

Append `,scheduler` to the direct-media capability list to select the separate core-owned self-reminder candidate.
It may run with an applied main model without a media key; it uses the selected native adapter, not host cron.
Reminders bind to their exact route/profile; reattachment to another route leaves old reminders dormant.
See the [standalone reminder contract](trd/system.md#standalone-reminders).

Host owner service, direct owner sends, file browsing and the subscription runner remain legacy-only. Library,
lesson and market integrations, MCP, research jobs and arbitrary scheduled routines are not enabled in standalone.
Additional media and other routines need independently negotiated capability, configuration and
delivery authority before they can be enabled. See the [inbound media evaluation](trd/media-pipelines.md#standalone-inbound-media-evaluation)
and [integration decisions](trd/site.md#portable-integration-decisions). Unsupported owner routes refuse rather
than contacting the host.

On an isolated X11 virtual display, the real XDG default-handler dispatch opened an actual Chromium window at
the mapped dashboard URL, without waiting on the browser's output pipes. Synthetic owner sign-in succeeded
on a fresh v1.7.0 native amd64 container. This tests the candidate CLI opener in a disposable desktop and
browser profile, not the unconfigured host owner's visible default browser. Actual rootless acceptance and
other desktop environments remain unverified.

Live verification remains pending until a separate isolated WhatsApp account and approved recipient are available.
No existing production account is used for acceptance.

## Diagnose and Recover

```sh
aira status
aira doctor
aira logs --component setup --lines 20
aira logs --component core --lines 50
```

Doctor checks the actual installation, private owned files, Docker state, mappings, image, service health,
authenticated owner health, configuration, persistence and the verified Hermes route. Missing models or optional
integrations are tasks/warnings rather than a ready chatbot. Logs read bounded redacted events; use `--follow` for
streaming. Setup, CLI and update events are in `$XDG_STATE_HOME/aira/operations.jsonl` (fallback
`~/.local/state/aira/operations.jsonl`, mode 600), with a 2 MiB file limit and four rotations. Core container logs
use the bounded Docker log driver (10 MiB times three files). Do not copy raw credentials or chat content into reports.

| Reason                                                | Recovery                                                                                  |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `docker_missing`, `docker_permission`                 | Install or enable Docker access, then retry `aira setup`.                                 |
| `disk_full`, `path_unwritable`                        | Free disk or choose an owned writable path.                                               |
| `port_conflict`, `deploy_locked`, `install_ambiguous` | Free the explicit port, wait for the lock or select `--home`.                             |
| `operation_interrupted`, `image_pull_failed`          | Keep staged files and data; run `aira setup` again.                                       |
| `health_timeout`, `owner_auth_failed`                 | Run `aira doctor` and inspect bounded logs; never rotate keys implicitly.                 |
| `persistence_degraded`                                | Service may be running; ask the administrator to enable Docker at boot, then rerun setup. |
| `hermes_unsupported`, `attach_failed`                 | Review selected source/profile and dry-run again; do not replace unrelated files.         |

For automation, `--json --non-interactive` returns a single versioned object with operation ID, outcome, independent
state fields, checks, warnings, actual dashboard mapping and an error code/recovery when applicable. `logs --json
--follow` streams one event per line instead. Exit classes: 0 success (including expected keyless or stopped status),
1 operational failure, 2 invalid arguments, 3 prerequisite/unsupported host, 4 conflict/refused and 5 rollback failed.
The [CLI result contract](trd/deployment.md#cli-results-and-commands) defines these fields.

## Update, Roll Back and Restore

```sh
aira doctor
aira update --json
```

A standalone stable installation can update itself; see [Automatic Updates](#automatic-updates). `aira update` is the
manual way. It takes `stable` without the release check of automatic updates. Update pins the previous and candidate
images, waits for idle, verifies a private backup and changes only the image selection. It
checks service/owner health, the actual ports and a deterministic isolated turn before accepting the new image.
It does not send a real message or contact a real model. Legacy and CI-managed installations keep their existing
deployment channel; `aira update` does not override it.

- `update_rolled_back` (exit 1): the previous image was restored and verified, with current data and the same ports.
  Inspect `aira logs --component update` and `aira doctor`. After you fix the cause, retry `aira update --json` and save
  the `backupId` from the successful retry.
- `rollback_failed` (exit 5): keep any backup, the pinned images and the `update.json` journal. Inspect the error and
  logs. Once the reported cause is resolved, run `aira update --json`, which first recovers the unfinished transaction.
  Do not delete the journal or restore old data over later writes to force a retry.

Save the `backupId` that a successful `aira update --json` prints; the plain output omits it, and a second run does not
repeat it. If the image was already current, no backup was made and there is no `backupId`. Use the saved ID to verify a
separate restored copy. The destination must be new, private and outside the live installation. Its parent folder must
exist and belong to the installation owner:

```sh
aira restore --backup-id BACKUP_ID --destination "$HOME/aira-recovery-copy"
```

Replace `BACKUP_ID` with the reported identifier. Restore verifies the snapshot and copies the private token,
settings, credentials and revision state with their permissions. It does not replace or start a live installation.
See [standalone deploy backup](trd/storage.md#standalone-deploy-backup) and
[standalone update](trd/deployment.md#standalone-stable-update) for the complete recovery contract.

### Automatic Updates

**Not in v1.11.0 or earlier:** `setup --no-auto-update`, `start --no-auto-update`, `update on`, `update off`,
`update status`, `update apply` and `update remove`.

`aira setup` turns automatic updates on for a new installation. `--no-auto-update` leaves them off. An existing
installation stays as it is: upgrade the launcher, run `aira update` once, then `aira update on`. It needs a systemd
user manager with lingering (`loginctl enable-linger`), and a published release.

```sh
aira update status          # what runs, the last run and why updates wait
aira update off             # pause; on resumes
aira update apply vX.Y.Z    # install this release now; this also approves its holds
aira update remove          # delete the updater; also run this before you remove the install folder
```

To go over a gap (a skipped or rejected earlier release) or back to an older release, also add `--accept-gap`. A
database migration only promises that the release just before still runs, so keep your backups.

**Messages sent while AIRA updates may stay unanswered.** They are not counted, repeated or reported; people write again.
Nothing is sent about an update: look at `aira update status` or `aira status`.

AIRA installs each signed public release in order, after it waits for zero active turns, and backs up your data first.
A release that is rolled back, or whose switch was interrupted, is not tried again, and the next one then waits for you.
A failure before the switch, such as a failed backup, is tried up to three times. Updates also wait while
web photos are attached, and for a release that asks for a step by hand. It keeps the images and backups of its last two
updates and deletes those of older ones. What a manual `aira update` made stays.
The installed `aira` is not updated. When the updater's state is newer than it understands, it says so and names the one
to run.
The [contract](trd/deployment.md#standalone-automatic-updates) has the details.

### Update Notices

Manual updates send no requests. To be told about a new release without applying it:

```sh
aira update notices on          # one daily user timer; add --on-use to check during aira status instead
aira update notices status
aira update notices off         # also run this before you remove the install folder
```

A notice is not signature-verified. See [what a notice verifies](trd/deployment.md#update-notices).

## Existing Installations

From the new checkout, run `./aira status`, `./aira dashboard --no-open`, `./aira doctor` and `./aira logs`.
The CLI discovers the actual legacy Compose project, image, management channel, dashboard port and existing owner
authority. Read-only discovery never writes the old `.env`, Compose, config or Hermes files or restarts the service.
Do not switch an established installation to standalone. Use the [legacy runbook](RUNBOOK.md) for its normal deploy,
backups and rollback.

## Release Evidence

The [v1.6.0 release](https://github.com/TolongLabs/AIRA/releases/tag/v1.6.0) was promoted from its exact
[successful CI and deployment](https://github.com/TolongLabs/AIRA/actions/runs/45638976449).
[Promotion](https://github.com/TolongLabs/AIRA/actions/runs/45638976448) verifies the public stable manifest matches
the release SHA. The three-command install ran on a fresh non-1000 UID Ubuntu VM without keys, Hermes, Node.js, Bun
or registry login, including automatic port collision handling. An interactive SSH TTY revealed the owner token
and Chromium signed in through the forwarded dashboard; anonymous and wrong-token requests were refused. Hosted
verification exercises the actual candidate
image, private owner authentication, model save/apply, stock Hermes synthetic transport, upgrade/rollback and
backup/restore. No real messaging account or model provider was used in those fixtures.

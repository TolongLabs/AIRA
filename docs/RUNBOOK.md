# Runbook

Operational procedures for running AIRA on the host. The TRD modules own each contract; this page tells the
operator what to run, in order.

For a new standalone installation, use the [installation and troubleshooting guide](INSTALL.md). It covers the
private dashboard, host CLI, compatible Hermes attachment and automatic or manual updates. Standalone uses its
own owner credential; do not copy the legacy owner-service configuration into it.

The procedures below describe the existing legacy host. A push to `main` deploys nothing. An
[enrolled](releases/1.10.0.md#enrol-a-host-managed-installation) host installs published releases by itself while
updates are on. See [`docs/trd/deployment.md`](trd/deployment.md#deploy).

## Host Layout

One install lives in `~/aira/`: the compose file, `.env` (mode 600), `config.yml` (mounted read-only), and the
`data/` folder. The gateway reads the core's files from that folder. The full map is in
[`docs/trd/deployment.md`](trd/deployment.md#host-layout).

![The host units, what triggers them and what they run](diagrams/host-units.svg)

## Dashboard release checks

1. Run `bun install --frozen-lockfile` at the repository root. Run `bun install --frozen-lockfile` inside
   `site/`. From the root run `bun run --cwd site build`.
2. Install the browser engines and Linux dependencies with `bunx playwright install --with-deps chromium firefox webkit`.
   Run `bun run test:dashboard`. This exercises the production UI through the core listener with synthetic packs,
   temporary storage and a loopback host. Message tests use a fake gateway.
3. In the install directory run `docker compose ps aira`. Record the running image and health without printing
   its environment:

   ```sh
   docker inspect --format '{{.Config.Image}} {{.Image}} {{.State.Health.Status}}' "$(docker compose ps -q aira)"
   ```

4. Open the preview at `/app/preview/overview` on the private site. Check the current owner login and each
   [destination](trd/dashboard-routes.md). Use the isolated fixture suite for actions that would send a message,
   change a real character or restart a host service.
5. Follow the [entry switch and rollback procedure](trd/deployment.md#dashboard-entry-recovery). Record the
   installed image, snapshot identifier, observed window and readback results. Retain writes made since the switch.

## Install

For standalone, follow [the three-command setup](INSTALL.md#install-and-open-the-dashboard). For an existing legacy
host, follow [`docs/trd/deployment.md`](trd/deployment.md#install). Confirm each step that changes the host first.
Point `gateway.hostDataDir` at the data folder's absolute path. When the install folder is not `~/aira`, edit
`deploy/host/aira-schedule.path` to match before enabling the units.

## Configure

Standalone model settings use saved and applied revisions, with credentials held in private installation state.
See [configure a model](INSTALL.md#configure-a-model). The legacy configuration and owner-service authority below
remain in use on existing legacy hosts.

Configuration files, secrets, character packs and chat settings are specified in
[`docs/trd/data.md`](trd/data.md). Change chat settings through the Chats page: each write validates like
start-up, commits with a `setting_change` row, and applies on the next turn. To open the dashboard, SSH to the host and
run `aira login`: it prints the tunnel command, the sign-in link and the token file; `aira login --new` makes a new
token. The browser sends the token in the `X-TolongAI-Token` header, and the core verifies it
through the host owner service. The listener checks the request host and any supplied origin.
See [protected core queries](trd/site.md#protected-core-queries-and-scoped-settings) for the authorization
and revision checks. After changing deployment configuration, use System Health to verify its applied revision.

## Deploy

A merge to `main` publishes images and deploys nothing; a [release](trd/deployment.md#release-cuts) reaches the host.
The deploy tries the new version on a copy of the data, waits for an idle moment and then switches in one short step.
The [deploy contract](trd/deployment.md#deploy) has the full sequence. An outcome alone does not say what runs:
`deployed_host_files_failed` and `deployed_site_failed` leave the new core live. Check the running image.

Each run adds one line to `deploys.jsonl` in the install folder. The one exception is a run that the first check refuses
as `unsafe_install`, for the install folder or for a host file and the folders above it: it writes nothing there.

| Outcome                                              | What It Means                                         | What to Do                                                               |
| ---------------------------------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------ |
| `deferred`                                           | Nothing changed. The reason says why.                 | Fix the reason if it stays. A later run tries again.                     |
| `failed`                                             | The deploy stopped on a fault. See the reason.        | `journal_unreadable`, `unsafe_install` and `journal_open` need an owner. |
| `rolled_back`                                        | The previous version runs again.                      | Fix the new version.                                                     |
| `rollback_failed`                                    | No version is proven ready, or a kill has not landed. | Check the host now. The journal stays.                                   |
| `recovered`                                          | An interrupted deploy was cleaned up.                 | Check what runs: a first install may have left a core, or none.          |
| `deployed_site_failed`, `deployed_host_files_failed` | The new core is live, but a part beside it is not.    | Repair that part. The core stays.                                        |

- **`photo_route_active`:** the legacy photo route is on and no
  [corrected gateway helper](trd/deployment.md#corrected-gateway-helper-evidence) is live. An older helper loses every
  message of an authorized sender that arrives during the switch, not only a photo request.
  [Install the corrected helper](#install-the-corrected-photo-helper). To accept the loss instead,
  [deploy by hand](#deploy-by-hand) with `--accept-photo-loss`. It applies to that run only.
- **`install_drift`:** the running container does not match the installed Compose files. Bring them in line by hand.
- **`restore_incomplete`:** a host file or user unit still differs from before the failed install. Check them by hand.
- **A stopped or missing core** with no `deploy-journal.json`: see
  [Start a Stopped Core](#start-a-stopped-core). The updater replaces only a running core.
- **Never rerun an old deploy job.** A run from before this deploy contract executes its own old script.

### Install the Corrected Photo Helper

Only `gateway/aira_legacy_photo.py` changes. The `legacy-photo` patch revision, `route.json`, the credential and the
journal stay as they are. Set the paths of the gateway host first. `SOURCE` is the pinned Hermes checkout,
`OWNER_PYTHON` its interpreter, and `CHECKOUT` an AIRA checkout of the head of `main`.

1. Confirm that `AIRA_PHOTO_TOKEN_FILE` of the gateway service is `<data>/legacy-photo/gateway.token`. Elsewhere, the
   helper works, but the deploy sees no evidence and keeps deferring.
1. Run the [owner source fixture](trd/deployment.md#separate-web-photo-activation) from `CHECKOUT`.
1. Stop the selected gateway.
1. Back up the live helper and the five sources that the `legacy-photo` patch owns. Then install the new helper and
   check the pin and the patch:

   ```sh
   FILES="gateway/aira_legacy_photo.py plugins/platforms/whatsapp/adapter.py gateway/run.py gateway/platforms/base.py \
     scripts/whatsapp-bridge/bridge.js scripts/whatsapp-bridge/bridge_helpers.js"
   BACKUP="$HOME/aira-photo-helper.before.tar"
   tar -C "$SOURCE" -cpf "$BACKUP" $FILES
   install -m 0644 "$CHECKOUT/deploy/gateway/legacy_photo.py" "$SOURCE/gateway/aira_legacy_photo.py"
   cd "$CHECKOUT" && python3 deploy/gateway/patches.py --hermes-agent "$SOURCE" \
     --only legacy-photo --check --python "$OWNER_PYTHON"
   ```

   If the check refuses the patch because an older `legacy-photo` revision is installed, run the same command without
   `--check`. It upgrades that exact revision in place. It refuses any other source: then roll back.

1. Run `sha256sum` on the installed helper and on `$CHECKOUT/deploy/gateway/legacy_photo.py`. They must be equal.
1. Start the gateway. Within 10 seconds, `<data>/legacy-photo/gateway-helper.json` must exist, and
   `stat -c %y` on it must advance every 5 seconds.
   To roll back, stop the gateway, restore the helper and its patch together with `tar -C "$SOURCE" -xpf "$BACKUP"`, and
   start it. The deploy defers again within 20 seconds. Keep the journal and the route marker.

### Deploy By Hand

Run this on the host. It installs one published release through the updater's own unit, with its recovery. A host that
has no updater yet is [enrolled](trd/deployment.md#bootstrap) first.

```sh
aira update status
aira update apply vX.Y.Z
```

- `--accept-gap` goes over a missing release, or backwards. A migration only promises that the previous release still
  runs, so a failed update may then need a backup.
- `--accept-photo-loss` deploys while the photo route has no holding helper. Messages in that time are lost.
- `aira update off` pauses the timer's updates; recovery keeps running.

### Repair a Failed Rollback

A `rollback_failed` result can be old: a later run may have restored the service. Look before you stop anything.

1. Run `aira update run`. It recovers first.
1. Look for `~/aira/deploy-journal.json` and check the core with the command under
   [Start a Stopped Core](#start-a-stopped-core).
1. Without the journal, the deploy is settled. Stop nothing. A stopped core starts as that section says.
1. With the journal still there and no core that answers, run `docker stop <id>`, then `aira update run`.

### Start a Stopped Core

Use these only without `~/aira/deploy-journal.json`. Your shell may set `AIRA_VERSION` or `AIRA_DATA_DIR`, and Compose
would recreate the container from them. So start an existing container by its id.

1. Find it:

   ```sh
   docker ps -a --no-trunc --filter label=com.docker.compose.service=aira \
     --filter label=com.docker.compose.project.working_dir="$HOME/aira" \
     --format '{{.ID}} {{.Image}} {{.Status}}'
   ```

1. Check its image and its mounts:
   `docker inspect --format '{{.Config.Image}}{{range .Mounts}} {{.Source}}:{{.Destination}}{{end}}' <id>`. The image
   is the version you expect, and `/data` comes from this install's data folder.
1. Start it with `docker start <id>`.

With no container at all, create it from the image that the updater verified. Never let Compose pull: a tag can hold
other contents by then.

1. Read `verifier` in `~/aira/updater/auto.json`: the `version`, `digest` and `imageId` that the updater verified. Use
   no other source: a release page or a tag can have changed since. That version must be `AIRA_VERSION` in
   `~/aira/.env`. With no `verifier`, or another version, stop here.
1. If `docker image inspect <imageId>` finds nothing, run `docker pull ghcr.io/tolonglabs/aira@<digest>`. Then run
   `docker tag <imageId> ghcr.io/tolonglabs/aira:<version>`. If that fails, stop: it is not the verified image.
1. Check `AIRA_DATA_DIR` in `~/aira/.env`, then create the container without starting it and without your shell's
   variables:
   `env -i HOME="$HOME" PATH="$PATH" docker compose -f ~/aira/compose.yml create --pull never aira`.
1. Find the container as above. `docker inspect --format '{{.Image}}' <id>` must print that `imageId`. Check its mounts
   too, then start it with `docker start <id>`.

## Health Check

Poll `GET /health` until ready. Start-up validation and the readiness endpoint are specified in
[`docs/trd/reliability.md`](trd/reliability.md) and [`docs/trd/site.md`](trd/site.md). How long a deploy
waits for idle or health is fixed in the release; no variable and no `config.yml` key changes it.

## Backups

Snapshots, retention, the off-host copy and recovery are specified in
[`docs/trd/storage.md`](trd/storage.md).

The off-host copy is a restic repository behind an append-only REST server on
the owner's workstation (`deploy/offsite/`). Every 15-minute snapshot is
shipped; a `backup_run` row with reason `offsite` records each attempt, and
`backup_stale` alerts after 60 minutes without a good one. Backups pause while
the workstation or its Docker is off.

### Restore From The Off-Host Copy

1.  Confirm the workstation's REST server is up: from the host,
    `curl -s -o /dev/null -w '%{http_code}' http://<workstation>:8000/aira/config`
    answers `401` (up, needs a password).
2.  Restore into an empty folder with the deployed image, reading the
    credentials from the install's `.env`:

    ```sh
    mkdir -m 700 ~/aira-restore-private && mkdir -m 777 ~/aira-restore-private/restore &&
    IMG=$(cd ~/aira && docker inspect --format '{{.Image}}' "$(docker compose ps -a -q aira)") &&
    docker run --rm --env-file ~/aira/.env \
      -v ~/aira/config.yml:/app/config.yml:ro -v ~/aira-restore-private/restore:/restore \
      -w /app --entrypoint node "$IMG" dist/scripts/restore-offsite.js --to /restore
    ```

    It prints the snapshot id and time, `integrity_check: ok`, and row counts. The outer folder keeps other users of
    the host out; the inner one is open because the container writes with its own user. If the first folder exists
    already, the command stops: move the old one away first.

3.  To check it serves, make the folder `~/aira-restore-private/scratch` with mode 777, and copy the restored
    `data/snapshots/aira-*.db` there as `aira.db`.
    Start the image on that folder without a network and in standby, so that it sends nothing:

    ```sh
    docker run -d --name aira-restore-check --network none -e AIRA_STANDBY=1 --env-file ~/aira/.env \
      -v ~/aira/config.yml:/app/config.yml:ro -v ~/aira-restore-private/scratch:/data "$IMG"
    docker exec aira-restore-check node -e \
      "fetch('http://127.0.0.1:9881/health').then(async (r) => console.log(r.status, await r.text()))"
    docker rm -f aira-restore-check
    ```

    After a few seconds it answers `200` with `ready` and `"standby":true`. The container's user must be able to write
    to the folder. **Without `"standby":true`, stop here:** the image is older than v1.9.0 and ignores `AIRA_STANDBY`,
    so step 6 would start AIRA normally on the old data. Deploy v1.9.0 or later first, then repeat from step 2 in a new
    folder.

4.  To replace live data, let no deploy run. Stop the gateway first, then the core: a restored reminder that was
    cancelled since then would otherwise fire. The data folder is the one that `compose.yml` mounts at `/data`, by
    default `~/aira/data`. **First make a private copy, readable only by you, of that folder without its `agents`
    folder, and of `compose.yml`, `config.yml` and `.env`.** At its start the core deletes every file and snapshot that
    its database does not name, so an older database removes newer files for good.
5.  Move `aira.db`, `aira.db-wal`, `aira.db-shm`, `files/` and `archive/` out of the data folder. Copy in the restored
    database as `aira.db`, and the restored `files/` and `archive/`, all with the owner and modes of the old ones.
6.  Add `AIRA_STANDBY=1` to `.env` and start the core with `docker compose up -d`, with the gateway still stopped. Do
    not use `docker compose start`: it keeps the old environment, so the core would start normally. In standby it serves
    the dashboard but starts no memory work, fires no reminders and writes no file for the gateway. Check at once that
    `/health` says `"standby":true`; if it does not, stop the core. Check also that the `storage.recovered` line of its
    log says `"filesMissing":0`: `/health` does not notice a missing file.
7.  Everything written after that snapshot is only in the copy from step 4. What people asked AIRA to forget since then
    is back, and so are cancelled reminders and the older settings of chats and of single senders. Correct all of them
    while the core is in standby.
8.  Remove `AIRA_STANDBY=1` from `.env`, start the core again with `docker compose up -d`, check `/health`, then start
    the gateway.

Drill, 18 Nov 2026: restore took 4 s; `integrity_check: ok`; the scratch core
started `ready` and answered the synthetic turn.

## Cutover

The one-night cutover steps from the old core to the new core are specified in
[`docs/trd/deployment.md`](trd/deployment.md#cutover). The shadow period did not run; NFR-8 still requires one.

## Rollback

Rolling back to the old core and restoring gateway configuration are specified in
[`docs/trd/deployment.md`](trd/deployment.md#rollback).

## Read a Turn Record

Inspect one turn with `bun run turn`, and print latency, failure, cost and fallback figures with `bun run report`.
The record format is specified in [`docs/trd/records.md`](trd/records.md).

## Common Failures

Failure kinds, alerts and containment rules are specified in [`docs/trd/models.md`](trd/models.md),
[`docs/trd/reliability.md`](trd/reliability.md) and [`docs/trd/records.md`](trd/records.md). Operator alerts append
to `alerts.jsonl` on the data volume and write a failure row.

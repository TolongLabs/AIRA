# Deployment

How a change becomes a release, how the host updates itself, and how AIRA moves from the old core to the new one in
one night.

[Agents MCP rollout](agents.md#activation) requires a separate proxy and authenticated legacy gateway.

## CI

| Job             | Runs                                                                                            | Trigger                               |
| --------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------- |
| `check`         | Typecheck, lint, format, unit, contract and replay tests                                        | Every pull request and push to `main` |
| `scan`          | Secret scan of the repository history with gitleaks                                             | Every pull request and push to `main` |
| `site`          | Site typecheck and build                                                                        | Every pull request and push to `main` |
| `image-scope`   | Decides whether a pull request is a reproduced graph refresh, the only one that skips native QA | Every pull request and push to `main` |
| `image-build`   | Builds each native Linux image once, checks it, and saves it as a workflow artifact             | Every pull request and push to `main` |
| `qa-*`          | Native QA shards in parallel: `qa-install`, `qa-attachments`, `qa-rollback`                     | Every pull request and push to `main` |
| `image-cache`   | Writes the registry build cache                                                                 | Push to `main` only                   |
| `image-publish` | Loads the saved artifact, checks its image ID, and publishes and proves the child               | Push to `main` only                   |
| `image-index`   | Assembles the exact proved manifests as `sha-<7>`, and moves `edge` if the commit is the head   | Push to `main` only                   |
| `image`         | Requires every native job and, on `main`, the index                                             | After the native jobs                 |
| `images-ok`     | Re-reports the image result, so a skipped or failed build still fails the gate                  | After `image`, always                 |
| `qa-deploy`     | [Rehearses](#release-rehearsal) a host update from the latest release to this exact index       | Push to `main` only                   |
| `release`       | Opens or refreshes the one release pull request; it never tags or publishes                     | Weekly, or manual                     |
| `promote`       | Publishes one exact, verified release commit, or resumes an interrupted publication             | Manual, on `main`                     |
| `refresh`       | Rebuilds the knowledge graph and opens or updates its pull request; it never merges             | Daily, or manual                      |

A push to `main` with several commits has one run, for its last commit. A branch without a pull request has none.

### Workflow Privileges

- A workflow's default token reads repository contents only. A job that needs more declares it on that job.
- **A pull request never gets a write token.** Every job that can run on `pull_request` has read permissions only. Package
  writes live in `image-cache`, `image-publish`, `image-index` and `promote`, and none of them runs on a pull request.
  `promote` can also be started by hand.
- No workflow uses `pull_request_target`, and no privileged job follows a pull request through `workflow_run`.
- Every action is pinned to a full commit SHA, with its version in a comment.
- No job names a self-hosted runner or an environment. No workflow reaches a host; each host installs published
  releases itself.
- `promote.yml` keeps its file name. Hosts trust the ready record only from that signer path, and a test pins it.
- In `ci.yml` and `graph.yml`, every `run` step uses `bash` with `pipefail`, and takes a command substitution only
  through an assignment. A failed command then stops the step instead of reading as an empty answer.
- A test reads the workflows and fails when one of these rules is broken. It proves what the files ask for. It does not
  prove a platform setting, such as which workflows may reach a runner.

### Release Rehearsal

`qa-deploy` is the evidence that a release installs, gathered before anyone can publish it. It runs after `image-index`
on a push to `main`, on a GitHub-hosted amd64 machine, with read permissions only and a 45-minute limit.

- The candidate is exactly the `digest` output of the run's `image-index` job. The baseline is the latest published
  release: its tag, and the digest its `release-record.json` names. Both are pulled by digest.
- `tests/install/host-upgrade.ts` runs with these cases required: `upgrade`, `bad-candidate`, `fails-after-switch`,
  `killed-switch`, `killed-paused`, `open-work`, `failed-unit`, `site-down`, `epoch`, `dies-after-migration` and
  `updater-tick`. A required case that did not run or did not pass fails the job. The other cases run by hand before a
  cut.
- The cases run one group at a time (`--lanes 1`). Together, they start the core too slowly on that machine, and the
  deploy refuses it as `slow_start`.
- The fixture containers run as the runner's user, so its private folders stay private. `upgrade` and
  `dies-after-migration` are seeded and started by the baseline, so the candidate's migrations run on its data.
- The step that runs it is named `Rehearse from <version> <digest>` after the baseline.
  [Promotion](#exact-promotion) reads that name.
- It proves amd64 only. The GitHub release and its signature, the model, the gateway with its photo helper and
  `systemctl` are simulated. No release runs on a real host before it is public.

### Graph Refresh Schedule

`refresh` runs every day at 02:00 UTC and by hand, so one batch holds a day of changes.

- It reads the commit the committed graph was built at. When nothing but the graph changed since then, it generates
  nothing. An unknown commit counts as changed: no graph or stamp, a stamp that is not 40 hex digits, an absent commit,
  or one that is not an ancestor of `main`. A command that fails is not an unknown commit.
- It rebuilds, validates the schema, and compares everything except the build stamp. An unchanged graph opens no pull
  request.
- Before every successful end, one that generates nothing included, it checks that `main` did not move. After a move it
  starts again from the new head once. A second move fails the job. A changed Graphify pin on the new head also fails
  it, because the old version is already installed.
- It reports the graph's source commit and how long `main` has differed from it without a break. More than 24 hours is
  a warning on the run. A commit that brings `main` back to the source starts the count again. A partial undo does not.
  A rebuild that gives the same graph counts as fresh, however old the source commit is: the report says
  `Behind main: none.`
- A command that fails, or an answer that cannot be read, fails the job. A failed job opens no pull request.
- GitHub starts schedules on a best-effort basis, and a graph pull request waits for a verdict. The 24 hours are a
  target with a warning, not a promise.

### Reproduced Graph Refresh

Every pull request runs full native QA, documents included, because a Markdown file can ship in the image. The one
exception is decided by `scripts/ci/pr_scope.py`, which `image-scope` runs from the base commit, never from the pull
request. All of this must hold:

1. The complete comparison of the base and head trees has exactly one entry: `graphify-out/graph.json`, modified, a
   regular file with mode 100644 on both sides.
2. The release App opened the pull request from `automation/graph` in this repository.
3. The pull request's one commit has the current base as its parent.
4. A rebuild from the base commit, with the pinned Graphify version, gives the same file byte for byte,
   `built_at_commit` included.
5. After the rebuild, the remote still names the base as the head of its branch.

- **The rebuild runs in the base checkout, at the path `refresh` builds at.** Graphify puts the checkout path into some
  node ids. A checkout at another path, or one that is not clean, grants nothing.
- **Anything else runs full QA.** A missing answer, a failed command or an unexpected value is never an exception. A
  base that has no `pr_scope.py` grants none either.
- **A refused lone graph change runs full QA and then fails.** When a change that meets point 1 fails any other point,
  `image-scope` still passes and reports `graph_refused`. `image` fails on it, and so does `images-ok`. A graph nobody
  can rebuild must not merge. A change that CI cannot read counts as refused, whatever it holds; run the job again. So
  does a head commit that cannot be fetched, and then no proof is tried.
- **A shard skips only when `image-scope` succeeded, `graph_only` is `true` and `graph_refused` is `false`.** A failed
  `image-scope` still runs the build and every shard, unless the run is cancelled. A shard that needs the image also
  needs a successful build.
- **`image` accepts only known answers.** A failed `image-scope`, or a missing or unknown value of either output, fails
  it. So does a failed or cancelled shard, and a skipped one without the decision above. Nothing is published after a
  failed `image-scope`.
- The script writes its decision to the run summary: rule version, base, head, reason and the jobs that may skip. When
  it does not run, the summary says in one line that no job may skip, or that the head was refused. A job that fails
  before this step, such as in its checkout, writes no summary.
- **This does not stop a pull request that edits `ci.yml`.** It runs its own version of the workflow, so it can change
  its own gate. `main` has always had this limit. Only a platform control outside the repository could prevent it. The
  independent review of the [Merge Hold](#merge-hold) is what catches it.

### Merge Hold

No workflow or bot merges a pull request, and nobody turns on auto-merge. Each pull request, generated ones included,
needs an independent verdict on its exact head and base. See [Git Workflow](../references/git-workflow.md#the-loop).
The ruleset does not enforce the verdict yet, so this is a rule for people and agents, not a server guarantee.

The hosted install gate builds the candidate once per native Linux architecture (amd64 and arm64) in `image-build`,
records its local image ID and config digest, and saves the exact image with `docker save` as a workflow artifact. Each
`qa-*` shard that needs the candidate loads that artifact and checks the image ID before it runs; `qa-rollback` needs no
candidate and starts without waiting for the build. The Hermes admission and delivery fixtures run in the shard whose
smoke run installed AIRA's adapter into them. The build cache is a GHCR registry cache per architecture
(`ghcr.io/tolonglabs/aira:buildcache-<arch>`), read by every run and written only by `image-cache` on a push to `main`;
it does not use the Actions cache. The shards run `tests/install/smoke.py` on a non-root, non-1000 UID Ubuntu runner for
each architecture. It exercises the real CLI, protected service, occupied ports, model save/restart, selected stock
Hermes profile dry-run/apply, deterministic synthetic transport, update/rollback and private backup/restore. It never
sends a WhatsApp message or contacts a real model. The pinned Hermes upstream admission/group and platform delivery
fixtures run under an isolated profile root. The historical v1.6.1 refusal fixture runs on amd64 only, since that
released image has no arm64 manifest. An absent native image or failed smoke fails `image` and therefore `images-ok`;
nothing is published before this gate. Only a [reproduced graph refresh](#reproduced-graph-refresh) skips the `qa-*`
shards on a pull request, and `image` accepts a skipped shard only then. A push to `main` always runs the full gate,
because its images are published. Each push to `main` has its own run, which a later push neither cancels nor
replaces. When a later commit is already the head, the older run publishes its `sha-<7>` image and leaves `edge` alone.
Each run rehearses its own index.
See [Exact Promotion](#exact-promotion) for how a release uses that image.

## Release Image

- Every push to `main` builds native Linux amd64 and arm64 images. Only after every QA shard of an architecture
  passes may `image-publish` load that exact saved image and publish its architecture-specific child to
  `ghcr.io/tolonglabs/aira`.
  Record the tested local image ID before smoke and check it has not changed before publishing that exact ID.
  Verify the published manifest's config digest against the build metadata and its platform with an anonymous
  digest pull. Each native job records the full source commit, platform, local image ID, config digest and child
  manifest digest. The classic Docker store uses config IDs; the containerd store can use manifest or index IDs.
  Treat these as distinct digests, not interchangeable strings.
- The `image` gate requires both proofs for the exact commit, with no missing or duplicate platform. Assemble
  only those children as the public `sha-<first 7 of the commit>` and `edge` index. Verify the index contains
  exactly the proved Linux amd64 and arm64 manifest digests and both tags name the same index. No PR pushes.
  `image-index` then signs a provenance attestation for the index and each child. A release re-tags that same index
  by immutable digest; nothing is rebuilt.
  Do not wrap a historical single-platform manifest in a new index when retrying its release promotion.
  The legacy dev2 host selects the amd64 child.
- Multi-stage build, non-root user, one writable data volume. The image holds the core, the built site, the example
  character pack and the prompts. Real character packs are private and live on the data volume.
- A separate stage installs production dependencies from `package.json` and `bun.lock` alone, with the version and
  the `prepare` script taken out of `package.json` first, so a release bump changes nothing it reads. The runtime
  image copies `node_modules` before the application output, so a code-only change or a release reuses that layer
  and a deploy pulls a few MB.
- No secret and no chat data is in the image. Secrets come from the host's `.env`. Data lives on the volume.

### Release Cuts

A cut is one reviewed release candidate. Preparing it and publishing it are separate: `release` prepares, and
[`promote`](#exact-promotion) publishes. Neither can do the other's work.

- **When:** `release` runs every Tuesday at 09:00 UTC, and by hand for an urgent cut with a written reason. A push to `main`
  does not run it. An urgent cut passes the same gates. release-please opens or refreshes the one release pull request
  only when `main` holds a releasable change. It runs with `skip-github-release`, so it cannot tag or publish. It reads
  back up to 5000 commits (`commit-search-depth`), because its default of 500 cuts a longer changelog off.
- **One candidate:** there is never a second release pull request. Any change to its head, base or files voids the review,
  the live evidence and the decision.
- **Version:** decided by the commits that landed, not by their pull requests. A compatible fix is a patch, a compatible
  feature a minor, and an incompatible contract a major. Internal work alone waits. An urgent fix on a `main` that already
  holds a feature is a minor release, and accounts for every included change. A `Release-As` override needs a written
  reason.
- **Release notes:** `docs/releases/<version>.md` lands on `main` before the cut. It is dated and has these sections:
  Impact, Fixes, Compatibility, Limitations, Migration, Backup, Recovery, Operator Action and Evidence. The release
  body that `promote` publishes is this file at the release commit, a blank line and the changelog entry.
- **Operator lines:** Operator Action says `None.` or holds one line for each action. `Manual:` is for what must happen
  before the core changes: hosts hold that release until the owner applies it. `Afterwards:` is for what is safe to
  postpone: the release installs and the line stays in the host's status. No other line of the file starts with
  `Manual:` or `Afterwards:`.
- **Decision:** within 24 hours of a new or changed candidate the owner records ship or hold, the reason and the next
  decision date. No decision means hold.

`bun scripts/release/cut.ts check --pr <n> --decision <file> --record <review record>` answers `ship` only when all of this
holds, and otherwise lists what is missing:

1. It is the only open release pull request, opened by the release App. It is ready, not a draft, targets `main`, and
   changes only `package.json`, `.release-please-manifest.json` and `CHANGELOG.md`.
2. The version follows from the commits since the last published release, and all three files name it. A `Release-As`
   version is greater than that release. The changelog entry is dated. Every commit reference in it (a commit link or
   `(hash)`) is a prefix of exactly one commit in the range, and a link's text matches its address. Every releasable
   commit is the generated link that ends one of its bullets; a `(hash)` alone covers nothing.
3. The release notes exist on the base, are complete and headed `# AIRA <version>`, carry a real date, and carry
   `Manual:` when the range has a breaking change, and `Manual:` or `Afterwards:` when it changes `deploy/gateway/`.
   A database migration, a host unit or the updater needs neither.
4. The [review record](../references/git-workflow.md#review-record) for this exact head and base says `proceed`.
5. The [live checks](harness.md#live-checks) of [ADR-0176](../decisions/0176-run-live-checks-before-a-release.md) passed on
   this candidate. The decision names the result file, its hash, and the head, base and tree it was run for. For both
   sets the file says mode `live`, a clean working tree and this tree, and each run started after the head and base
   commits. It holds the cases of the set in the candidate tree, in that order and at those indexes, all passed, with
   no other line, and each summary equals the recomputed counts. The runner knows only its own checkout, so the head and
   base are the owner's statement; the start time rejects a run older than either.
6. The owner's decision says ship and names this head, base, tree and version. It is later than the head commit, the base
   commit and each live run's start, and at most 5 minutes ahead of the checker's clock.
7. The last release is proven. After `v1.8.0`, its `release-record.json` names the tag's version and commit and equals the
   signed ready record that [promotion](#exact-promotion) verifies. `v1.8.0` must be at
   `4a13492b6d17f331742b63df83305e3b9f4af41f`, pinned in the checker. Any other release without a record holds.
   A record without `predecessor` and `operator` also holds, except that of the
   [legacy baseline](#exact-promotion).
8. Just before the answer, all of this reads the same again: the release pull requests with their draft state and base,
   `main`, the review result, the latest release, its tag and record, and the decision, review record and result files.
   A difference holds as `moved`.

No JSON file that the checker reads may name one key twice in an object.

The candidate tree is what a rebase merge would give. On a current base it differs from `main` only in the three version
files. To run the live checks on it, start from a clean clone:

```bash
git fetch origin main release-please--branches--main
git switch --detach origin/main
git cherry-pick origin/main..origin/release-please--branches--main
git rev-parse 'HEAD^{tree}'   # must equal the tree in the review record
bun install --frozen-lockfile
bun run live --out live-results/cut
```

The tool reads and reports. It never merges, tags or publishes, and it cannot tell who wrote the decision file.

### Exact Promotion

`promote` publishes one release commit that a person named, and can be run again after any interruption. Its logic is
`scripts/release/promote.ts`; the workflow only passes inputs. It never builds an image, starts a deploy or changes
a published version. Merging a release pull request publishes nothing.

- **Inputs:** the version tag, the full commit and the index digest. All three come from the owner's release
  decision. The job never picks "the latest".
- **One run at a time.** Runs share the `aira-release-promote` group and are never cancelled. One 40-minute deadline
  covers every wait, inside a 50-minute job, so there is always time to report a failure.

**Trust limit.** People and jobs that can write this repository's packages or refs are trusted: they could move
`stable` directly. Promotion stops where it detects their interference, but cannot prevent it. That includes a
`sha-<7>` tag substituted during a promotion, and a git tag moved after the last read.

It verifies all of this before the first write of every run:

1. The commit is on `main`, its `package.json`, release manifest and dated changelog entry all name the version, and an
   existing version tag resolves to it.
2. For a new version, the commit is still the head of `main` and no equal or newer version is published. To resume a
   published version, it is still the latest release, and its body equals the [release body](#release-cuts) built from
   the commit, byte for byte, with only line endings normalised.
3. A run of `.github/workflows/ci.yml` for a push of exactly that commit to `main` owns the newest successful
   `image-index` job. That run succeeded, and its `qa-deploy` job succeeded and started after that job completed. A
   green run of a neighbouring commit proves nothing. Every returned job names that run and commit, and no attempt
   later than the run's; otherwise the job stops. Promotion requires a rehearsal of that digest.
   In `ci.yml` at the release commit, `qa-deploy` needs `image-index`, runs on a push to `main` only, and holds exactly
   the rehearsal step that `scripts/release/promote.ts` defines: its name, its environment with both digests and the
   required cases, the command and the report check. No other step of the job may have a name that starts with
   `Rehearse` or holds an expression, and no job of `ci.yml` may have a display name. Any difference, a condition on the
   step, or `continue-on-error` stops the job
   with `qa_deploy_not_by_digest`. Only the latest real execution of `qa-deploy` after that index counts;
   a copy that a re-run kept has the original times. A commit from before that job cannot be promoted.
4. The index holds exactly one Linux amd64 and one Linux arm64 child. The registry tag `sha-<7>` of the commit
   resolves to the named index. The index and both children carry provenance signed by this repository's `ci.yml`,
   on `main`, for that commit, naming that run and the attempt that built the index. A re-run copies a kept job into
   the new attempt with its old times, so that is the lowest attempt with the newest completion. Workflow artifacts
   are not used: they expire.
5. Image tag `vX.Y.Z` is absent or holds the digest. Tags `vX.Y` and `stable` are each absent, hold the digest, or hold
   the version tag's digest of an older published release.
6. The commit has one merged release pull request, labelled `autorelease: pending`, or `autorelease: tagged` once the
   release is published. Existing candidate records, ready records and the release asset equal what this run expects. A
   ready record without a published release is a conflict.
7. The predecessor is proven. It is the highest published release older than this version, and its
   `release-record.json` passes the check of [cut rule 7](#release-cuts): it names the tag's version and commit and
   equals every signed ready record of its digest. The successful `qa-deploy` job of point 3 has exactly one
   step whose name starts with `Rehearse from `. It succeeded and is named `Rehearse from <version> <digest>` with that
   version and digest. A missing or unproven predecessor, or a rehearsal
   from another baseline, stops the job. The CHANGELOG and image tags never choose it.

**What a record adds.** The candidate record, the ready record and `release-record.json` also carry:

```json
{
  "predecessor": { "version": "1.9.0", "digest": "sha256:…" },
  "operator": { "manual": ["…"], "afterwards": ["…"] }
}
```

`operator` holds the [operator lines](#release-cuts) of the notes at the release commit, without their prefix. A list
is empty when there is none. **Legacy baseline:** only `v1.9.0`, at
`sha256:6d96c3cb1dfd1d3064caaa1aafd041f12095fe68359ac5977eb25a939d2e60de`, may be a predecessor without these two
fields.

Every `gh`, registry and attestation answer must match a strict shape. Absent means the exact not-found answer for that
reference. Anything else unexpected, including an empty body or a malformed digest, stops the job.

**Records.** The job lists every attestation of a type, all pages, and verifies with `--limit 1000`, the most `gh`
accepts. At 1000 it stops with `records_truncated`. Of the two signed record types, `verify` must return as many as
the list holds, or the job stops with `records_mismatch`. Signed records with the same predicate count as one, and a
different one stops the job. The job reads the records before it signs, so a second identical record, left by an
interrupted signing, is harmless.

**A restart.** When a candidate record exists without a ready record, the run reads `vX.Y` and `stable` twice, 30
seconds apart, before it writes anything, and stops if they differ.

**A late request.** A channel write that the job sent can still arrive after a later release has finished, and move
`vX.Y` or `stable` back. The registry gives no way to prevent it. If the later release is still the latest, running its
promotion again repairs `stable` and its own `vX.Y`. An older minor tag that moved back after a release of a newer minor
cannot be repaired by promotion: someone with package write access points it at that minor's newest version digest with
`docker buildx imagetools create --prefer-index=false`. A request that lands after the last read of its channel, just
before the job reports success, is not seen either.

Then it writes in this order. Before each write it reads the destination, checks points 1 and 2 again, and reads back
everything written so far:

| Step | Write                                                                            | If It Is Already There                   |
| ---- | -------------------------------------------------------------------------------- | ---------------------------------------- |
| 1    | A signed candidate record: the release, its CI run, digests and the added fields | It must match exactly                    |
| 2    | Image tag `vX.Y.Z`                                                               | Same digest: go on. Another digest: stop |
| 3    | The git ref `refs/tags/vX.Y.Z` at the commit                                     | Same commit: go on. Another commit: stop |
| 4    | The GitHub release for that tag, with the [release body](#release-cuts)          | Same commit: go on. Another commit: stop |
| 5    | Image tag `vX.Y`                                                                 | Same digest: go on                       |
| 6    | Image tag `stable`                                                               | Same digest: go on                       |
| 7    | A signed ready record, also attached to the release as `release-record.json`     | It must match exactly                    |

- **The tag comes first.** Just before, the job reads `main` and the version tag again. Just before the release, its
  last reads are the version image digest and the tag commit. It creates the ref through the
  Git refs API, which fails when the ref exists, so no other commit can win in between. After a refusal or a lost answer
  it reads the ref back and goes on only if it names this commit. A tag at the commit without a release is a normal
  point to resume from. The release is then created for the existing tag with `--verify-tag`, and both are read back.
- **Channel tags move only from a known older owner.** Immediately before writing `vX.Y` or `stable`, the job reads
  this version's published release (not a draft or prerelease, still the latest), its tag commit and everything
  written so far, ending with the version tag's digest, then the channel's digest. The write follows that last read
  with nothing between. No other workflow writes these tags, and the concurrency group serialises runs. The registry
  has no compare-and-swap, so a write by hand in that instant is not excluded.
- **Last, it relabels the merged release pull request** of that commit from `autorelease: pending` to
  `autorelease: tagged`. release-please opens no new release pull request while a merged one is still pending. The
  relabel publishes nothing, so a failure there fails the job, and running it again repeats only that.
- **Read back every write.** A write that times out, or whose answer is lost, is unknown: the job reads the destination
  until the deadline and starts no other write meanwhile. Only a read that got no answer is repeated; an answer that
  does not parse stops the job. No write is ever sent twice in one run. When the answer names a 401 or 403 and the
  destination is unchanged, the job stops at once, and running it again resumes there.
- **The last phase remembers nothing.** It runs in its own process, so it derives every destination again from the
  inputs and the release. It reads them all before it uploads the asset, before each label write and once more before it
  reports success.
- `stable` moves last, and the job itself never moves a channel back. The ready record exists only when every
  destination was read back.
- **A conflict stops the job:** a moved tag, a different digest under the version, a newer release, missing provenance or
  an unreadable destination. The job names it and repairs nothing. Before publication, abandon the candidate and
  prepare a new cut. After publication, never reuse the version: fix forward with a new patch.
- An older release without provenance cannot be promoted by this job.
- The notes file is part of the release body from the first promotion. That rule lands before `promote` publishes any
  version, so no other body format exists.

## Host Layout

Everything of one install lives in one folder owned by the host user that runs the gateway, `~/aira/` by default.
The container's user has the same uid, so the core writes the data folder and the gateway reads it.

| Item                | Location On The Host                                                                                                                                                                                        |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Compose file        | `~/aira/compose.yml`, copied from `deploy/compose.yml` at install                                                                                                                                           |
| Secrets             | `~/aira/.env`, mode 600, never in git. Also holds the install's `AIRA_*` compose values                                                                                                                     |
| Configuration       | `~/aira/config.yml`, copied from the repository at install with `gateway.hostDataDir` set, mounted read-only over the image's own                                                                           |
| Data folder         | `~/aira/data/` (`AIRA_DATA_DIR`), bind-mounted at `/data`: the database, files, snapshots, archive and cache. See [Persistence](storage.md#stores)                                                          |
| Data folder path    | `gateway.hostDataDir`: the data folder's absolute path on the host, where the gateway finds stickers, the unavailable line and the wanted-jobs file                                                         |
| Bot's own ids       | `gateway.selfIds`: the bot's own WhatsApp ids, so a mention of the bot is told from a name call                                                                                                             |
| Gateway media       | The gateway's `~/.hermes/cache/` and `~/.hermes/audio_cache/`, mounted read-only at `/gateway/cache` and `/gateway/audio_cache` (`AIRA_GATEWAY_CACHE`, `AIRA_GATEWAY_AUDIO_CACHE`). See [Install](#install) |
| Gateway helpers     | AIRA's `brain.bubbles` and `brain.failure`, from `deploy/gateway/brain/`                                                                                                                                    |
| Schedule reconciler | `deploy/gateway/schedule.py`, run by `aira-schedule.path` as soon as the core rewrites `gateway/schedule.json`, and each minute by `aira-schedule.timer` as a safety net, in the gateway's environment      |
| Off-host copy       | An encrypted repository on another machine                                                                                                                                                                  |
| Core port           | `127.0.0.1:${AIRA_PORT}`, published to loopback only. 9881 after cutover; a spare port beside the old core                                                                                                  |
| Site API port       | `${AIRA_SITE_BIND}:${AIRA_SITE_PORT}`, the private-network address only; loopback beside the old core                                                                                                       |
| Updater units       | `aira-update-<installId>.service` and `.timer` in the user's systemd folder; see [Host Updater](#host-updater)                                                                                              |
| Updater state       | `~/aira/updater/`: state, locks, the pause file, the host trees and the `current` pointer                                                                                                                   |
| Schedule units      | Path, timer and service units; the path unit watches a hard-coded folder (see below)                                                                                                                        |
| Runner service      | Host unit for the subscription transport only (see below)                                                                                                                                                   |

- The schedule path unit watches `%h/aira/data/gateway/schedule.json`, so an install folder other than `~/aira`
  needs the unit edited. `aira-schedule.timer` ticks every minute as a safety net.
- The runner service (`aira-runner.service`) needs `RUNNER_TOKEN` of at least 16 characters (else it exits 1), and
  reads `RUNNER_PORT` (default 9882) and `RUNNER_PROGRAM` (default `claude`, or a JSON array). A run is refused
  with 400 unless `tools.url` is a loopback http URL, `tools.token` is 16 to 128 hex characters, and `timeoutMs` is
  between 1000 and 600000. A timed-out or disconnected run is stopped with SIGTERM, then SIGKILL after 2 s. See
  [Models](models.md#run-request) for the run itself.
- For subscription installs, the release probe requests the configured runner's `GET /health` from inside the
  container and requires `{"ok":true}` within five seconds. API-only installs skip this request.
  The container and the host have separate loopback interfaces. A subscription install must provide a route from
  the core to the runner and a return route from the runner to the configured tool server. The runner health
  check covers only the first direction. The GitHub Actions runner used to deploy is a separate process.

![The host units, what triggers them and what they run](../diagrams/host-units.svg)

## Installation Modes

An install records its authority in the private Compose environment: `AIRA_INSTALL_MODE=standalone` for a new
portable install, or `legacy` for the established host-managed install. An absent value means legacy; an
unrecognized value is a deployment error. Discovery and updates never migrate this value implicitly.
Standalone uses only the API model transport. Core service readiness is not evidence of model readiness;
see [Models](models.md#standalone-model-readiness) and [System](system.md#standalone-service-readiness).
The legacy installation instructions below remain valid for existing host-managed installations.

### Public Installation Path

The advertised quick start clones the tag of the latest published release, never the default branch. The launcher comes
from that tag. The guide inside the tag is frozen; the guide on the default branch is the corrected one. A fresh
setup and `aira update` pull `stable`, not the tag. `stable` points to the most recently promoted release, so it can
differ from both the tag and the latest published release.

- **Commands:** the README quick start and `docs/INSTALL.md` use only what the named release has. The guide lists every
  other command in a sentence of the form ``**Not in vX.Y.Z:** `name`.`` A section about such a command starts with it.
- **Older releases:** `**Not in vX.Y.Z or earlier:**` marks what that release and every one before it lack.
- **Each release** changes the version in both documents.
- **The development checkout** is for contributors and may document commands the release lacks.
- **Upgrading:** `aira update` changes the core and never the host launcher. To upgrade the launcher, check out the newer
  tag and run its `./aira setup`, which keeps the installed image and never attaches, updates or restarts Hermes. It does
  start a stopped AIRA service.

`tests/install/public_path.py` is the check that proves this path with the public release. Exit 0 means every stage
passed, 1 a failure and 2 a blocked or interrupted run.

- **Disposable runner only:** the check runs on a GitHub-hosted runner and refuses every other machine, a self-hosted
  runner included, before it touches Docker (exit 2). No flag overrides this.
- **No cleanup:** it deletes no image, container, network, volume or folder. The runner is thrown away. Stopping the
  service is part of a tested stage.
- **Results:** every command's exit code, outcome, state and error code is asserted. A result that reports a running
  service must report `installed`. A running install must hold no `update.json` journal and run the image its manifest
  names. The printed dashboard URL and forwarding target must match the Docker mapping. The failed-probe stage also
  needs a receipt that the injected probe wrote, so a rollback for another reason never passes. A degraded setup blocks
  its stage.
- **Isolation:** `--work` inside an AIRA checkout is refused. The installed runtime must match the runtime built from
  the tag. Both release images are pulled by digest, and each image's `AIRA_BUILD_SHA` must equal its tag's commit.
- **Documents:** the check follows the published path with steps fixed in the runner and does not read the README or
  `docs/INSTALL.md`. The document test below does.
- **Output:** the report and the log hold fixed codes and allowlisted values only: no subprocess output, exception text,
  URL or path. Raw command output is never stored. `--report` must name a new file, which is created with mode 600.

The `public-install` workflow runs the check on a clean Ubuntu 24.04 runner when the check changes, and by hand after
every move of `stable`. It has read permissions only.

**The document test** is `tests/contract/install-documents.test.ts`, part of `check`. It reads both documents with a
CommonMark parser and takes every code block and code span. The parser of the release named in the quick start, fetched
from GitHub, judges each `aira` command in them. The first block of each install section must be exactly the clone of
that tag, `cd AIRA` and `./aira setup`. Only the guide may name a command that the release lacks, and only when a
`**Not in vX.Y.Z:**` line for that release lists it. Code in raw HTML fails. So a change that names a new release
passes only after its tag exists.

## Standalone CLI

The portable host launcher is a root executable `aira` backed by standard-library Python 3 modules.
It reads the selected install, not the source checkout or an unrelated Hermes profile. New installations
use the explicit standalone mode and existing ones remain legacy. The explicit
`aira dashboard --show-token` and `aira login` actions reveal the owner credential only to an interactive
installation owner TTY (including authorized interactive SSH); they never reveal it to JSON output, unattended
callers, logs or a subprocess argument. `aira login` prints it only in the fragment of a sign-in link, which the
browser never sends ([Owner Sign-In](#owner-sign-in)). The CLI reads the token file internally for protected
standalone probes, not a new authorization mechanism. Legacy owner credentials remain under their existing
authority. The complete host-command contract is extended here before implementing the installer.

Before a command sends the owner token to a local port, Docker must list the project with exactly this installation's
`compose.yml`. A copied installation carries the original's project name, so the name proves nothing. Without that proof
the command sends nothing and ends with `service_unverified`, which names that file. An extra Compose file, such as
`compose.override.yml`, or a moved folder fails the proof too. Only when Docker lists this installation's file beside
another one, the recovery is a command that recreates the container without the other. A copy and a moved folder look
the same and keep the old data path, so the recovery names only `--home` and moving it back. Meanwhile `aira status`
shows the service as unhealthy. A stopped service keeps its `service_stopped` error.

### Install Discovery and Host State

The default is `~/aira/`. If it is a source checkout rather than an install, use
`~/.local/share/aira/install/`. An explicit `--home` takes precedence over `AIRA_HOME`.
Otherwise use an owned locator at `$XDG_CONFIG_HOME/aira/cli.json` (fallback `~/.config/aira/cli.json`),
then the default candidates; conflicting plausible installations require a selection. Read-only commands
do not create a locator, manifest, lock or install directory. An install without a manifest but with the
established Compose, environment and config files is legacy. Adoption preserves the actual Compose project,
published ports, image, configuration and service state.

Version 1 `install.json` contains only `schemaVersion`, `installId`, `mode`, `project`, `management`
(`stable` or `ci`), `release`, `imageId`, `sitePort`, `corePort`, `uid`, `gid`, and `stage`
(`prepared` or `installed`). During preparation, image ID and the actual mapping may be unknown; candidate
ports are not committed as actual ports until verified. No credential or health status belongs in the manifest.
Reruns reconcile observed Compose state with the manifest; `repair_required` describes staged or mismatched state.
Any owned file write is private, atomic and fsynced; refuse symlink or unowned targets. Mutating operations
use the same bounded exclusive host `deploy.lock` as the updater. Read-only operations never take a write lock.

The installed launcher and runtime templates belong to the current owner under
`~/.local/share/aira/cli/` (versioned runtime), with an executable launcher in `~/.local/bin/aira`.
Publish a content-addressed runtime directory atomically before changing the launcher; verify an existing
bundle rather than rewriting its modules. A failed staging operation leaves the previous launcher usable.
Never modify shell startup or install system packages implicitly. The checkout launcher uses the same modules.
If PATH omits the installed command, print its exact path. Existing unrelated paths are not overwritten.

### Fresh Setup Transaction

Support native Linux amd64 and arm64, Python 3 standard library, rootful Docker with Compose v2 and a service
enabled at boot on a systemd host. Detect missing Python/Docker/Compose, permission denial, daemon failure and
unsupported host before provisioning; report remediation, not implicit sudo or group changes. Verify disk space
and writable owned installation paths. Detect Hermes separately; its absence does not prevent dashboard setup.
Normalize only Linux `x86_64`/`amd64` and `aarch64`/`arm64`; the local Linux daemon's native architecture must match.
Resolve the effective Docker context before daemon access. Refuse a conflicting `DOCKER_DEFAULT_PLATFORM`
even if a native child is also available in the local image store.
Standalone creation supplies its verified native platform to the Compose process, so a retained dotenv value
cannot change the platform selected by the generated Compose template.
Reject a mismatched or unknown image OS/architecture before starting a setup or stopping an installed service for
update. No emulation, remote Docker, Docker Desktop or rootless Docker support is implied by a native image.

Fresh portable installs use a standalone Compose template installed as `compose.yml`, a generated private
`.env`, the existing core config template with an absolute host data path, and a private `data/` directory.
Bind the two ports to loopback, keep `restart: unless-stopped`, and map the container process UID/GID to the
non-root installing user. Mount only the owned data and read-only configuration; absent host integrations
must not manufacture root-owned paths. The legacy template and existing host mounts remain unchanged.
No Docker socket in the container.

Reserve site port 9890 and core port 9881 by default; scan upward within 9881–9999, skipping the other
assigned port. Explicit `--site-port` or `--core-port` is exact or reports `port_conflict`. Docker bind
results are authoritative; retry a fresh automatic assignment up to three times when a concurrent listener
wins. Do not move committed ports on rerun or update. The fresh default image is
`ghcr.io/tolonglabs/aira:stable`; explicit `--image REF` may use a locally loaded candidate image for
integration tests (otherwise pull the specified reference). An incompatible image is a failed setup, not
a successful HTML probe. Pull under a bounded 20 minute budget, start within 60 seconds and verify health
within 60 seconds. No paid model probe.

Setup stages: discover and preflight; plan under lock; prepare/pull; start and verify; commit/report.
Keep private staged state after interruption; never delete prior user data to retry. Verify actual
published mappings through Compose, service health with the standalone readiness schema, and authenticated
`/owner-api/core/health`. On success commit actual ports and image ID. Check daemon boot enablement:
a healthy service without verified persistence stays running and returns `persistence_degraded` with
exit 1 and the actual URL. An explicit setup on an intentionally stopped install may start it; dashboard,
status and doctor report stopped without starting. A healthy legacy setup does not pull, rewrite inputs,
or restart the service. Existing management channel remains authoritative.

`aira dashboard` prints the mapped `http://127.0.0.1:<sitePort>/overview` URL. On SSH/headless, print
the mapped-port SSH forwarding example. Only a usable local desktop invokes the browser; `--no-open`
suppresses it. JSON and non-interactive invocations do not open the browser by default. The CLI discards
opener stdout and stderr so a launched browser cannot keep its output pipes open and cause a false timeout.
The opener exit itself is bounded to 15 seconds; failure is a warning after service verification.
Expose only private loopback access for the initial portable path.

### Owner Sign-In

`aira login` is the owner's one command for reaching the dashboard
([ADR-0218](../decisions/0218-sign-in-to-the-dashboard-with-a-host-cli-link.md)). It needs an interactive owner TTY,
like `--show-token`; JSON and non-interactive runs are refused with `owner_auth_failed` before any credential is read
or printed. It works in both modes with the mode's existing credential ([Site](site.md#owner-sign-in)): legacy
`~/.hermes/brain/.site-token`, checked by the host owner service, and standalone `<data>/standalone/owner.token`. A
stopped or unhealthy service is an error with the usual recovery. Otherwise it prints, in order:

1. The SSH tunnel, when the site listens on loopback and the CLI runs in an SSH session. It forwards the site's port
   number on both ends, so one URL works on the host and on the laptop, and it names the login user and the server
   address of this session from `SSH_CONNECTION` (with `-p` for a port other than 22). Through a jump host or NAT
   that address can be internal, so the output says to use the host name the owner normally connects to.
2. The sign-in link: the site's `/app/` path with `#token=<credential>`. Every dashboard entry serves `/app/`: the
   dashboard entry redirects it to `/overview`, and browsers keep a fragment across a redirect that has none.
3. The plain `/app/` URL, the credential file's path, and `aira login --new`.

A missing or unusable credential is never replaced silently: the error points to `aira login --new`, which works
even while the current credential is missing or rejected, because only `--new` skips the authenticated health check.
Standalone is the exception: an invalid credential at start-up stops the core, so restore it from backup first.
A credential with characters outside `[A-Za-z0-9_-]` cannot ride in a link, so it is refused with the same pointer.
`aira login --new` runs under the deploy lock. It writes a new credential of 32 random bytes as 64 lowercase hex
characters, mode 0600, to a temporary file renamed over the old one, never through a symlink. The old credential stops
working and every signed-in browser must sign in again. Legacy: the owner service reads the file on every check, so
the new credential works at once; the owner's operations site uses it too. A pending host settings edit is signed with
the legacy credential, so `--new` is refused with `settings_pending` until that edit is applied or discarded.
Standalone: the core reads the file at start-up, so the CLI restarts the `aira` service; if the restart fails, the old
credential is written back, unless the new credential already works (a restart that timed out can still have
started the core). Either way the CLI proves the new credential against the protected owner health route
before it prints the link, and reports `owner_auth_failed` if that fails. The tunnel uses
`-o ExitOnForwardFailure=yes`, so a busy laptop port fails at once; the output says to change the port in the tunnel
and the link. `aira dashboard` prints the same same-port tunnel and ends with a line pointing to `aira login`.

### CLI Results and Commands

Global flags: `--home PATH`, `--json`, `--non-interactive`. `--help` and `--version` are install-independent.
`aira agents setup|status|remove` follows [Guided Setup](agents.md#guided-setup).
`setup` takes `--site-port`, `--core-port`, `--image`, `--no-open`; `dashboard` takes
`--open`, `--no-open`, `--show-token`; `login` takes `--new`; `start` takes `--open` and `--no-open`
([Guided Start](guided-start.md)). `status` and `doctor` are read-only. Config, attach, logs,
and update follow their typed contracts as integrated, not generic file or host operations.
[Update notices](#update-notices) are `update` subcommands.

For non-streaming `--json`, stdout is one object with `schemaVersion: 1`, `command`, `outcome`
(`ok` or `error`), `operationId`, `state`, `checks`, `warnings`, and `dashboard` when observed.
State dimensions are independent: `installation` (not_installed, installing, installed, repair_required),
`service` (starting, running, stopped, unhealthy), `persistence` (verified, degraded, unknown),
`configuration` (setup_required, configured, invalid, pending_activation), `hermes` (not_detected,
detected, unsupported, disconnected, connected), and `chatbot` (inactive, ready, degraded).
Report the reason when unknown, incomplete or degraded; do not guess unavailable runtime fields.
An error includes `code`, `stage`, `operationId`, `retryable`, safe `message`, `recovery`,
`exitClass`, and a safe log reference. Human progress is on stderr; no raw subprocess output,
secret, token, environment or private chat identity. Stable exits: 0 success (including expected unconfigured
state and stopped status); 2 invalid arguments; 3 prerequisite/unsupported host; 4 conflict/refused;
1 operational failure, including rolled-back failure; 5 rollback failed/manual recovery. Identity and
actual health are observed, never inferred from the manifest or tag.

### Typed Configuration and Diagnostics Commands

`aira config get` reads the selected authenticated core's sanitized saved/applied state. In standalone,
`aira config set-model --role main|fallback --provider anthropic|openai-compatible --model ID
--base-url URL` saves the specified full role and preserves the other role, with optional
`--effort`, `--deep-effort`, `--input-price`, `--output-price`, `--cached-price` (nonnegative USD per
million tokens), `--image-input on|off`, and `--expected-revision UUID`. An omitted expected revision
uses a fresh readback. Only a core advertising `supportsImageInput: true` accepts an explicit image setting.
Reject this option for the media role, disabled roles and older cores before reading a key. Keep the setting on
an unchanged target and use provider defaults on a new target unless the owner explicitly sets the flag.
`--key-stdin` reads one bounded secret from stdin, `--prompt-key` uses a protected interactive prompt,
`--clear-key` explicitly clears, and `--disable` disables the selected role. The key is never an argument.
Empty key input retains the previous credential. A stale revision is a conflict, not an overwrite.
`aira config set-model --role media --provider gemini --model ID` follows the
[optional media role contract](dashboard-state.md#model-revision-authority). The CLI refuses an older
core before reading a key or writing. Base URL, effort and price flags are not available for media.
Main/fallback edits omit the media role.
`aira config activate [--expected-revision UUID]` requests the exact saved revision and waits up to
60 seconds for the applied readback. An observed activation failure preserves the previous applied revision.
A readback timeout returns nonzero without claiming rollback: the restart may still complete. Run
`aira config get` to determine the actual applied revision before retrying the same saved revision.
`aira config set-character --level global|type|chat --scope SCOPE --pack ID` uses the existing scoped
settings API and its revision check (global scope empty). Legacy config get and character setting use
their established protected authority; standalone model editing does not rewrite legacy host config.

`aira pack` uses the protected core Studio authority on the selected installation's loopback HTTP endpoint.
The [agent pack commands](site.md#agent-pack-commands) read or publish pack documents through the core;
no installation-state write or separate host pack writer is involved.

`aira doctor` returns ordered checks with `name`, `status` (ok, warning, failed, not_applicable),
`reason`, `durationMs` and `recovery`. Check runtime and Docker, selection and owned files, actual
Compose state/image/mapping, service and protected owner health, configuration/revision, persistence,
and Hermes compatibility/route. Required failures return nonzero. Expected unconfigured models and
missing optional integrations are warnings, not a false healthy chatbot. Reads do not start or
restart a stopped service, install software, contact a paid model, or send a message.

`aira logs --component setup|cli|core|gateway|update --lines N [--follow]` reads bounded redacted
recent events. Default is 50, maximum 1000. Setup/CLI/update use the private operation log; core
and gateway use the selected container's bounded log driver, normalizing allowlisted timestamp,
module/event, level and safe reason only. No raw log/exception, message or turn/chat identity is
printed. Missing sources return `component_unavailable`; stopped containers remain readable when
their logs exist. `--json --follow` emits one versioned event per line until interrupted; other
JSON commands emit one result object. The reader does not upload anything.

### Hermes Attachment Transaction

#### Separate Web Photo Activation

For a selected public Hermes v0.23.4 typed attachment, run `aira attach-web-photos --dry-run`.
Stop the selected gateway and run `aira attach-web-photos --apply --yes`; restart and verify the
separate outbound-photo readiness. The command requires the reviewed public source and helper
digests and an exact existing typed parent. It rejects unfamiliar overlays or shared profiles.
The old text, document, scheduler and inbound-media capability envelope remains unchanged.

To disable, stop the selected gateway and run `aira attach-web-photos --disable --apply --yes`.
This revokes new dispatch rights and retains the native journal and replay suppression overlay.
Restart the selected gateway and verify ordinary typed conversation. Do not restore an old core
or adapter generation while an owned image may be in flight. A portable restore does not carry the
live photo activation proof; reconnect explicitly before granting new photos.
The standalone updater refuses a binary switch or automatic rollback until the separate core
receipt records explicit revocation. A restored stale public marker can pass new ordinary events
through the verified typed parent, but cannot regain photo authority without a new connection.

For legacy owner mode, use the exact reviewed v0.19.1 gateway pin and the opt-in `legacy-photo`
patch only. Install the reviewed helper as `gateway/aira_legacy_photo.py` while the gateway is
stopped. Run the pinned-source patch check. The core reads a private `legacy-photo/route.json`
under its data root with schema version 3, active state, route ID, profile, `notBeforeMs` and the
ordered JPEG/PNG MIME pair. Use an independent owned gateway token, the exact route/profile and
the loopback core URL in the selected gateway's private service configuration. At activation or
after restoring an older snapshot, generate a fresh UUID and credential and set the cutoff to the
current time rounded up to the next second. Never restore an earlier activation marker or discard
the gateway's replay journal to resume an uncertain event. Verify paired, healthy ingress first;
if needed, revoke new grants, drain/settle and roll back the pair before resuming ordinary service.
The selected owner profile must use the independent, reviewed runner hook seam. Verify both the
public pin and the exact installed owner-patched source in a disposable fixture before activation.
For the source check, reverse the exact `autofetch-addressed` v2 patch in memory when present.
Keep it on disk. Reject partial or repeated edits and any unreviewed change to the seven source files.
For persona stickers on owned photo replies, upgrade the core first while retaining the original
route marker. With the selected gateway stopped and no owned dispatch in flight, replace the helper
with the fixture-verified revision, verify the existing native `sticker-media-type` hook, then add
`stickerReplies: true` to the private route marker and restart the gateway. On rollback remove that
field before restoring the older helper or core; retain the route identity and replay journal.
The updated standalone CLI recognizes each exact reviewed public helper pair without rewriting or
rotating an existing verified pair. It still negotiates no sticker capability for standalone routes.

For assistant text quote receipts on an existing owner-legacy v3 route, deploy the compatible core
first. The old helper's outcome-only text acknowledgements remain valid but establish no identity.
Preserve the route ID, profile, token, cutoff, sticker setting and journal. Drain all owned events and
acknowledgements into journal tombstones before stopping the selected gateway. Do not delete the
journal or change the marker to permit ordinary fallback. With the gateway stopped, install only the
fixture-verified `gateway/aira_legacy_photo.py` revision. Require the existing `legacy-photo` pinned
patch check and, where enabled, `sticker-media-type` check before restart. Restart its selected native
bridge with the verified bot-mode configuration. The owner core marker has no helper digest field;
the helper pair digest registry applies only to separately selected standalone attachments.

Rollback in reverse order: stop intake, drain all new-format text acknowledgements and settle claims,
stop the selected gateway, restore the original verified helper, check its matching source patch,
then restore the prior core if needed. Keep the additive database schema and all replay tombstones.
An older core cannot parse the new receipt field; never start the upgraded helper against it.
An older helper cannot read a pending new-format journal attempt, so a failed drain blocks rollback.
If a claim remains ambiguous, keep the compatible pair and journal until it settles or safely retires.

For ordinary native text receipts, upgrade the compatible core and additive schema first.
The exact owner fixture must exercise the ordinary final-reply and bridge send paths as well as
the owned route. Drain outstanding owned claims, stop the selected gateway, and back up the
reviewed live helper plus every source file touched by the legacy-photo patch. Install the new
helper, then apply the exact pinned `legacy-photo` revision; it can reverse the previously reviewed
patch in memory before applying the new one. No other owner patch is rewritten. Check the complete
pin and the existing sticker patch before restart. The route marker and photo journal stay intact.
On rollback stop the gateway and restore those exact backed-up files and helper together; the older
core can keep the additive receipt schema but will not use ordinary receipt identity. Its next successful
retention job conservatively discards ordinary native quote receipts, because the older pruner cannot
evaluate their window after a configuration change. New receipts are established after re-upgrade. A best-effort
ordinary receipt is never delivery authority, and losing it does not justify retrying a native send.

A core-only v3 resolver grammar change does not require a gateway-helper upgrade. Quiesce and
drain owned work before an intentional rollback. An older core may decline a frozen plan for
newly recognized wording, rather than reinterpret it as fresh authority; retain its ledger and
replay tombstones. Do not rewrite or clear the frozen plan to force a retry. Durable public
identification citations must remain valid under the previously deployed evidence parser.

For [held messages during a core restart](system.md#while-the-legacy-photo-route-is-on), only the helper file changes.
The `legacy-photo` patch revision, the route marker and the journal stay, unless the installed patch is older. The
[runbook](../RUNBOOK.md#install-the-corrected-photo-helper) has the one procedure for install and rollback. An older
helper reads the same journal. After a rollback the deploy defers again.

Run the [owner source fixture](harness.md#web-photo-route-and-model-checks) before deploying. Supply the
public pinned checkout and the separate seven-file reviewed owner baseline. Keep live profiles out of this test.

```sh
python3 tests/install/run_hermes_legacy_photo_fixture.py "$PUBLIC_PIN" \
  --python "$FIXTURE_PYTHON" --owner-baseline "$REVIEWED_OWNER_BASELINE"
```

Use the normal legacy image transaction, the [manual deploy command](../RUNBOOK.md#deploy-by-hand), to establish the compatible core before the helper change. On the stopped
gateway, copy the candidate helper to `gateway/aira_legacy_photo.py` and run from that candidate's
checkout:

```sh
python3 deploy/gateway/patches.py --hermes-agent "$OWNER_SOURCE" \
  --only legacy-photo --check --python "$OWNER_PYTHON"
```

The check must accept the exact existing patch and helper bytes. If it refuses, restore the old
helper before starting the gateway; do not apply an unfamiliar overlay or clear its journal.

#### Standard Version-Pinned Attachment

`aira attach-hermes --profile NAME --dry-run` checks the selected standalone install, pinned public
Hermes source tree, exact original or already-applied adapter file, profile scope and authenticated
route prerequisites without writing files, restarting, or contacting a real messaging account.
Optional `--hermes-dir PATH` and `--hermes-home PATH` select the public source checkout and profile root;
the ordinary defaults are the Hermes source beneath its default home and the default Hermes home.
A default profile with unrelated/multiplexed profiles is not automatically restarted; only an
independent selected profile is supported. Select an exact source revision from the finite
[standalone text registry](system.md#standalone-hermes-transport); unknown Git HEAD, unrelated tracked edits,
foreign consumer/adapter bytes or unverified profile scopes fail without changes. The ABI is not inferred
from a version range.

The candidate [typed protocol](system.md#standalone-typed-delivery) is selected explicitly with `--protocol v2`;
version 1 remains the default. Protocol migration has the same exclusive canonical source and prior-evidence
requirements as version migration. The core issues the route ID in the synthetic v2 handshake, and the final
private marker and host receipt retain that exact ID and negotiated capabilities. An incomplete or refused
handshake (including use against a v1-only core) rolls back the complete prior adapter transaction. The typed
candidate changes attachment files only while the selected gateway is stopped. A running profile refuses a
state-changing typed attachment before any writes: stock manual and supervised resume lifecycles are not yet
verified. A running identical attachment can read back the already verified files without mutation.
An unfinished v2 marker is present but inert for either reviewed adapter, so neither can fall through to Hermes.
Keep it inert until the
core receipt, helper/source, host receipt and selected service liveness have been verified. The final atomic
marker publication is the commit point; no fallible rollback after the new route can dispatch. On failure restore
the prior core receipt and source/helper while the gateway stays stopped and marker inert, then restore the prior
marker last. A concurrent start or foreign modification refuses recovery rather than replacing loaded code.
Abrupt interruption or a stalled core/filesystem can require private backup recovery; an expired handshake
prevents late dispatch, not an unbounded pause during a synchronous durable write.
No public compatibility claim until the actual adapter tests pass.

With `--protocol v2`, `--capabilities text,document` explicitly selects document delivery; `--capabilities text`
selects text only. A fresh v2 attach defaults to text, while an exact existing typed attachment preserves its
verified capability list if the option is omitted. V1 refuses this option. Capability change is a stopped
transaction with the same canonical exclusive source and prior-evidence rules as protocol migration. Keep the
exact previous v1 and typed-text helper bytes recognized; a text-only route retains that original typed helper.
Select `--capabilities text,document,receive-image,receive-audio,receive-video,receive-pdf` for the new
[direct-media candidate](media-pipelines.md#standalone-direct-media). This exact helper is distinct from
the previous text/document helpers, whose bytes remain recognized. An older core refuses the new
capability list; the existing stopped attachment transaction restores the prior state.

The scheduler generation appends `,scheduler` to the direct-media capability list. It additionally
patches the exact stock `plugins/platforms/whatsapp/adapter.py` (SHA-256
`a530a1d6c352afe5c38c3fa6ad988b0f715e54c977495bcedbbda4705ab947d6` on all three pins).
The unique startup anchor in `_attach_to_bridge` starts the retained poll task after the stock
message poll task; the unique `_shutting_down = True` anchor cancels and awaits it before teardown.
The helper uses the exact owning runner and published native adapter, the selected profile's marker,
and no ambient profile lookup. It waits for runner startup; no network work while detached, draining,
unpublished or multiplexed. Poll every five seconds; recheck scope before each claim and native send.
Both verified source files take part in the same backup, inert-marker write/revalidation and rollback;
older helper generations require the exact original lifecycle file. No live send is implied.

`aira attach-hermes --profile NAME --apply` is a deliberate apply; confirmation is required on a TTY,
or `--yes` with explicit non-interactive apply. The install must be standalone. Hold its shared deploy
lock and a bounded source-tree lock while modifying shared adapter source. Preserve the exact original
source and selected profile marker in an owned private backup under
`<data>/standalone/attach-backups/<operationId>/`. Verify source SHA/version and apply only the exact
reviewed adapter insertion plus its public helper module rendered with the exact adapter-version ID. Keep
the v0.23.4 helper byte-identical with the existing installation. Refuse any unfamiliar patch or helper.
For an operator-initiated version change, an explicit reattach may replace a previously known helper and
host record only if the owned old record, marker and authenticated connected route all describe the same
installation, source/root and selected profile, and the prior helper, host record and route versions agree.
Version-changing shared helper bytes are permitted only for the selected root's canonical, exclusive source
checkout, with no other profile marker under that root. The operator keeps this checkout exclusive; an
unproven shared/custom source refuses version migration without changes (fresh exact-version attachment
may still select a custom source). Different paths/profile, mismatched versions or partial/foreign prior state
refuse without writes.
Write the selected profile marker atomically. No legacy config, model/provider list, account credentials
or unrelated profile is edited. The selected gateway's existing service state is preserved: restart only
a running independent profile using its pinned Hermes command, and verify its liveness; a stopped
profile stays stopped with an explicit start instruction. Never start a second gateway for the same account.

Verify using the installed adapter's synthetic local handshake against the actual mapped core port,
not an arbitrary provider URL or a real message. Execute the selected rendered helper bytes for the
handshake, rather than the default template module. Authenticated readback must confirm both profile and the
selected exact adapter version. On failure restore the exact prior touched files
and service state, clear or restore the route receipt, return nonzero with safe recovery evidence.
An owned private `<data>/standalone/attach-host.json` records the pinned source and Hermes root paths and
selected profile and adapter version; doctor rechecks the exact source/helper/marker and liveness against that
record. It is not a credential or an
authorization source. A missing, moved or foreign source/marker cannot count as an installed route.
If rollback fails report exit 5 and the private backup location. The public adapter is limited to
ordinary WhatsApp text after Hermes admission; the legacy integration and its broader capabilities
remain unchanged. See [standalone Hermes transport](system.md#standalone-hermes-transport).

## Install

Run by the operator on the host, with each step that changes the host confirmed first.

1. Make `~/aira/` and `~/aira/data/`, mode 700. Copy `deploy/compose.yml` and `config.yml` in. Set
   `gateway.hostDataDir` to the data folder's absolute path.
2. Write `~/aira/.env`, mode 600: the secrets by name from `.env.example`, and `AIRA_PORT`, `AIRA_SITE_BIND`,
   `AIRA_SITE_PORT`, `AIRA_DATA_DIR`, `AIRA_IMAGE` and `AIRA_VERSION`. To let the core read the media members send,
   also set `AIRA_GATEWAY_CACHE` and `AIRA_GATEWAY_AUDIO_CACHE` to the gateway's media folders on the host, and
   `MEDIA_WATCHER_API_KEY` to the media model's key. Compose mounts each folder read-only. A variable left unset mounts
   an empty folder, `./unset`, and the core then refuses every media path.
   In `config.yml`, `media.gatewayDirs` maps each host folder to its mount. The repository's list is empty. The host's
   list is:

   ```yaml
   media:
     gatewayDirs:
       - { host: /home/user/.hermes/cache, container: /gateway/cache }
       - { host: /home/user/.hermes/audio_cache, container: /gateway/audio_cache }
   ```

   `host` is the path the gateway writes in its notes, so it must match that path exactly. `container` must match the
   mount point in `deploy/compose.yml`. See [Models](models.md#media-watching).

3. Get the image: pull the release, or, before the first release, build it from a checkout with
   `docker build -f deploy/Dockerfile -t aira-local:<commit> .` and set `AIRA_IMAGE=aira-local`,
   `AIRA_VERSION=<commit>`.
4. `docker compose --env-file .env up -d`, then poll `GET /health` until ready.
5. Verify the live site and run a marked synthetic turn through the deployed image with isolated storage.
6. Enrol the install in [host updates](#bootstrap).

## Deploy

A host-managed install installs public releases by itself ([ADR-0292](../decisions/0292-hosts-install-public-releases-by-themselves.md)).
Nothing connects to the host: a user timer reads the published releases, checks the next one and runs the installer that
the release image carries, `scripts/deploy-host.ts`. The host needs Docker, Python 3 and a systemd user manager with
lingering, not Node or Bun to update. Two optional parts run under the host's own `/usr/bin/node`: the dashboard
settings service (`aira-settings.service`) and the subscription runner
(`aira-runner.service`). A standalone install runs the same updater with its own installer.
[Standalone Automatic Updates](#standalone-automatic-updates) lists what differs.

The rule behind every step: **the running core serves until its successor has proved itself on a copy, and the switch
is one short step.** The gateway sends a request again for 14 seconds, so the port may be closed for at most 12.

### Release Image Payload

The image carries label `io.tolonglabs.aira.host=1` and the host tree in `/app/host/`, assembled by
`scripts/host-tree.mjs`, which fails on a missing file. It holds the compiled installer, guard and helpers, their two
packages, the install files, the host units, the built dashboard settings bundle and the host CLI. The updater copies the
image's own `node` into the tree. The installer, guard and helpers run with it; the host's Node is never used.

The label, the installer's options and result line, the record fields and the answer of `find.js` are fixed between
releases. A change to any of them raises the label, and older hosts then hold.

### Host Updater

The units carry the install's id, as the notice units do. The service runs `updater/current/aira update run` of this
install, never `~/.local/bin/aira`. It has `Type=oneshot`, `KillMode=process`, `TimeoutStartSec=90min`,
`Restart=on-abnormal` and `RestartSec=60`; the timer has `OnStartupSec=1min` and `OnCalendar=*:0/15`. Neither unit changes
after it is written. Only the updater writes the pointer `updater/current`, a link to a tree in `updater/trees/`.
Every `systemctl --user` call sets `XDG_RUNTIME_DIR=/run/user/<uid>` and drops `DBUS_SESSION_BUS_ADDRESS`.

| Command                                                         | Effect                                                           |
| --------------------------------------------------------------- | ---------------------------------------------------------------- |
| `aira update run`                                               | The timer's entry: recover, else look for the next release       |
| `aira update status`                                            | Timer, last run, age of an attempt, last good check and any hold |
| `aira update on`, `off`                                         | Resume or pause. Paused, the timer still recovers                |
| `aira update apply vX.Y.Z [--accept-gap] [--accept-photo-loss]` | Install this release. Naming it approves its holds               |
| `aira update bootstrap vX.Y.Z --digest sha256:<64 hex>`         | [Enrol](#bootstrap) an install                                   |

`on` refuses without lingering. `off` says when an update is under way; that one finishes. `apply` and `bootstrap` write
a request, start the same unit and follow it, so that an attended run has the same recovery as an unattended one. The
request is written under `auto.lock`, and refused while another one waits. It is removed by its id. A run drops a request
that an attempt or the last result already names, so that a crash never repeats an approval.

**One run**, under `updater/auto.lock` from start to end:

1. Wait up to 2 minutes for Docker. Remove a verifier container that an earlier run left, and try a pending
   [adoption](#adoption) again.
2. **Recover.** If a deploy journal exists or an attempt is open, run the installer with `--finish`, record the outcome
   and end. This needs no network, and happens also while paused. The tree comes from the attempt's own image. When that
   image cannot be inspected, or no attempt owns the journal, the verifier's image gets `--finish --settle`: it settles
   the journal and installs no host files, so a committed attempt stays **Committed, host work incomplete**.
3. Complete a committed release whose host work is unfinished, while its image still runs.
4. End when paused or inside a delay, unless the owner asked.
5. [Find](#finding-a-release) the next release. Write a hold if there is one, and end. Data of the install or a mount of
   its core inside `updater/` holds as `unsafe_storage`: nothing is unpacked or removed there.
6. Pull by digest. Require the label, the repository digest and the record's commit.
7. Find again. Anything but the identical answer ends the run; nothing of the release has run.
8. Copy `/app/host/` and `node` into a new folder `updater/trees/<tag>-<random>/`, and sync the files and folders to
   disk. A tree is never used again: recovery and an unfinished release copy a fresh one from the verified local image,
   so that no file changed on disk runs. No network is needed for that.
9. Record the attempt and count it. Then run the installer:
   `<tree>/node <tree>/scripts/deploy-host.js --release <file> --image-id <id> --from <running image id>
--record-url <url> --install <folder>`.

The installer inherits the `auto.lock` descriptor, so no other run acts while it lives; its own children do not get it.
The whole installer runs under a limit of 45 minutes that survives the updater's death (`limit.py`), and its output goes
to a file, so no broken pipe stops a switch.

**Outcome.** The installer writes `deploy-outcome.json` durably before it removes its journal.

| What the run finds                              | What it records                            |
| ----------------------------------------------- | ------------------------------------------ |
| A journal, or a lock timeout in this run        | The attempt stays open                     |
| A lock timeout that an earlier run recorded     | As `deferred`: nothing was changed         |
| `deferred`                                      | Not counted; the next try is an hour later |
| The new image runs, outcome `deployed`          | Done                                       |
| The new image runs, anything else               | **Committed, host work incomplete**        |
| `failed`                                        | Counted; after 3 the version is rejected   |
| The old image runs, `rolled_back` or no outcome | Rejected at once                           |
| Nothing runs                                    | The attempt stays open                     |

Committed releases with unfinished host work get `--finish` on up to 3 runs, then a hold that stays until they complete
or another release installs. Their committed outcome is written again before each try, because a later attempt replaces
the file; they are dropped only when another image runs. A downgrade rejects the version it left as soon as it commits. A
verified next release still installs. A rejected version installs again only by `apply`.

#### Adoption

After a complete install the state records the adoption as pending, in `adopting`. Adoption always runs from a tree
copied anew from the release's own image, never from the tree that installed it.

1. The new image runs `find.js self-test` without a network, and the new tree reads the state.
2. `updater/current` moves to that tree.
3. A local tag `aira-updater:verifier-<installId>` keeps the image from pruning.
4. The stored verifier image id moves, and `adopting` goes.

The entry stays until all of them agree, and holds the pointer it started from. An image that cannot be inspected, a
Docker call that fails or a tag that cannot be set keeps it for the next run, for 3 tries in all. A self-test that fails
ends it at once. An adoption that is given up puts the previous pointer back and keeps the old verifier. Something at
`updater/current` that is not the updater's own link is never replaced: the adoption waits until it is gone. `status`
shows it under `adoption`, and a failed self-test under `selfTestFailed`. The verifier runs by the stored id, never by a
tag. A missing image holds. Every verifier container carries one name of the install and is removed when it times out, and
again before the next run.

A run keeps the tree of `updater/current` and those an open entry names. It removes another folder in `updater/trees/`
only when that folder names itself in its `.aira-tree` file, which the updater writes first; anything else stays.

### Finding A Release

`dist/scripts/updater/find.js` runs in the verifier image with `--pull never --read-only --tmpfs /tmp --cap-drop ALL`, no
mount, no token and no variable of the install, for 120 seconds at most. It reads the public releases and answers one
JSON line. The records come from each release's `release-record.json`. One over 64 KiB holds. The fields the walk reads
are cached by digest, with nothing else inside `predecessor` and `operator`; the newest release's record is always read
as published now, and a hold empties the cache. A state that would be written over 3 MiB drops the cache first, then
shortens the held text, and at last replaces it. No held digest is dropped; a state that is still too large is refused
and the old one stays. The reader takes 4 MiB.

- **Up to date** only when the newest published release, by version and digest, is what runs here.
- Else follow `predecessor` from the newest down to the installed version and digest without a gap. The last link is the
  candidate. A missing link, a conflict, a gap or an incomplete list holds, with that reason. A gap names the release an
  owner could apply.
- Only the candidate's signature is checked, before anything of it runs: the issuer is exactly
  `https://token.actions.githubusercontent.com`, the signer is exactly this repository's `promote.yml` on `main` (the
  library matches a pattern, so the strings are compared too), the type is `release-ready/v1`, the subject is the image
  and digest, and the signed predicate equals the asset as a whole document without a repeated key. Every listed record
  must verify and be equal. The signed record must itself name what runs as its predecessor: an unattended run installs
  nothing else.
- A newest release with no record yet is still being published: no hold.
- A `Manual:` line in the signed record or in the release text holds. The text can add a hold and never removes one.
  Adding `Manual: withdrawn, …` withdraws a release. A seen hold stays in the state, by digest, until the owner approves
  it with `apply`. It is saved as soon as it is seen, also when the run then ends pending or fails, and also by
  `bootstrap`; at most 5 lines of 500 characters for each digest.
- A gap waits for the owner. `apply --accept-gap` goes over it or backwards, and says that a migration only promises that
  the previous release still runs. Going backwards also rejects the version that is left.

### Bootstrap

An install that has no updater yet is enrolled once, by the owner on the host, from a tree unpacked from the image. The
digest is verified on another machine first. `bootstrap` requires lingering, pulls by the typed digest, verifies the
record with that image, unpacks the tree, writes the units paused (`updater/auto.off`), and then installs over the known
gap through the same unit. A failed switch rolls back as any other, and recovery stays active. `aira update on` starts
the unattended updates.

`bootstrap` may cross the gap, but not a held release. A release with a `Manual:` line, one that asks to be
bootstrapped by hand included, is enrolled and then refused as `manual`. Do what the lines ask, then run the command the
refusal names: `update apply vX.Y.Z` of the launcher below `updater/current`, because the installed `aira` can still be
an older one, with `--accept-gap` when it says so. Only `apply` approves a held release.

### Prepare

Nothing here changes production. Any failure removes what the deploy made and leaves the running core alone.

1. **Target.** The release's public record must still be the exact bytes that were verified, and name this commit, else
   `superseded`. The check repeats before the freeze, after the backup of step 9, and as the last step before the kill.
   The last one takes at most 3 seconds; an error, a deleted release or other bytes abandon the switch. Before the lock, the `.env` read and any record, the install folder and every file and
   folder the deploy writes must be this user's own and not links (`unsafe_install`). The log and the lock are opened
   without following links. The data folder is the mount source of the running container. Neither it nor the recovery
   folder below it may be a link; backups and the removal of partial files go through the opened folder.
2. **Running core.** Exactly one running container, named by its id and start time from here on. With `--from`, which the
   updater always passes, anything else defers before any other step, also before first provisioning. Its image, `/data`,
   configuration and port mounts must equal what the installed Compose files resolve to, else defer as
   `install_drift`. No container at all is [first provisioning](#first-provisioning). Any other state defers.
3. **Image.** The updater pulled it. The installer gets its image id, and `--from` must be the image that runs, checked
   under `deploy.lock`, else defer as `image_changed`. `AIRA_BUILD_SHA` must be the record's commit.
   Tag the running image `rollback-<hex>`, so nothing can remove it. Containers are always checked by image id, never
   by tag.
4. **Room.** Free disk must cover two database copies plus twice the core's own stop threshold, else defer as
   `low_disk`.
5. **Rehearsal.** Take a verified online backup of the database into the private folder `deploy-rehearsal`, with the
   character packs, the agents gateway token and the new `config.yml`. Start the new version there in
   [standby](#standby), on a private port and its own network. Require health, the built page, the chat list, the owner
   dashboard and the synthetic turn. Measure the time from its start to its first ready answer. Then remove it and the
   folder.

   The owner service is a stand-in inside the container, never the host's socket. With `AIRA_DASHBOARD_ENTRY=dashboard`
   the core asks it about the token of every API request, so the site health check runs once the stand-in answers. With
   the classic entry it runs before the stand-in starts, because that API must answer without the owner service.

   Each run has a random id. Its Compose project name holds that id, its containers and network carry it in the label
   `aira.rehearsal.run`, and the folder's marker file lists it. A deploy removes only a container or network whose
   label names an id in that marker, and only a folder that has the marker or holds nothing but an unfinished one. It
   removes what a dead run left before the disk check of step 4. All scratch files, `.env` copies included, stay
   inside the folder. No configured host path may be inside the folder or hold it, else the rehearsal fails.

6. **Speed.** A new version that took more than 5 seconds to be ready defers as `slow_start`, because it could not
   switch inside the [outage budget](#outage-budget).

**Storage path.** The core must use `/data`. A `storage.path` in `config.yml` that resolves elsewhere, in the installed
file or the new one, ends the run as `unsafe_install` before anything stops: the checks would read another database than
the core does.

**Workers start last.** A core starts its research and memory workers only after both ports are open. So a new version
that never became ready has used no attempt of a job.

### Switch

7. **Idle.** Wait up to two minutes (`DEFAULT_WAIT_FOR_IDLE_MS`) for zero active turns. An unknown count is not zero.
8. **Arm the guard.** Write the journal, then start the [guard](#guard-and-recovery), before the first command that
   affects the running core.
9. **Freeze and look.** Check the image, mounts and ports again. Pause the exact container. Read its database for
   [open work](#open-work). Any open work, or a failed read, thaws the core and returns to step 7. Otherwise take a
   verified backup of the frozen database, at most 5 seconds. A backup that fails or is late defers at once, as
   `backup_failed`, and its partial file is removed, also by the next backup after a kill.
10. **Files.** Install the new `compose.yml` and `config.yml`, and select the version in `.env`, each with its original
    in the journal. The files must then resolve to the target image with the same data folder. The other host files
    wait until step 13.
11. **Replace.** Write the journal's `killing` phase. Inspect the container once more: the same id and start time, still
    paused. Else go back to `switched` and defer as `container_changed`. Someone who thaws it between this look and the
    kill is not seen: nothing on this host can close that gap. Kill the frozen container and wait until it is dead. Then
    [create, look and start](#create-look-start) the new version on the public port. It has 5.5 seconds from the kill to
    answer ready.
12. **Commit.** The first ready answer of the started container makes it live, and is written to the journal before
    anything else, also before the progress line. From then on no path replaces its image, in this run, the guard or a
    later one. The repair, provisioning, recovery and a rollback's start use the same rule. See [Identity](#identity).
13. **Host files.** Install the units, launcher and bridge. A failure restores these files and is reported as
    `deployed_host_files_failed`; the new core stays. Each unit gets back the exact state word of `is-enabled`, so a
    runtime enablement stays a runtime one. The restore is read back: if a file or unit still differs, the reason is
    `restore_incomplete` and an owner must look.
14. **Finish.** Check the site. Keep the previous image, remove older ones and append one line to `deploys.jsonl`. A
    site that does not answer is `deployed_site_failed`: a line in the output, not a rollback.

`--finish --settle` settles an open journal and stops there. `--finish --install <folder>` settles an open journal and,
when the committed release runs, repeats steps 13 and 14 without the removal of images. It never pulls, switches or
goes on to a deploy.

**If the new core is not ready in step 11,** list the containers and probe the port in the same look. A ready answer
commits it. If the listing fails, keep the journal and end as `rollback_failed`: an unknown core is never given up. Only
a look that succeeded and a probe that failed give it up. Then remove that exact container, confirm that it is gone,
restore the files of step 10, and create, look and start the previous version. It counts only when that container
answers. The previous version is left running even when it is slow. One minute (`DEFAULT_HEALTH_TIMEOUT_MS`) from the kill covers the
rollback and its start; after it the outcome is `rollback_failed`. A kill that has not taken effect is sent again by the
rollback. The frozen core is never thawed after the `killing` phase. No data is restored: a migration keeps the previous
release working. See [Persistence](storage.md#migrations).

### Identity

The script acts only on the previous container and on containers that it created and wrote to the journal before their
start.

- Any other container of the service that runs, or has run, is never success and never removed or thawed. The journal
  stays, and the run ends as `rollback_failed`. One that was only created holds nothing and is removed: a killed create
  leaves it.
- A ready answer on the port counts only when the container that was started is running with its published ports after
  the answer. When that
  cannot be read, a start that Docker confirmed stands for it. In the guard and recovery the container must be read.
- Only `exited`, `created` and `dead` mean that a container does not run. `restarting` is unresolved: no second version
  is started beside it, and a kill that leaves it has not landed.

### Create, Look, Start

Every start of a core in the switch, the rollback, the repair, provisioning and recovery is these three steps:

1. Refuse an unknown container and one that runs. Remove the rest, then run `docker compose create`.
2. Inspect it. It must be the only one, not running, with the expected image, mounts and published ports. Else remove
   it; it is never started. Write its id to the journal.
3. `docker start <id>`. A failed start is not repeated on that container, because Docker then runs it without its
   published port. After a start without a clear answer nothing is removed until a listing succeeded, and a container
   that runs with its port is treated as started: it keeps the rest of its window. Else it is removed, and steps 1 to 3
   run again while the port is not yet free. No retry begins after the deadline. The target of step 1 is read before every
   retry of the public start, and before every start of the repair and of provisioning.

`docker compose create` runs with `--no-recreate`, so a create that the daemon finishes late leaves a container that is
already there, such as the previous core that recovery started meanwhile.

The previous version's expected mounts and ports are those of the container that was running, kept in the journal.
Every Docker command is awaited, with an environment of its own that holds no variable that `compose.yml` reads from
the runner, except `AIRA_PORT`. At its limit its whole process group gets `SIGKILL`, and `limit.py` holds that limit
also when the deploy has died. Nothing is retried in the background. The daemon can still finish a request that the
killed command had sent. A late create is harmless, because it starts nothing, and step 1 removes it next time. A late
start can start only the one container this run verified, so the way back first removes that exact id and confirms that
it is gone.

### Outage Budget

The port is closed from the kill to the first ready answer. The budget is 12 seconds: 5.5 for the new version, 1.5 for
giving it up and creating the previous one, and 5 for the previous version's start.

- **Guaranteed:** no wait or probe of the new version passes the end of its 5.5 seconds. A version that rehearsed
  slower than 5 seconds is not tried.
- **Not guaranteed:** the 12 seconds, when Docker itself is slow, when the previous version takes more than 5 seconds to
  start, when the listing fails after the window, or when the deploy dies and the guard or the next deploy recovers.
  Nothing is killed to keep the budget.
- **Outside the budget:** the core is frozen before the kill, for a backup of at most 5 seconds and two reads of the
  target of at most 3 seconds each. The port accepts connections then, and answers none.

**No messages.** Nothing is sent anywhere. Alerts are lines in the installer's output and the unit's journal, written
after the outcome and the lock release. Nobody is told when a host waits or fails: `aira update status` and
`aira status` show it.

### Open Work

Each count has a limit, so none defers deploys for good.

| Work                                                                  | Counted while                        |
| --------------------------------------------------------------------- | ------------------------------------ |
| A running turn                                                        | Received less than 10 minutes ago    |
| An agent event receipt, which an explanation may still follow         | Under 30 seconds old                 |
| An agent epoch file that differs from the database, or cannot be read | Until the core is restarted          |
| An unanswered message, also one an interrupted turn gave back         | Received less than 10 minutes ago    |
| A research or memory job                                              | Its lease has not expired            |
| An autofetch run                                                      | Unfinished and under 2 minutes old   |
| An autofetch run with no media, whose notice may follow               | Under 1 minute old                   |
| An autofetch delivery key                                             | Not expired (10 minutes)             |
| An owner message dispatch with no outcome                             | Under 1 minute old                   |
| A claimed photo delivery                                              | Claimed less than 10 minutes ago     |
| A photo reply checkpoint                                              | Its dispatch deadline has not passed |
| A claimed agent card                                                  | Claimed less than 2 minutes ago      |
| An agent file upload                                                  | The upload has not expired           |
| A reserved agent message                                              | The message has not expired          |

A commit that the freeze caught in the write-ahead log, before its index, is also open work: the check reads the log,
because a reader of the database does not see that commit and the next start does. The thawed core finishes it.

The epoch rows are the one count without a time limit: a restart in that state ends all agent access, so an owner must
restart or repair the core. An explanation waits at most 20 seconds for its model.

### Standby

`AIRA_STANDBY=1` starts a core that serves the gateway and the site but no background work: no research, memory or
feedback worker, no scheduled snapshot, off-host copy or retention pass, no agents listener or sweep, and no gateway
file. Only the rehearsal uses it, on its copy. A core on the public port that reports `standby` is a failure.

The rehearsal mounts only its copy of the data and the new `config.yml`. Every other mount from the host is replaced
by an empty folder, so the real owner socket cannot be reached. The owner checks talk to a read-only stub inside the
rehearsal container, which answers only `GET`. So the rehearsal does not test the real owner service. Outbound calls,
such as to a model, are not blocked. A standby core starts no sender of its own, and only the checks call it.

The agents proxy is a separate Compose project that finds the core by name on the core's network. The rehearsal never
joins that network, and a deploy never touches that project or takes the core's project down.

### Guard and Recovery

- The guard is a small process that outlives the deploy. It holds no lock while the deploy lives. When the deploy ends
  without closing the journal, it takes the deploy lock and then keeps looking for two minutes, because a Docker
  command that was already sent can still land.
- Before the `killing` phase it thaws the recorded container if it is paused. From that phase it never thaws it: a
  paused one is killed again, and a version starts only when it is dead. One that runs unpaused was thawed by someone
  else and is left alone.
- If no core runs, it restores the files of step 10 when the journal is not committed, and starts the version that
  `.env` then selects. If a core runs, it brings the files of step 10 in line with that core's image. A core that once
  answered is started once more. If that start fails, a fresh container of the same image takes its place, and no
  other image ever does. The fresh one counts as the live core only when its start succeeded. A recorded one
  of that image that already runs is taken as it is.
- Recovery succeeds only when a recorded core answers ready. A running container is not enough. The first such answer is
  written to the journal at once, and so is the first one of a later container of the same image. A rollback does the
  same for the previous version. The run keeps that id also when the save fails, so it never acts on an older one. The
  save is made again at the next answer. Recovery removes the journal only when its last look at the files succeeded
  and the files select the image that answers. The guard never removes it.
- A target container may be replaced by the previous version only after this. It ran, under one id and start time, in
  every look of a whole window, and never answered ready. A failed look, of either kind, restarts the window; after two windows without a
  complete one the journal is kept. Recovery then pauses it and reads its whole log. Without a `core.accepting` or
  `core.ready` line, the journal names it as condemned and it is killed while paused. With a line, or a log that cannot
  be read, it is unpaused and the journal is kept. A condemned container is never unpaused. The core writes
  `core.accepting` before it opens its port. A log over 1 MB counts as unread, because Docker rotates logs. The previous
  version is never killed. What is left: a line that Docker loses would make a core that took work look unused.
- The next run finds an open journal before it does anything else. A committed one is closed. Otherwise it does what
  the guard does, and stops as `recovered` or `rollback_failed`.
- A journal is private, holds a hash for each file it covers, and is opened without following links. Its kind, `switch`
  or `provision`, fixes its fields. One that is incomplete, mismatched or names an unexpected path is refused, and
  deploys stop until an owner looks.
- A file that an owner changed after the deploy wrote it keeps the owner's content. Only the two version lines of
  `.env` go back.
- `--recover`, run by the owner on the host, deploys when the core is stopped. It refuses a core that is running,
  restarting, paused or unreadable.

### First Provisioning

With no container and no database, there is nothing to protect. Install the files, check the target, start the
version and check it. The data folder that Compose resolves must hold no database, else the run ends as
`unsafe_install`, and the image it resolves must be the staged one. If the process dies, the next run adopts a running container of the recorded image once it
answers ready. One that never answers is left, as `rollback_failed`. It is never killed. A dead run that left no running
container is cleaned up: its containers and files are removed, and nothing is started. A core that answers while the
failed run is cleaned up is kept. When the save of its id fails, it is made once more before the run ends.

### Deploy Limits

- A core that hangs in a turn, or a host without a working Docker, defers every deploy until an owner acts.
- If Docker takes longer than the budget to release the port or start a container, a message in that time can fail after
  the gateway's last retry. The sender then sees the gateway's failure line. Nothing on this host can hold the port
  before Docker releases it.
- An agent command is held by the gateway for up to 30 seconds, longer than the switch. A waiting agent client connects
  again.
- While the legacy photo route is on, defer as `photo_route_active` unless a
  [corrected gateway helper is live](#corrected-gateway-helper-evidence). An older helper drops every message of an
  authorized sender that arrives while the core does not answer, not only a photo request. The owner can accept that
  loss only with `--accept-photo-loss` on an attended `apply`.
- Logs name a failed command and its exit code, or a fixed category, never its output.
- A host that waits, fails or is down after a failed rollback is noticed only by someone who looks.
- After `rollback_failed`, [repair](../RUNBOOK.md#repair-a-failed-rollback) starts with `aira update run` and a look at
  the journal, `deploy-journal.json`. Only while it stays does the owner stop the core, by its container id with
  `docker stop <id>`, and run again.

**The rehearsal command** is `bun tests/install/host-upgrade.ts --candidate <release image>`. It runs the installer and the
updater unpacked from that image against disposable containers under constant synthetic traffic, kills them at the worst
points, and fails when a message is lost, repeated or answered twice. The model, the owner service, `systemctl`, the
published releases and their signature are fakes.

#### Corrected Gateway Helper Evidence

A helper that [holds messages](system.md#while-the-legacy-photo-route-is-on) writes `gateway-helper.json`, holding
`schemaVersion` 1, its `routeId` and its `profile`, beside its route credential, and rewrites it every 5 seconds while
its route is active and usable. The deploy proceeds only when `<data>/legacy-photo/gateway-helper.json` names the route
and the profile of `route.json` and was modified within the last 20 seconds. It reads the file at its start and again
directly before it freezes the core, and defers if the evidence is gone. No older helper writes the file, and a stopped
or rolled back helper stops refreshing it. A gateway whose `AIRA_PHOTO_TOKEN_FILE` is not in `<data>/legacy-photo/`
gives no evidence, so the deploy keeps deferring.

### Standalone stable update

The host CLI uses the same deployment transaction on a host without Bun or Node. A legacy or CI-managed install
keeps its existing updater and management channel: `aira update` reports that channel without changing it. Only an
installed, authenticated, running standalone stable install can enter the portable update transaction. An explicit
compatible local image is permitted for fixtures. The normal target is the public `stable` image.

Under `deploy.lock`, record the actual container image ID and mapped ports, pin the previous image to an owned
installation-specific local tag, pull the target without replacing the running container, and inspect its image
ID and `io.tolonglabs.aira.standalone-contract=1` label. A missing or incompatible label refuses the update before
service replacement. If the IDs match, report up to date. Pin the candidate to an installation-specific local tag,
so neither an external pull nor a moved registry tag can silently change the transaction. Wait at most 120 seconds
for idle; abort if not idle. Gracefully stop the old container and take a verified coherent private backup as defined
in [Persistence](storage.md#standalone-deploy-backup). If backup fails, restart the unchanged previous container.

Persist a private `update.json` journal before stopping, with the old and candidate image IDs, local tags, prior
image selection and backup ID (no credentials). Change only the two owned image-selection lines in `.env`; retain
the real ports, data, owner UID and all other configuration. Start the pinned candidate, check the actual image ID,
service and owner health and built dashboard using the setup verifier, and run the existing deterministic isolated
deployment probe inside the image in standalone mode. That probe uses a temporary database, example pack and fake
gateway transport, and never sends or invokes a real provider. Commit the manifest only after verification.

Any failure after stopping triggers recovery to the exact previous pinned image and verifies its health, owner
authentication and unchanged ports. Report `update_rolled_back` (exit 1), or `rollback_failed` (exit 5) with the safe
backup reference and journal retained. A later update first recovers an unfinished journal and never blindly starts
another candidate. A routine rollback uses current data; it never restores an older snapshot over later writes.
Do not prune images or mutate another project. Record the operation ID, stage, result and previous/candidate image
IDs in the bounded private update log.

### Standalone Automatic Updates

A standalone install can install public releases by itself
([ADR-0300](../decisions/0300-standalone-installs-update-themselves.md)). The updater is the
[Host Updater](#host-updater): the same units, state, lock, commands, [adoption](#adoption),
[release check](#finding-a-release), holds, attempts and limits. The transaction is the
[standalone update](#standalone-stable-update). The host needs Python 3, Docker and a systemd user manager with
lingering, not Node.

| What Differs      | Standalone Install                                                                                  |
| ----------------- | --------------------------------------------------------------------------------------------------- |
| Accepted install  | `standalone`, management `stable`, setup complete, run by its owner. A CI-managed one is refused    |
| Installed version | `version` of `/app/host/package.json` in the running image. `.env` names a channel or a local pin   |
| Release marker    | Labels `io.tolonglabs.aira.host=1` and `io.tolonglabs.aira.standalone-updater=1`, else hold `label` |
| Installer         | The release's own CLI: `python3 -I -B <tree>/aira update install`                                   |
| Journal           | `update.json`                                                                                       |
| Enrolment         | `aira setup` or `aira update on`. There is no `bootstrap`                                           |
| Extra holds       | `web_photos_active`: the separate photo capability is active                                        |

#### Standalone Installer

`update install` takes the host installer's options: `--release`, `--image-id`, `--from`, `--record-url` and
`--install`, or `--finish [--settle] --install`, never a mix. It takes all of them, and installs only for the open attempt that
`updater/auto.json` records for that version and image id. It writes `deploy-outcome.json` before it removes its journal: a commit
as `committed`, and as `deployed` once the WhatsApp runtime has moved. It prints the same result line. These options,
the line and the label are fixed between releases.

It runs the [standalone update](#standalone-stable-update) on the given image id and never pulls `stable`. Under
`deploy.lock`, the image that runs must be `--from`. Free space must cover the data that the backup copies plus 2 GiB;
it is checked before the last wait for idle turns. Each pin must still name its recorded image id before a container is
started from it. Before a pin is written, Docker must say what the name holds now: `No such image` for that name is the
only proof that nothing does. Any other failure writes nothing.

| What Happened                                                                   | Outcome                   |
| ------------------------------------------------------------------------------- | ------------------------- |
| Committed, and the managed WhatsApp runtime moved or there is none              | `deployed`                |
| Committed, and the runtime did not move                                         | `committed`               |
| Turns stay active, `--from` differs, too little space, or photos became active  | `deferred`                |
| The deploy lock stays taken                                                     | `failed`, reason `locked` |
| Anything else before the switch, a failed backup included; the old image serves | `failed`                  |
| A failure after the switch, and the previous image was restored                 | `rolled_back`             |
| The previous image was not restored                                             | `rollback_failed`         |

The [outcome rules](#host-updater) then apply, so a rolled-back release is never tried again by itself, and its
successor waits as a `gap`. `--finish` first recovers `update.json`, with the recovery of the standalone update. It then
moves the WhatsApp runtime to the running image, and never pulls or switches forward. With `--settle` it only recovers.
A finish whose result line is lost is read from `deploy-outcome.json`. For a manual update's journal the updater saves
that a recovery is under way, and clears the old outcome first, so that the finish it owes survives a kill.

**Recovery proves before it changes.** These rules hold for `--finish` and for the recovery of `aira update`:

- The journal's Compose project must list exactly this installation's `compose.yml`, or not be listed. Otherwise
  recovery refuses and keeps the journal.
- A replacement that was cut short leaves two containers. Only when the previous pin still names the journalled id, and
  there is exactly one container of each journalled image, both of this project and folder, is the unwanted one removed.
  Otherwise nothing is removed and the journal is kept.
- A journalled candidate is completed only when its pin, its container, the manifest and `.env` all name it. `committed`
  is recorded before the journal goes.
- While the separate photo capability is active, images are not switched. When nothing was switched, because `.env` and
  the container are still the previous image, recovery starts that container again, so that the owner can revoke it.
  A runtime that needs a new bridge bundle downloads it after the commit, and WhatsApp stays off until the move
  completes.

**A kill before the switch costs a try, not the release.** A home computer can be shut down at any moment. Before the
installer starts, the updater records the outcome `failed`, reason `interrupted`. Just before the installer stops the
core, it records `interrupted`. So a kill before the stop gets the usual 3 tries. A kill from the stop on leaves the old
version and rejects the release, as on a host. The host's rule does not change.

`tests/install/standalone-update.py` runs the updater and installer against real containers, with kills during the
switch. The releases, their signature, `systemctl` and lingering are fakes.

#### Enrolment and Removal

`aira setup` turns automatic updates on for a new installation. `--no-auto-update`, on `setup` and `start`, leaves them
off. Setup of an existing installation changes nothing about updates. There is no question to answer, so `setup` and
the [guided start](guided-start.md) say it in one sentence: AIRA updates itself, a message sent during an update may
stay unanswered, and `aira update off` turns it off.

`aira update on` enrols an installation that has no updater, and resumes a paused one. Enrolment takes the running
image: it needs both labels and a registry digest.
The manifest's user and group must be this account's. That image becomes the first verifier, its tree is unpacked, and the
units are written. It is trusted as setup trusts it, through TLS and content digests.

Without a systemd user manager, lingering, both labels or a registry digest, setup still finishes. It says in one
sentence that updates stay manual, and why. `aira update on` refuses with the same reason. An unsupported architecture
is refused by setup itself.

Enrolment takes what the timer takes: a complete stable installation, no open journal, and a running image that the
manifest names. It stays paused until the units and the verifier tag are in place, so a failure is never shown as on.
A failed enrolment puts back the state that was there and takes back only what it made itself. An `updater/current` that
is not its own link refuses. An interrupted enrolment never fails a finished setup.

`aira update off` pauses, and recovery keeps running. It pauses and succeeds also when the state is damaged. Only a
whole `schemaVersion` above the known one is newer; anything else is damaged.

`aira update remove` deletes the units, the verifier tag and what the updater wrote in `updater/`: its own files and the
trees that carry its mark. Anything else stays, with a warning, temporary files
of a write that was cut short included. It refuses without an enrolment, while data of the
install lies inside that folder, and while an update, unfinished host work or a request is open; it names the command
that settles it. It removes a unit only by the ownership rule of [notice units](#update-notices).

#### Manual Updates and Messages

`aira update` stays as before: it takes `stable` with no release check and no order, so it also passes a hold. A stable
install is enrolled when its updater state names a verifier or open work; a link alone proves nothing. There it holds `updater/auto.lock` and refuses with `update_running` while a run holds it. It first
settles an open attempt, and refuses with `update_open` when that is not possible. When no image is left to settle
with, because Docker says that both are absent, it records what the attempt made, drops it and takes over. A successful one ends unfinished host work. `apply` refuses
`--accept-photo-loss`. A commit that the timer recovers from a manual update's journal, and whose WhatsApp runtime did
not move, is kept as unfinished host work; its image does not become the verifier.

**Messages that arrive while AIRA switches are not counted, repeated or reported, and may stay unanswered.** Setup and
`docs/INSTALL.md` say so. The switch starts only with zero active turns. Nothing is sent about an update. Its state is
in `aira update status` and `aira status`.

#### Rejected Releases and Failed Checks

A rejected release stays the next link of the chain. When a newer release names it as predecessor, that successor is a
`gap`, and `aira update status` names `aira update apply vX.Y.Z --accept-gap` for it. A standalone installation sends
its rejected versions with the check, and the walk names the first successor that is not one of them. A host sends none.

A stopped core, data inside `updater/` and a Docker that does not answer are recorded as the reason that
`aira update status` and `aira status` show, until a run passes them. Discovery, settlement and completion set and clear
them alike. The state's schema is checked before a command does anything else, its lock file included.

#### What the Updater Deletes

Beside its own trees, the updater deletes only what it made itself: the local pins that its installer created, its
`deploy-recovery` backups, and the `ghcr.io/tolonglabs/aira@sha256:...` references of its own pulls. The state records
each by exact name. A reference is recorded only when it was absent before the updater pulled it.

After a run that ends `deployed`, it keeps those of the last two committed updates and deletes the rest, those of failed
attempts included. It deletes nothing while an attempt, a journal or unfinished host work is open. It never deletes:

- a pin that `.env` or `update.json` names, or a backup that `update.json` names;
- a reference whose image runs, is the verifier, is selected by `.env`, has a container, or is named by an open attempt,
  adoption, finish entry, journal, hold or one of the two kept updates.

Docker answers that a name is there, that it is not, or nothing certain. On an uncertain answer, or an `.env` that
cannot be read, a run deletes nothing: everything is read before the first deletion. A run makes at most one such
cleanup. A name that is confirmed gone leaves the record. Backups include the staging folder of a backup that was cut
short: a real folder named `.<backupId>.<8 characters>.staging`, as the backup makes it. Beside a published backup, or
for a committed update, a folder of that name is the owner's and stays. An attempt that ends without a deployment has
only its staging folders removed, without waiting for one. A deletion that did not happen is tried again on later runs.

A pin alone does not free a pulled image, because its registry reference still holds it; the removal of that reference
does. Removal is plain `docker image rm`, never forced. What a manual update made stays, and nothing is pruned by
pattern. A deletion that fails stays recorded for a later run and never fails the update.

#### An Older Launcher

An update does not replace the installed launcher. When `updater/auto.json` has a newer `schemaVersion` than a launcher
knows, every `aira update` subcommand of the updater refuses with `updater_newer` and names
`<install>/updater/current/aira`, which is current.

### Update Notices

An owner can opt in to notices ([ADR-0265](../decisions/0265-offer-update-notices-that-only-the-cli-shows.md)), also beside
[automatic updates](#standalone-automatic-updates). Without the opt-in nothing is sent for notices: with no `notices.json` in the install, only an explicit `check` sends a notice request, and
there is no schedule.
Setup, a launcher upgrade and `aira update` never turn notices on. A notice never pulls, restarts, edits Hermes or sends
a message. A notice never switches the core.

All commands are `aira update notices <action>`, with the usual `--json` envelope (field `notices`) and exit codes:

| Action                      | Effect                                                                          |
| --------------------------- | ------------------------------------------------------------------------------- |
| `status`                    | Shows mode, installed and offered release, source, last result and next check   |
| `on`                        | The explicit yes to one daily systemd user timer for this installation          |
| `on --on-use`               | The explicit yes to a check during `aira status`, at most once a day, no timer  |
| `off`                       | Removes this installation's timer and `notices.json`, pin and snooze included   |
| `check`                     | Checks now, in any mode, and ignores backoff                                    |
| `pin vX.Y.Z`, `pin --clear` | Offers no release other than the pinned one. It does not restrict `aira update` |
| `snooze 1`, `7` or `30`     | Hides the notice and sends no scheduled or on-use request for that many days    |

- **Eligibility.** `on` and `check` need an installed, running standalone stable installation whose container runs
  the committed image. Otherwise they refuse with `legacy_install`, `ci_managed`, `not_installed`,
  `install_incomplete`, `repair_required`, `service_stopped`, `install_ambiguous`, `docker_unreachable` or
  `unsupported_platform`.
- **Timer.** Units are `aira-notices-<installId>.service` and `.timer` under the user's systemd folder, so a second `on`
  rewrites the same pair. The timer is daily, with a fixed random delay of up to 24 hours, and catches up one missed
  run. The CLI never enables lingering and never uses `sudo`. Without lingering the timer runs only while the owner is
  logged in, and `status` says so. It needs the installed launcher; a checkout run refuses with `launcher_required`.
- **No timer possible.** Without a systemd user manager `on` refuses with `user_manager_unavailable`, and with a Docker
  context that is not local with `docker_not_local`. Both name `on --on-use`. With a remote context the CLI asks that
  daemon nothing, so the installed release is unknown. For a remote host, run the CLI over SSH on the host itself.
- **Uninstall.** Run `aira --home PATH update notices off` before or after removing the install folder. A unit is
  removed or replaced only when its service file was read and names that folder, or a folder that no longer exists.
  Otherwise it is left and the output says so. The only candidates are `aira-notices-<installId>`; when `install.json`
  is gone or unreadable, a unit of that name form is removed only if it names this very folder, and no file in the
  folder is touched. An unreadable `install.json` beside a `notices.json` makes `off` fail with `opt_out_incomplete`. A
  folder whose lookup fails does not count as gone. Until `off`, a timer of a removed install sends nothing.
- **Failed reload.** A repeated `on` that cannot reload puts the units that it found back.
- **Older launcher.** Reinstalling a launcher without notices leaves the timer, and each run of it then fails with
  `invalid_args`. Run `off` first.
- **Concurrency.** Changes run under `deploy.lock`, and a whole check under `notices.lock`, so a second unattended check
  stands aside. An unattended check reads the mode again before its first request. No check saves anything when it finds
  an `update.json` journal or a taken deploy lock, before or after its requests; it reports `busy`. An `off` during the
  requests of any check, an explicit one included, lets them finish, and nothing is saved.

**What A Notice Verifies.** The host has no Bun, Node, `gh` or cosign, and [`aira update`](#standalone-stable-update)
checks no signature: it trusts TLS to `ghcr.io`, content digests, the contract label and the native platform. A check
therefore does **not** verify the signed [promotion records](#exact-promotion), and every notice says
`signature: not_checked`. It reads, over HTTPS only:

1. The `ghcr.io/tolonglabs/aira:stable` index. Its digest is computed from the received bytes, and it must hold a
   child for the native platform.
2. `release-record.json` of the latest GitHub release. Its version, tag, commit, channels and published destinations
   must agree with each other, and its digest and both platform children with point 1.
3. Only when the installed commit is not that release's commit: the repository's tag list, to name the installed
   version. The image itself carries the commit (`AIRA_BUILD_SHA`), not the version. A list that puts the offered
   version at another commit is a disagreement.

A notice says `available` only when the offer is known to be newer than the installed release, or another image of
the same version. It says `unknown`, with a reason, when the installed version is not known, the image changed since
the last check, or Docker cannot be asked. A failed request keeps a version that was already known for the same image.
After `aira update`, run `check` or wait for the next one.

A notice does not check the contract label; `aira update` checks it before it interrupts the service.

**Failure.** The requests of one check together take at most 20 seconds, the name lookup included, so that is the most
they add to `aira status`. Each answer is bounded to 256 KiB, redirects go only to GitHub's release asset hosts, and
no request carries an installation id, address or other identifying value beyond what HTTPS itself shows. An
unreachable or malformed answer keeps the earlier offer, records the result and delays the next scheduled or on-use
check by 1, 2, 4 and then 7 days at most, each less a random part of up to 12 hours. A missing release or record, or a
record that disagrees with `stable`, withdraws the offer. An offer that no successful check confirmed for 7 days
expires. A tampered, linked or foreign `notices.json` is refused with `config_invalid`; `off` removes it.

**Where It Shows.** Only in `aira status` warnings and `aira update notices`. No dashboard part and no WhatsApp message.

**With Automatic Updates.** Notices do not change. An opted-in owner can still be told about a release that the updater
has not installed yet, or holds. `aira update status` says which, and names the command for a hold.

**Launcher Identity.** `aira --version` and `notices status` report the release of the checkout that built the launcher
and the launcher bundle digest, or `checkout`.

`python3 -m unittest tests.cli.test_notices -v` is the drill. It uses temporary homes, a fake user manager and a
loopback release source.

## Shadow Period

Not run. Cutover went ahead without this period and without the staging rehearsal (decision 2026-11-17). NFR-8
still requires a shadow period, so this section stays as the contract for one. Before cutover, the new core runs
beside the old one.

- The new core listens on a second loopback port. The old core keeps port 9881 and keeps answering every chat.
- A tap copies each real gateway request to the new core (**Spike S-5**). The new core runs the full turn, including
  memory writes into its own database, and records it. Its reply is discarded.
- Each day the operator compares the two: latency, failures, tool calls, and a sample of replies side by side.
- Exit conditions: the latency targets in the PRD are met, no unexplained failure remains, and the memory simulator
  and all gates pass on the release to be cut over.

## Cutover

One switch, one night, all chats. Start at 00:00 Malaysia time.

| Step | Action                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Check Before Continuing                                                                 |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| 1    | Confirm no turn is in flight. Pause the gateway's scheduled sends                                                                                                                                                                                                                                                                                                                                                                                                                                              | Idle for 2 minutes                                                                      |
| 2    | Stop the old core. Back up its memory stores, the gateway config and the binding file                                                                                                                                                                                                                                                                                                                                                                                                                          | Checksums recorded                                                                      |
| 3    | Run the memory and settings migration: dry run, read the report, then the real run                                                                                                                                                                                                                                                                                                                                                                                                                             | Report reviewed, no unassigned fact imported                                            |
| 4    | Empty the gateway's fallback provider list. Set `WHATSAPP_SCOPE_STAMP=1`, `AIRA_HOST_DATA_DIR` and `skills.creation_nudge_interval: 0`, and confirm `cron.wrap_response: false`. Back up and replace the two gateway helper modules. Install and start `aira-schedule.timer`. Tag the listed gateway jobs with `deploy/gateway/jobs.py --tag`. Run `deploy/gateway/patches.py` on the live tree, `--check` first; the gateway restarts its bridge because `bridge.js` changed. Point port 9881 at the new core | Health endpoint ready. A test turn carries a scope marker. No `gateway_unmarked` record |
| 5    | Send test messages from the operator's own DM and one test group                                                                                                                                                                                                                                                                                                                                                                                                                                               | Replies, sticker, a command, a tool call, a memory note                                 |
| 6    | Resume scheduled sends                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | One reminder fires correctly                                                            |
| 7    | Watch the turn records until the first real morning turns succeed                                                                                                                                                                                                                                                                                                                                                                                                                                              | No failure record of an unknown kind                                                    |

## Rollback

Available at any step and for as long as the old stores are kept.

1. Stop the new core.
2. Untag the gateway jobs with `deploy/gateway/jobs.py --untag`. Restore the gateway config, `.env`, job file and helper module backups. This restores the fallback list, turns the scope
   stamp off and gives the old core its own bubble and failure modules back.
3. Start the old core on port 9881.

The migration only reads the old stores, so the old core starts with the memory it had at step 2. Messages handled
by the new core since cutover exist only in the new database; the rollback record lists them.

## Configuration

| Key                   | Default | Effect                                                         |
| --------------------- | ------- | -------------------------------------------------------------- |
| `gateway.hostDataDir` | empty   | The data volume's path on the host. Start-up fails while empty |

### Optional Treg Searches on Hermes

1. Create an additional key for AIRA in [Treg API keys](https://treg.to/app#orgs/keys).
   It can be revoked separately. It shares the account's permissions and billing limits.
   AIRA calls fixed HTTPS routes directly. It needs no Treg CLI, agent skill or MCP server.
2. In System Settings, Credentials, set `TREG_TOKEN`. For a manual install, put it in the
   private core environment file with mode 0600. Never put a key in `config.yml` or chat.
3. Open Core Configuration and filter for Treg. Each option defaults to `off`. Set
   `social.discovery` to `treg` for [social posts](tools.md#social-discovery), or
   `search.fallback` to `treg` for [web recovery](tools.md#optional-web-search-fallback).
   Web recovery requires `search.provider: exa` and `EXA_API_KEY`. Save and apply changes.
4. In an enabled chat, search for a public topic on one supported network. Expect up to three
   links. Paste one back to use autofetch if enabled. A post may have no downloadable media.

AIRA sends only the checked query to the selected route at `https://treg.to/call/` with
`X-Treg-Token` in the header. Threads puts the query in the URL. The other six routes use
JSON bodies. Each route uses the `:free` suffix. Availability, quotas and free terms can change.
There is no automatic switch to paid Treg calls. Existing providers retain their own costs.

For failures, check the credential, the two switches and the chat's search and platform settings.
[Privacy checks](tools.md#search-privacy) run even with Treg off. A failing Treg route
[pauses independently](tools.md#treg-availability). A healthy Exa search never needs Treg.

To rotate, save and apply a replacement, verify a search and revoke only the retired dedicated key.
To disable Treg, switch both options off and apply. Remove the credential if unused. Before a
manual downgrade, remove configuration keys unsupported by the target version. The defaults
for `search.privacy` and `search.tregCooldownSeconds` require no file edits.

### Owner console release checks

A deploy checks the owner-facing site listener, a built page, the core chat schema and the routed owner API.
The synthetic gateway check must exercise the intended turn branch. A previous deployment counts as restored only
when its health checks pass. Preserve host-specific configuration, write credentials atomically with private file
permissions and require a fresh verified snapshot before a version change.

The built updater includes `offline-snapshot.py` beside its JavaScript entry point. When the core is unavailable,
the host runs this helper against the container’s data mount and verifies the backup with SQLite. After a verified
copy, it removes offline snapshots older than 14 days.

The timer skips a `sha-*` installation managed by main-branch CI. A version-tagged installation follows releases.
An unreachable owner console records `owner_console_failed`. An isolated turn failure records `synthetic_turn_failed`.
Install the release timer in the gateway owner’s systemd user manager so its checks use that owner’s site token.

### Dashboard entry recovery

The preview at `/app/preview/overview` serves the candidate before the switch. From a checkout of the candidate on
the deployment host, record the installed image ID and use the entry switch helper:

```sh
release_image=$(docker inspect --format '{{.Image}}' "$(docker compose --project-directory ~/aira -f ~/aira/compose.yml ps -q aira)")
python3 scripts/dashboard-entry.py --install ~/aira --expect-image "$release_image" dashboard
```

To restore the classic entry, pass `classic` to the same command with the recorded image ID and reopen
`/app/`. The helper holds the deployment lock, verifies the current image and Compose selector, records
a fresh SQLite snapshot, and saves pack/config backups under `~/aira/dashboard-recovery/`. It changes
the entry key atomically and recreates the same service with pulling disabled. Failed health, owner or
entry checks restore the prior environment and service. Keep writes since cutover in place.
Use the private listener's explicit IP and port for the probe; loopback is also supported.

The deployment probe accepts the classic HTML response or the exact same-site redirect to `/overview`. It verifies
chat and host dashboard responses with the owner header. A private site health challenge requires the same owner
credential. The probe sends credentials only to the configured site and refuses further redirects.

Record the running image ID, service health, private entry responses and snapshot identifier before changing
the entry. Revert the switch on an owner lockout or authorization failure, incorrect state readback, ambiguous
duplicate submission, failed health or cold-link checks, or sustained regression beyond the
[measured limits](dashboard-routes.md#legacy-performance-baseline). Recheck health and the classic routes.
Keep the current database and packs. Open snapshot copies separately to investigate or reconcile a failed write.

On 2026-11-24 the previous image passed an isolated dev2 recovery rehearsal at schema 17. The test used the
bundled example character, image configuration and synthetic chat rows. The verified online SQLite snapshot
contained one pre-snapshot row. Reopening the working database retained both rows, including a later write.
Restoring the copied pack card and configuration reproduced their original bytes. The temporary container
had no network or production mounts. Repeat the rehearsal on the installed candidate before cutover.

### Dashboard staging rehearsal

The [preview deployment](https://github.com/TolongLabs/AIRA/actions/runs/45263573904) installed
`54a64c6216cfcbba741dc3111beea426148b6f05` with the classic entry selected. Chrome signed in on the
private host and loaded all seven preview destinations and the protected health endpoint. It recorded zero
asset failures and zero uncaught exceptions. An unbound synthetic character copy exercised create, edit,
stale rejection, unchanged save and readback. The two mutations produced two audit records. The probe
retired the fixture and verified its endpoint returned 404.

An isolated container from the installed image opened a data-free copy of the installed schema. It applied
zero migrations at schema 17. The verified online snapshot contained the first synthetic row. Reopening
the working database recovered both rows, including the later write. The rehearsal also restored the copied
pack and deployment configuration byte for byte. The [cutover issue](https://github.com/TolongLabs/AIRA/issues/372)
records the canonical-entry checks, observation window and installed release.

On the [installed dashboard](https://github.com/TolongLabs/AIRA/issues/372#issuecomment-7114777151),
the owner drill switched from dashboard to classic and back while preserving a synthetic pack revision and both
audit rows. The [observation record](https://github.com/TolongLabs/AIRA/issues/372#issuecomment-7114993525)
covers twelve probes over ten minutes, the installed Chrome task cycle and the isolated next-turn check.

# Git Workflow

Every change to this repository travels the same path: a branch, small commits, a pull request, a review, resolved
conversations, a rebase merge, and a deleted branch. Nothing reaches `main` any other way.

Names follow [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/) everywhere they appear — commit
subjects, issue titles, and pull request titles — so that one glance at any of the three tells you what kind of change
it is.

Contents:

1. [The loop](#the-loop)
2. [Testing claims](#testing-claims)
3. [Review record](#review-record)
4. [History on main](#history-on-main)
5. [Issues](#issues)
6. [Naming](#naming)
7. [What enforces what](#what-enforces-what)
8. [Secrets](#secrets)
9. [Setting it up](#setting-it-up)

## The Loop

1. **Branch.** `git switch -c <type>/<short-description>` off an up-to-date `main`.
2. **Commit small.** One reason to change per commit, and every commit builds on its own. A commit that needs the word
   "and" in its subject is two commits.
3. **Push the branch.** `git push -u origin HEAD`. The ruleset refuses a push to `main`.
4. **Open a pull request.** `gh pr create --fill-first`, then check the title. Not `--fill`: on a branch with more than
   one commit that takes the title from the branch name, which is not a conventional title. `--fill-first` takes it from the
   first commit, which may not describe the whole branch, so pass `--title` when it does not. The body follows
   `.github/pull_request_template.md`, and `scripts/pr-header.ts` checks it. See [Testing Claims](#testing-claims).
   Never turn on auto-merge.
5. **Review.** Get an independent verdict on the full diff at its exact head and base. For an outside contribution, a
   person who did not write it reviews it. For a maintainer's or agent's change, a separate read-only reviewer session
   may do so; call that a machine review, never an approval. A comment, a label, the author's own check or
   approval to run a fork's workflows is not a verdict. A new head, a new base or a changed file voids it.
   Generated graph and release pull requests follow the same rule.
6. **Resolve.** Every review conversation must be marked resolved before merging.
7. **Merge and delete.** With a current verdict, every required check green and the base unchanged, run
   `gh pr merge --rebase --match-head-commit <sha>`. The branch deletes itself. Compare the landed tree with the
   reviewed one, and watch the `main` run, its [rehearsal](../trd/deployment.md#release-rehearsal) included.

## Testing Claims

- **Not tested.** Each item in the `Not tested` row links a follow-up issue, such as `(#123)`, or the row says `None`.
  Separate items with `;` or `<br>`. `scripts/pr-header.ts` checks this. Release, dependency, graph and prose-only pull
  requests are exempt.
- **Link types.** A social link type counts as supported after one real link of that type has been read from dev2, by
  a reply and by autofetch where it applies. A pull request that adds or changes a type records that read, or lists it
  under `Not tested`. [`bun run live:social`](../trd/harness.md#social-link-check) reads the known cases.

## Review Record

A verdict counts only as a complete review record that still matches the pull request. The record is a JSON file kept
outside the repository. `scripts/review-gate.ts` collects the facts, decides, and compares what landed:

```sh
bun scripts/review-gate.ts facts --pr <n> --out ~/facts-<n>.json
bun scripts/review-gate.ts check --pr <n> --record ~/record-<n>.json
bun scripts/review-gate.ts landed --record ~/record-<n>.json --commit <sha on main>
```

- **Facts** come from GitHub and Git, never from the reviewer: repository, number, author, latest pusher, full head
  and base commits, the tree a rebase merge would produce, the changed files, and a digest of the review policy on the
  base commit.
- **The reviewer adds** who they are (a person's login, or a machine session's role, session id and job id, all
  three), the changed interfaces, the tests they relied on, the strongest counterexample they tried, open findings,
  and `pass` or `reject`.
- **Input is strict.** The record is a regular file of at most 1 MiB with no key repeated in any object. A repeated
  command option is a usage hold. `facts` creates its output and refuses a path that exists, a link included. Keep
  both files outside the checkout: the branch under review controls what is inside it.
- **Names are exact.** Refs, paths, repositories and logins are compared byte for byte. The reviewer's login is the one
  exception: GitHub ignores its case, so it is compared without regard to case. A record, or output of `gh` or `git`,
  that is not UTF-8 holds.
- **Policy** is this document, `scripts/review-gate.ts`, `scripts/pr-header.ts` and the workflows. The three files and
  both workflows named below must be regular files on the base, and no policy file name may hold a control character.
- **The latest pusher** comes from the newest branch activity, which must be a `push`, `force_push` or
  `branch_creation` that made this head.
- **Conversations** are listed once each, within 30 pages.
- **`check` reads the live state again and holds by default.** It answers `proceed` only when every fact is unchanged, the
  verdict is `pass` with no open finding, the reviewer is independent, all six required checks passed on that head, no
  conversation is open and GitHub reports the pull request mergeable.
- **One snapshot.** The check evidence, the latest pusher, and the pull request with its base and conversations are
  read, and all of them are read again before the answer. The first pusher read follows the first conversation page. The
  second read takes the jobs before the workflow runs, so a rerun between those two calls is seen. The pull request is
  the last call. Any difference, a new push by the same person included, holds with `changed_during_check`.
- **What stays unseen.** The reads are separate calls, so they are not one instant:
  - a push away and back before the first pusher read, or a change undone between two reads that then agree;
  - a change on an earlier page while a later one is read, for conversations and for the REST lists of check runs,
    workflow runs and jobs;
  - any change after the item's last read.
- **After `proceed`.** It is valid only while base and head are unchanged. The merge command must pin the head
  (`gh pr merge --match-head-commit <sha>`), which does not pin the base, the checks or the conversations. The tool does
  not merge.
- **What is trusted.** GitHub and Git are trusted to answer well formed, and the record file is trusted not to change
  while it is read. The tool does not defend against either.
- **A check comes from its workflow, not its name.** `check`, `site`, `scan`, `image` and `images-ok` are jobs of
  `.github/workflows/ci.yml`; `PR header` is a job of `.github/workflows/pr-header.yml`. Each is read from the current
  attempt of that workflow's newest `pull_request` run for the reviewed head and branch, for this pull request where
  GitHub names one. A same-named check from anywhere else, two candidates, a newer run listed without its branch or
  repository, or an incomplete or miscounted list holds. A run that names another pull request is never an allowed
  source, however old it is.
- **Independent** means a person who is neither the author nor the latest pusher, or a machine session other than the ones
  that wrote or integrated the change. An outside contribution needs a person. A machine pass is a machine review. The
  owner still decides to merge.
- **These never count:** a comment, a label, approval to run a fork's workflows, a check from an unexpected source, a
  skipped or missing check, or a record that names another pull request.
- Release, graph, urgent and mixed changes follow the same rule. After two rejected rounds, the owner decides how to go on.
- **`landed` compares trees only.** A rebase makes new commits, so it compares contents. It answers `same_tree` or
  `different_tree`, never `proceed`, and holds for a record that is not a `pass` or has open findings. On a difference,
  stop publication and deployment and keep both trees for the correction.

A complete record. `facts` is the file that the `facts` command writes. A person reviewer is
`{ "kind": "person", "login": "<login>" }`. A machine review needs both session lists filled.

```json
{
  "schemaVersion": 1,
  "facts": {
    "schemaVersion": 1,
    "repository": "example/repo",
    "pr": 7,
    "author": "author-login",
    "latestPusher": "pusher-login",
    "head": "1111111111111111111111111111111111111111",
    "base": "2222222222222222222222222222222222222222",
    "tree": "3333333333333333333333333333333333333333",
    "files": ["src/example.ts"],
    "policy": "4444444444444444444444444444444444444444444444444444444444444444"
  },
  "review": {
    "reviewer": { "kind": "machine", "role": "reviewer", "sessionId": "session-review", "jobId": "job-review" },
    "authoringSessions": ["session-author"],
    "integratingSessions": ["session-integrate"],
    "interfaces": ["none"],
    "tests": ["tests/unit/example.test.ts"],
    "counterexample": "An empty input still returns a reply.",
    "openFindings": [],
    "verdict": "pass"
  }
}
```

The tool checks a record. It cannot prove who wrote the file, and GitHub does not run it as a required check. Until a
separate trusted App reports it, this is a local hold, not server enforcement, and automatic merging stays off.

## History on Main

A rebase merge copies each commit of a pull request onto `main`, one by one, without a merge commit. So `main` reads as
single commits, although they came through pull requests. It is not a sign of a direct push: the ruleset refuses those
for everyone. Only the first repository commit and one graph refresh of 25 Nov 2026 have no pull request.

- **Why rebase and not squash** (owner's decision, 1 Jan 2027): small commits make a fault easier to find, one part of a
  pull request can be reverted alone, and the changelog gets a line for each feature and fix.
- **From a commit to its pull request:** the commit's page on GitHub names it beside the branch. On the command line,
  run `gh pr list --state merged --search <sha>`.
- **One line for each pull request:** run `gh pr list --state merged --limit 100`.

## Issues

Every issue has an assignee. Whoever opens it picks the right person; `.github/workflows/assign-issues.yml` only catches
a miss when an issue opens or reopens unassigned.

Every issue has one type label. The issue forms add it. `gh issue create` skips the forms, so pass it yourself, for
example `gh issue create --title "fix(auth): ..." --label type:bug --assignee <login>`:

| Title Starts With | Label          |
| ----------------- | -------------- |
| `feat`            | `type:feature` |
| `fix`             | `type:bug`     |
| Any other type    | `type:chore`   |

Another type label is fine when it fits the work better. The same workflow adds the label of the table when an issue
opens or reopens without one, or `needs-triage` when the title has no such type. Add `needs-triage` yourself only when
nobody has decided yet what to do with the issue.

## Naming

### Commits

```text
<type>[optional scope]: <description>

[optional body]

[optional footer(s)]
```

The type is one of `build`, `chore`, `ci`, `docs`, `feat`, `fix`, `perf`, `refactor`, `revert`, `style`, or `test`. The
scope is an optional noun naming the part of the codebase you touched, in parentheses. The description is a short summary
in the imperative, lower case, with no trailing period.

A breaking change takes a `!` before the colon, and explains itself in the body or in a `BREAKING CHANGE:` footer:

```text
feat(api)!: drop the v1 response envelope

BREAKING CHANGE: responses are now the bare object. Callers reading
`body.data` should read `body` instead.
```

### Branches

`<type>/<short-description>`, using the same types as commits — for example `fix/expired-refresh-tokens` or
`docs/git-workflow`. The branch name is not machine-checked; it is a courtesy to whoever reads the branch list.

### Issues and Pull Requests

Both use the commit format. An issue describes the change you want as though you were committing it:
`fix(auth): expired refresh tokens are accepted`. Neither becomes a commit subject: this repository rebase-merges, so
the commits land exactly as written and the pull request title is discarded. Write it with care anyway, because it is
what the pull request list, the notification, and the reviewer see first.

## What Enforces What

| Where                                  | What it blocks                                                                                         |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| The `main` ruleset                     | A merge without its required checks, or with open conversations. Not a missing verdict                 |
| `.husky/pre-commit`                    | A staged secret, or a commit made without gitleaks installed                                           |
| `.husky/commit-msg`                    | A commit whose message is not conventional                                                             |
| `.github/workflows/ci.yml` `check`     | A failing test, a type error, a lint error or an unformatted tree                                      |
| `.github/workflows/ci.yml` `site`      | A site that does not type-check or build, or a failing dashboard browser test                          |
| `.github/workflows/ci.yml` `scan`      | A secret in the history (gitleaks)                                                                     |
| `.github/workflows/ci.yml` `image`     | An image that does not build or fails native QA; on `main`, also one that cannot be pulled anonymously |
| `.github/workflows/ci.yml` `qa-deploy` | Nothing at merge; on `main`, a failed host rehearsal blocks promotion                                  |
| `.github/workflows/assign-issues.yml`  | An issue without an owner or a type label — adds both                                                  |
| `.github/workflows/pr-header.yml`      | A pull request missing its header or visual                                                            |
| `.github/pull_request_template.md`     | Nothing; it reminds you                                                                                |
| `.github/ISSUE_TEMPLATE/`              | Blank issues, and titles with no type                                                                  |

The ruleset is what turns the workflows into merge gates. It is a repository setting rather than a file, it covers
`main`, and nobody is on its bypass list, admins included. A pull request merges only with:

- no approval: the maintainers' agents open and merge pull requests from one account, so a required approval would
  stop every merge (owner's decision, 17 Nov 2026). The independent verdict in [the loop](#the-loop) is therefore a
  rule that GitHub does not enforce;
- every review conversation resolved;
- a rebase merge, the only method it allows, onto a linear history;
- passing **check**, **site**, **scan**, **image**, **images-ok** and **PR header** checks. `qa-deploy` is not
  required: it runs only on a push to `main`.

Commit messages are checked only by the local hook; no workflow lints them or the pull request title.

It also refuses a push straight to `main`, a force push, and deleting the branch.

The local `commit-msg` hook reads its rules from `commitlint.config.mjs`. `--no-verify` skips both local hooks, so check
the subjects in review.

## Secrets

Always store secrets as
[GitHub secrets](https://docs.github.com/en/actions/concepts/security/secrets),
never in the repository: not in a commit, a pull request, an issue, or a workflow file. `.env` stays untracked, and only
`.env.example`, which holds placeholders, is committed. A workflow reads a secret as `${{ secrets.NAME }}`.

## Release Pull Requests

release-please opens and updates the release pull request. A pull request opened with the workflow's own
`GITHUB_TOKEN` starts no workflow, so its required checks never run and it cannot merge. `release.yml` therefore mints a
token from the TolongLabs release GitHub App (`actions/create-github-app-token`) and gives it to release-please. The
App's id is the repository variable `RELEASE_APP_ID`, and its private key is the secret `RELEASE_APP_PRIVATE_KEY`. With
either unset, the workflow stops with an error before it opens a pull request. There is no `GITHUB_TOKEN` fallback:
[promotion](../trd/deployment.md#exact-promotion) accepts only a release pull request that the App opened.
The workflow runs [weekly or by hand](../trd/deployment.md#release-cuts).

The App needs, on this repository only: contents read and write, pull requests read and write, issues read and write.
The `release` job asks for a token with only those three.

The ruleset sets `require_extra_approval_for_unattributed_changes` to `false`. A release pull request's commits come
from a bot, not a user, and with the setting on it needs an approval no agent account can give (owner's decision, 18 Nov
2026).

## Setting It Up

Local hooks install themselves:

```sh
bun install
```

The `graph` workflow refreshes the knowledge graph on `main`, daily at 02:00 UTC or when someone starts it. It opens a
pull request only when the graph changed. See [Graphify](../agents/graphify.md) for the bot pull request and local refresh
commands. To install the same Graphify version locally:

```sh
uv tool install 'graphifyy[sql]==0.9.71'
```

The repository settings and the `main` ruleset are applied once, by an admin. See
[Repository Setup](repo-setup.md).

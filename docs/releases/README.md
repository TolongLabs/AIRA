# Release Notes

One hand-written file per release, `docs/releases/<version>.md`, tells an operator what the generated changelog cannot.
[Release Cuts](../trd/deployment.md#release-cuts) owns the rules.

## Writing The Notes

1. Copy the [template](#template) to `docs/releases/<version>.md`, such as `docs/releases/0.0.0.md`.
2. Name the version in the heading, date it, and fill every section. Write `None.` where there is nothing to say.
3. Merge it to `main` before the cut. A patch needs a file too.

Under Operator Action, write `None.` when the operator has nothing to do. Otherwise write one line for each action,
with no list marker:

- `Manual:` and the action, for what must happen before the core changes. Hosts hold the release until the owner applies
  it. A breaking change requires it.
- `Afterwards:` and the action, for what is safe to postpone. The release installs.

A change in `deploy/gateway/` requires one of the two. Start no other line with `Manual:` or `Afterwards:`.

`promote` publishes this file, followed by the changelog entry, as the release body.

## Live Result File

The decision names one result file. Check out the candidate as [Release Cuts](../trd/deployment.md#release-cuts) shows,
run the live checks into an empty folder, then join the `tools` and `persona` results:

```bash
bun run live --out live-results/cut
cat live-results/cut/*.jsonl > live.jsonl
sha256sum live.jsonl
```

## Decision File

Keep it outside the repository. `live.file` is read relative to the decision file. `decision` is `ship` or `hold`, and
`overrideReason` is needed only to honour a `Release-As` footer.

```json
{
  "schemaVersion": 1,
  "decision": "hold",
  "version": "0.0.0",
  "head": "<40 hex>",
  "base": "<40 hex>",
  "tree": "<40 hex>",
  "decidedAt": "2000-01-04T10:00:00Z",
  "reason": "<why>",
  "nextDecisionAt": "2000-01-11",
  "live": {
    "file": "live.jsonl",
    "sha256": "<64 hex>",
    "head": "<40 hex>",
    "base": "<40 hex>",
    "tree": "<40 hex>"
  }
}
```

## Template

```markdown
# AIRA <version>

- **Date:** YYYY-MM-DD

## Impact

<!-- Who notices this release, and how. -->

## Fixes

<!-- Each fault that is gone, in the operator's words. -->

## Compatibility

<!-- What still works together: hosts, settings, data. -->

## Limitations

<!-- What is known not to work. -->

## Migration

<!-- What changes in stored data or settings. -->

## Backup

<!-- What to save before the update. -->

## Recovery

<!-- How to get back when the update fails. -->

## Operator Action

<!-- None. or one line for each action, beginning with the word Manual or Afterwards and a colon. -->

## Evidence

<!-- Live results, rehearsals and checks behind this release. -->
```

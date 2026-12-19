# Repository Setup

The one-time settings that make GitHub enforce the [Git Workflow](git-workflow.md). Someone with admin on the
repository applies them. Change them only together with that workflow.

The merge settings are applied once, by someone with admin on the repository. They make rebase the only merge method and
delete branches after merge:

```sh
gh api -X PATCH 'repos/TolongLabs/AIRA' --silent \
  -F delete_branch_on_merge=true \
  -F allow_auto_merge=true \
  -F allow_rebase_merge=true \
  -F allow_squash_merge=false \
  -F allow_merge_commit=false
```

The ruleset on `main` is created the same way, once. The integration id `15368` is GitHub Actions, the app that reports
every required check:

```sh
gh api -X POST 'repos/TolongLabs/AIRA/rulesets' --silent --input - <<'EOF'
{
  "name": "main",
  "target": "branch",
  "enforcement": "active",
  "conditions": {
    "ref_name": { "include": ["~DEFAULT_BRANCH"], "exclude": [] }
  },
  "bypass_actors": [],
  "rules": [
    { "type": "deletion" },
    { "type": "non_fast_forward" },
    { "type": "required_linear_history" },
    {
      "type": "pull_request",
      "parameters": {
        "required_approving_review_count": 0,
        "dismiss_stale_reviews_on_push": false,
        "require_code_owner_review": false,
        "require_last_push_approval": false,
        "required_review_thread_resolution": true,
        "require_extra_approval_for_unattributed_changes": false,
        "allowed_merge_methods": ["rebase"]
      }
    },
    {
      "type": "required_status_checks",
      "parameters": {
        "strict_required_status_checks_policy": false,
        "required_status_checks": [
          { "context": "check", "integration_id": 15368 },
          { "context": "site", "integration_id": 15368 },
          { "context": "scan", "integration_id": 15368 },
          { "context": "image", "integration_id": 15368 },
          { "context": "images-ok", "integration_id": 15368 },
          { "context": "PR header", "integration_id": 15368 }
        ]
      }
    }
  ]
}
EOF
```

To change it later, send the same body with `PUT` to `repos/TolongLabs/AIRA/rulesets/<id>`, taking the id from
`gh api 'repos/TolongLabs/AIRA/rulesets'`, rather than creating a second one.

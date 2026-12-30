#!/usr/bin/env bash
# The daily graph batch of docs/trd/deployment.md#graph-refresh-schedule. Run it in a full-history checkout of main.
# It commits a changed graph on top of the head it was built from and then writes `changed=true`.
#
# A yes/no command goes through `ask`, and every other answer is read by a plain assignment. A failed command is
# never a "no", an empty answer or a warning: it stops the job.
# Keep each function call outside conditions and `$(...)`, where bash switches `set -e` off.
set -euo pipefail

graph=graphify-out/graph.json
requirement=scripts/ci/graphify-requirement.txt
limit=$((24 * 60 * 60))
source_commit=''
holds_head=false
looked=false
reported=false
answer=''

fail() {
  echo "::error::$1"
  exit 1
}

# Set `answer` to yes (status 0) or no (status 1). Any other status is a failure, not an answer.
ask() {
  local status=0
  # Redirect here and never around `ask`: that would swallow the error of `fail` and of the exit trap.
  "$@" > /dev/null || status=$?
  case $status in
    0) answer=yes ;;
    1) answer=no ;;
    *) fail "$1 $2 failed with exit status $status, so its answer is unknown." ;;
  esac
}

# Set `answer`: whether every path but the graph itself is the same in two commits.
ask_unchanged() { ask git diff --quiet --no-renames "$1" "$2" -- . ":(exclude)$graph"; }

# Set `answer`: whether HEAD has a committed graph.
ask_committed() {
  local entry
  entry=$(git ls-tree HEAD -- "$graph")
  if [[ -n "$entry" ]]; then answer=yes; else answer=no; fi
}

# Set `source_commit` to the commit the committed graph was built at. It stays empty only when that commit is really
# unknown: no graph or stamp, a stamp that is not 40 hex digits, an absent commit, or not an ancestor of HEAD.
find_source() {
  local stamp
  source_commit=''
  ask_committed
  if [[ "$answer" == no ]]; then return; fi
  stamp=$(git cat-file blob "HEAD:$graph" | jq -r '.built_at_commit // empty')
  [[ "$stamp" =~ ^[0-9a-f]{40}$ ]] || return 0
  ask git rev-parse --verify --quiet "$stamp^{commit}"
  if [[ "$answer" == no ]]; then return; fi
  ask git merge-base --is-ancestor "$stamp" HEAD
  if [[ "$answer" == yes ]]; then source_commit=$stamp; fi
}

report() {
  local head history commit time now oldest='' age=0 line
  reported=true
  head=$(git rev-parse HEAD)
  if [[ -z "$source_commit" ]]; then
    if [[ "$holds_head" == true ]]; then
      line="Graph source commit: unknown. The graph holds main at $head. Oldest unprocessed change: none."
    else
      line='Graph source commit: unknown. Oldest unprocessed change: unknown age.'
      echo "::warning::$line"
    fi
  else
    if [[ "$holds_head" == true ]]; then
      answer=yes
    else
      # A change that was later undone is not missing from the graph.
      ask_unchanged "$source_commit" HEAD
    fi
    if [[ "$answer" == no ]]; then
      history=$(git log --first-parent --reverse --format='%H %ct' "$source_commit..HEAD")
      while read -r commit time; do
        [[ -n "$commit" ]] || continue
        ask_unchanged "$commit^1" "$commit"
        if [[ "$answer" == no ]]; then
          oldest=$time
          break
        fi
      done <<< "$history"
      [[ "$oldest" =~ ^[0-9]+$ ]] || fail 'The history of main names no change, though the trees differ.'
    fi
    if [[ -z "$oldest" ]]; then
      line="Graph source commit: $source_commit. Oldest unprocessed change: none."
    else
      now=${GRAPH_NOW:-}
      if [[ -z "$now" ]]; then now=$(date +%s); fi
      age=$((now - oldest))
      line="Graph source commit: $source_commit. Oldest unprocessed change: $((age / 3600)) h $((age % 3600 / 60)) min old."
      if ((age > limit)); then echo "::warning::$line"; fi
    fi
  fi
  echo "$line"
  echo "$line" >> "${GITHUB_STEP_SUMMARY:-/dev/null}"
}

# A job that stops early still says so, and reports the age when it got as far as reading the source commit.
finish() {
  local status=$?
  if ((status != 0)); then echo "::error::The graph batch stopped with exit status $status."; fi
  if [[ "$looked" == true && "$reported" == false ]]; then report; fi
}

# Rebuild from HEAD and commit the graph when more than its build stamp changed.
rebuild() {
  graphify update .
  [[ -f "$graph" && ! -L "$graph" ]] || fail 'The rebuild left no regular graph file.'
  jq -es '
    length == 1 and (.[0] |
      type == "object" and
      (.directed | type == "boolean") and (.multigraph | type == "boolean") and
      (.graph | type == "object") and
      (.nodes | type == "array" and length > 0 and all(.[]; (.id | type == "string" and length > 0))) and
      (.links | type == "array") and
      (INDEX(.nodes[]; .id) as $nodes |
        ($nodes | length) == (.nodes | length) and
        all(.links[]; (.source | type == "string") and (.target | type == "string") and
          $nodes[.source] != null and $nodes[.target] != null)))
  ' "$graph" > /dev/null

  # A clean checkout has no generated report, so Graphify can rewrite the commit stamp alone.
  ask_committed
  if [[ "$answer" == yes ]]; then
    local previous="$RUNNER_TEMP/previous-graph.json"
    git show "HEAD:$graph" > "$previous"
    ask jq -es 'map(del(.built_at_commit)) | .[0] == .[1]' "$previous" "$graph"
    if [[ "$answer" == yes ]]; then
      echo 'The graph is unchanged.'
      return
    fi
  fi

  git add -- "$graph"
  git -c user.name='github-actions[bot]' -c user.email='41898282+github-actions[bot]@users.noreply.github.com' \
    commit -m "$GRAPH_TITLE"
  changed=true
}

main() {
  local attempt base latest generate
  trap finish EXIT
  for attempt in 1 2; do
    base=$(git rev-parse HEAD)
    looked=false
    holds_head=false
    changed=false
    generate=true
    find_source
    looked=true
    if [[ -n "$source_commit" ]]; then
      ask_unchanged "$source_commit" HEAD
      if [[ "$answer" == yes ]]; then generate=false; fi
    fi
    if [[ "$generate" == true ]]; then
      rebuild
    else
      echo 'Only the graph changed since it was built. Nothing to generate.'
    fi

    # Every successful way out passes this check.
    latest=$(git ls-remote --exit-code --refs origin refs/heads/main | cut -f1)
    [[ "$latest" =~ ^[0-9a-f]{40}$ ]] || fail 'Cannot read the head of main.'
    if [[ "$latest" == "$base" ]]; then
      if [[ "$generate" == true && "$changed" == false ]]; then holds_head=true; fi
      # Report first: a report that fails must leave no `changed=true` behind.
      report
      if [[ "$changed" == true ]]; then echo 'changed=true' >> "$GITHUB_OUTPUT"; fi
      return
    fi
    if ((attempt == 2)); then fail 'main moved twice during the run. Run the workflow again.'; fi
    echo 'main moved. Starting again from the new head.'
    git fetch --no-tags origin refs/heads/main
    ask git diff --quiet "$base" "$latest" -- "$requirement"
    if [[ "$answer" == no ]]; then
      fail "$requirement changed on main, and the old Graphify is installed. Run the workflow again."
    fi
    git checkout --force --detach "$latest"
    git clean -fdxq -- graphify-out
  done
}

main

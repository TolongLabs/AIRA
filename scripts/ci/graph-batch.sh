#!/usr/bin/env bash
# The daily graph batch of docs/trd/deployment.md#graph-refresh-schedule. Run it in a full-history checkout of main.
# It commits a changed graph on top of the head it was built from and then writes `changed=true`.
set -euo pipefail

graph=graphify-out/graph.json
requirement=scripts/ci/graphify-requirement.txt
limit=$((24 * 60 * 60))
source_commit=''
holds_head=false

# Every path except the graph itself.
unchanged() { git diff --quiet --no-renames "$1" "$2" -- . ":(exclude)$graph"; }

# The commit the committed graph was built at; empty when it is unknown or not an ancestor of HEAD.
built_commit() {
  local built
  built=$(git cat-file blob "HEAD:$graph" 2> /dev/null | jq -r '.built_at_commit // empty' 2> /dev/null) || return 0
  [[ "$built" =~ ^[0-9a-f]{40}$ ]] || return 0
  git merge-base --is-ancestor "$built" HEAD 2> /dev/null || return 0
  printf '%s' "$built"
}

# A history that cannot be read must never look like a graph that is up to date.
unreadable() {
  echo '::error::Cannot read the history of main, so the age of the graph is unknown.'
  exit 1
}

report() {
  local commit time history status oldest='' age=0 line
  if [[ "$holds_head" == true ]]; then
    line="The graph holds main at $(git rev-parse HEAD). Oldest unprocessed change: none."
  elif [[ -z "$source_commit" ]]; then
    line='Graph source commit: unknown. Oldest unprocessed change: unknown age.'
    echo "::warning::$line"
  else
    history=$(git log --first-parent --reverse --format='%H %ct' "$source_commit..HEAD") || unreadable
    while read -r commit time; do
      [[ -n "$commit" ]] || continue
      status=0
      unchanged "$commit^1" "$commit" || status=$?
      ((status <= 1)) || unreadable
      if ((status == 1)); then
        oldest=$time
        break
      fi
    done <<< "$history"
    if [[ -z "$oldest" ]]; then
      line="Graph source commit: $source_commit. Oldest unprocessed change: none."
    else
      age=$((${GRAPH_NOW:-$(date +%s)} - oldest))
      line="Graph source commit: $source_commit. Oldest unprocessed change: $((age / 3600)) h $((age % 3600 / 60)) min old."
      if ((age > limit)); then echo "::warning::$line"; fi
    fi
  fi
  echo "$line"
  echo "$line" >> "${GITHUB_STEP_SUMMARY:-/dev/null}"
}

# Rebuild from HEAD and commit the graph when more than its build stamp changed.
rebuild() {
  graphify update .
  [[ -f "$graph" && ! -L "$graph" ]]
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
  if git cat-file -e "HEAD:$graph"; then
    local previous="$RUNNER_TEMP/previous-graph.json"
    git show "HEAD:$graph" > "$previous"
    if jq -es 'map(del(.built_at_commit)) | .[0] == .[1]' "$previous" "$graph" > /dev/null; then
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
  trap report EXIT
  for attempt in 1 2; do
    base=$(git rev-parse HEAD)
    source_commit=$(built_commit)
    holds_head=false
    changed=false
    if [[ -n "$source_commit" ]] && unchanged "$source_commit" HEAD; then
      echo 'Only the graph changed since it was built. Nothing to generate.'
      generate=false
    else
      generate=true
      # Not inside a condition: that would switch off `set -e` for the whole rebuild.
      rebuild
    fi

    # Every successful way out passes this check.
    latest=$(git ls-remote --exit-code --refs origin refs/heads/main | cut -f1)
    if [[ "$latest" == "$base" ]]; then
      if [[ "$changed" == true ]]; then
        echo 'changed=true' >> "$GITHUB_OUTPUT"
      elif [[ "$generate" == true ]]; then
        holds_head=true
      fi
      return
    fi
    if ((attempt == 2)); then
      echo '::error::main moved twice during the run. Run the workflow again.'
      return 1
    fi
    echo 'main moved. Starting again from the new head.'
    git fetch --no-tags origin refs/heads/main
    if ! git diff --quiet "$base" "$latest" -- "$requirement"; then
      echo "::error::$requirement changed on main, and the old Graphify is installed. Run the workflow again."
      return 1
    fi
    git checkout --force --detach "$latest"
    git clean -fdxq -- graphify-out
  done
}

main

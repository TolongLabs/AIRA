#!/usr/bin/env bash
set -euo pipefail

python3 -m venv "$RUNNER_TEMP/aira-uv"
"$RUNNER_TEMP/aira-uv/bin/pip" install uv==0.11.26

for suffix in "$@"; do
  if [ "$suffix" = -owner-photo ]; then
    (cd "$GITHUB_WORKSPACE/hermes-fixture-owner-photo" && "$RUNNER_TEMP/aira-uv/bin/uv" sync --locked --python 3.13 --extra dev --extra messaging)
    continue
  fi
  profile="$RUNNER_TEMP/aira-hermes-profile${suffix}"
  mkdir -m 700 "$profile"
  printf 'gateway:\n  multiplex_profiles: false\n' > "$profile/config.yaml"
  fixture="$GITHUB_WORKSPACE/hermes-fixture${suffix}"
  if [ -z "$suffix" ] || [ "$suffix" = -legacy ] || [ "$suffix" = -typed-baseline ]; then
    mv "$fixture" "$profile/hermes-agent"
    fixture="$profile/hermes-agent"
    git -C "$fixture" fetch --depth=1 origin ae2a81ccc00e9b7c06301523e5bb09608397149c
  fi
  (cd "$fixture" && "$RUNNER_TEMP/aira-uv/bin/uv" sync --locked --python 3.14 --group dev --extra messaging)
done

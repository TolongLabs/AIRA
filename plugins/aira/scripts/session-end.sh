#!/bin/sh
# Tells AIRA that this session ended (docs/trd/agents.md#leaving). Prints nothing and never fails.
exec >/dev/null 2>&1
LC_ALL=C
input=$(cat)

# Only a bare https origin, as agents.publicUrl is. No user, path, query, space or other scheme.
url=${CLAUDE_PLUGIN_OPTION_PUBLIC_URL-}
url=${url%/}
case $url in https://?*) ;; *) exit 0 ;; esac
case ${url#https://} in *[!A-Za-z0-9._:-]*) exit 0 ;; esac

case $input in '{'*'}') ;; *) exit 0 ;; esac
# The first "session_id" key is Claude Code's own; a later one could belong to a nested object.
rest=${input#*'"session_id"'}
[ "$rest" != "$input" ] || exit 0
id=$(printf '%s' "$rest" | tr -d '\r\n' | sed -n 's/^[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')
# The characters and length check_in accepts, so the id needs no escaping below.
case $id in *[!A-Za-z0-9._:-]*) exit 0 ;; esac
[ "${#id}" -ge 8 ] && [ "${#id}" -le 128 ] || exit 0

# -q comes first: a .curlrc must not add redirects or logging. The id goes on stdin, never in the command line.
printf '{"client_session_id":"%s"}' "$id" |
  curl -q -s -g --proto =https --max-redirs 0 --max-time 1 \
    -H 'Content-Type: application/json' --data-binary @- "$url/sessions/leave"
exit 0

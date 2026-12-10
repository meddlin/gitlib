#!/bin/sh
# Installed as /usr/local/sbin/claude and /usr/local/sbin/codex, ahead of the real CLIs in /usr/local/bin.
#
# `docker compose exec agent-worker claude` (or `codex login`) runs as root, the worker's user. This hands the command
# to the agent's own user (agent-claude or agent-codex), so the login is written to that user's HOME in the
# agent-home volume, where the worker's agent runs read it. Run as any other user it just runs the real CLI.
set -eu
name=$(basename "$0")
real="/usr/local/bin/$name"
if [ "$(id -u)" != 0 ]; then exec "$real" "$@"; fi
case "$name" in
  claude) user=agent-claude ;;
  codex) user=agent-codex ;;
  *) echo "agent-cli: no agent user for '$name'" >&2; exit 2 ;;
esac
home=$(getent passwd "$user" | cut -d: -f6)
cd "$home"
# --reset-env: HOME, USER, LOGNAME, SHELL and PATH of that user; TERM is kept so the interactive UI works.
exec setpriv --reuid="$user" --regid="$user" --init-groups --reset-env "$real" "$@"

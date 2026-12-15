#!/usr/bin/env bash
# Deploy the code that is checked out. Run it on the server after every `git pull`:
#
#   git pull && scripts/deploy.sh
#
#   --check        Only run the checks (git credentials, Docker, .env, disk space). Changes nothing.
#   --offline      Skip what needs the internet: the git remote and token checks, and pulling images.
#   --skip-backup  Don't back up the data first. Only when a backup can't be taken and you accept the risk.
#   --no-cache     Rebuild the images from scratch instead of reusing cached layers.
#   -h, --help     Show this help.
#
# Steps: check everything -> back up the data -> build the new version while the old one keeps serving ->
# stop the web app -> apply database migrations -> start it -> wait until healthy -> move agent-worker (and
# scan-runner, with the appsec profile) to the new version -> tidy up.
# If the new version fails and the database schema did not change, the previous version is started again.
#
# Every run writes a full log to logs/deploy-<time>.log (logs/deploy-latest.log is the newest one).
# GITLIB_DEPLOY_HEALTH_TIMEOUT sets how long to wait for the app to come up (seconds, default 180).
# See docs/runbook.md#6-upgrades-and-rollback.
set -Eeuo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
ROOT="$PWD"

usage() { awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "${BASH_SOURCE[0]}"; }

CHECK_ONLY=0 OFFLINE=0 SKIP_BACKUP=0 NO_CACHE=0
for arg in "$@"; do
  case "$arg" in
    --check) CHECK_ONLY=1 ;;
    --offline) OFFLINE=1 ;;
    --skip-backup) SKIP_BACKUP=1 ;;
    --no-cache) NO_CACHE=1 ;;
    -h | --help) usage; exit 0 ;;
    *) echo "scripts/deploy.sh: unknown option '$arg'. Run scripts/deploy.sh --help for the options." >&2; exit 2 ;;
  esac
done

HEALTH_TIMEOUT="${GITLIB_DEPLOY_HEALTH_TIMEOUT:-180}"
if [[ ! "$HEALTH_TIMEOUT" =~ ^[0-9]+$ ]]; then
  echo "scripts/deploy.sh: GITLIB_DEPLOY_HEALTH_TIMEOUT must be a number of seconds, not '$HEALTH_TIMEOUT'." >&2
  exit 2
fi
LOG_DIR="$ROOT/logs"
LOG_KEEP=20
STATE_FILE="$LOG_DIR/.last-deploy"
LOCK_DIR="$LOG_DIR/.deploy.lock"

# Plain progress output from Compose and BuildKit, so the log reads well.
export COMPOSE_PROGRESS=plain BUILDKIT_PROGRESS=plain COMPOSE_ANSI=never

# ---------------------------------------------------------------------------------------------------------------
# Output. The console gets a short account of each step; the log gets that plus everything the commands print.

if [[ -t 1 && -z "${NO_COLOR:-}" ]]; then
  BOLD=$'\e[1m' DIM=$'\e[2m' RED=$'\e[31m' GREEN=$'\e[32m' YELLOW=$'\e[33m' RESET=$'\e[0m'
else
  BOLD="" DIM="" RED="" GREEN="" YELLOW="" RESET=""
fi
case "${LC_ALL:-${LC_CTYPE:-${LANG:-}}}" in
  *[Uu][Tt][Ff]-8* | *[Uu][Tt][Ff]8*) I_OK="✓" I_BAD="✗" I_WARN="!" I_NOTE="·" ;;
  *) I_OK="ok" I_BAD="XX" I_WARN="!!" I_NOTE="-" ;;
esac

LOG=""
TMP_OUT=""
STEP=0
TOTAL_STEPS=9
STEP_NAME=""
PROBLEMS=0
WARNINGS=0

# Console and log. Colour codes are stripped from the log copy.
emit() {
  printf '%s\n' "$1"
  if [[ -n "$LOG" ]]; then printf '%s\n' "$1" | sed $'s/\x1b\\[[0-9;]*m//g' >>"$LOG"; fi
}
log() { if [[ -n "$LOG" ]]; then printf '%s\n' "$*" >>"$LOG"; fi; }

step() {
  STEP=$((STEP + 1))
  STEP_NAME="$1"
  : >"$TMP_OUT"
  emit ""
  emit "${BOLD}[$STEP/$TOTAL_STEPS] $1${RESET}"
  log "---- $(date -u +%H:%M:%S) step $STEP: $1"
}

# One line under the current step, plus optional indented detail lines (fixes, commands to run).
ok() { emit "      ${GREEN}${I_OK}${RESET} $1"; }
note() { emit "      ${DIM}${I_NOTE}${RESET} $1"; }
detail() { for line in "$@"; do emit "        $line"; done; }
warn() {
  WARNINGS=$((WARNINGS + 1))
  emit "      ${YELLOW}${I_WARN}${RESET} $1"
  shift
  detail "$@"
}
problem() {
  PROBLEMS=$((PROBLEMS + 1))
  emit "      ${RED}${I_BAD} ${BOLD}$1${RESET}"
  shift
  detail "$@"
}

duration() {
  if (($1 >= 60)); then printf '%dm %02ds' $(($1 / 60)) $(($1 % 60)); else printf '%ds' "$1"; fi
}

# Runs a command with its output going to the log (live, so `tail -f` works) and to $TMP_OUT, which the
# failure report and the error classification read. Returns the command's exit status.
run_logged() {
  log "\$ $*"
  local status
  set +e
  "$@" </dev/null 2>&1 | tee "$TMP_OUT" >>"$LOG"
  status=${PIPESTATUS[0]}
  set -e
  log "(exit status $status)"
  return "$status"
}

output_has() { grep -Eiq "$1" "$TMP_OUT" 2>/dev/null; }

# Readable output: no colour codes, BuildKit's "#12 3.456 " prefixes or blank lines.
clean_output() { sed -e $'s/\x1b\\[[0-9;]*m//g' -E -e 's/^#[0-9]+ [0-9.]+ //' "$TMP_OUT" | grep -v '^[[:space:]]*$' || true; }

# Keeps only the 12 lines of output starting at the first one matching $1, so the failure report shows the error
# itself rather than the stack trace and noise after it. No backslashes in $1: awk -v would eat them.
keep_output_from() {
  local excerpt
  excerpt="$(clean_output | awk -v pattern="$1" 'found || $0 ~ pattern { found = 1; print; if (++n >= 12) exit }' || true)"
  if [[ -n "$excerpt" ]]; then printf '%s\n' "$excerpt" >"$TMP_OUT"; fi
}

run_with_timeout() {
  local seconds="$1"
  shift
  if command -v timeout >/dev/null 2>&1; then timeout "$seconds" "$@"; else "$@"; fi
}

# ---------------------------------------------------------------------------------------------------------------
# What state the app is in, so every failure message can say whether it is up.
#   untouched    nothing was changed yet
#   stopped      the web app was stopped by this run and has not been started again
#   unhealthy    the new version was started but is not healthy
#   started      the new version was started and is healthy
#   rolled_back  the new version failed and the previous one was started again and is healthy
#   down         the new version failed and the previous one could not be brought back either

APP_STATE=untouched
WAS_RUNNING=unknown # 1 or 0 once Docker has been asked
BACKUP_FILE=""

app_status() {
  case "$APP_STATE" in
    untouched)
      case "$WAS_RUNNING" in
        1) echo "${GREEN}The app is still running the previous version. Nothing was changed.${RESET}" ;;
        0) echo "Nothing was changed. (The app was not running before this deploy either.)" ;;
        *) echo "Nothing was changed." ;;
      esac
      ;;
    stopped)
      echo "${YELLOW}${BOLD}The web app is stopped.${RESET} Fix the problem and run scripts/deploy.sh again."
      ;;
    unhealthy)
      echo "${YELLOW}${BOLD}The new version is running but not healthy.${RESET} Check: docker compose ps"
      ;;
    started)
      echo "${GREEN}The new version is running and healthy.${RESET}"
      ;;
    rolled_back)
      echo "${GREEN}The previous version was started again and is healthy, so the app is up.${RESET} The code checkout is still at the new commit; the next run of this script deploys it again."
      ;;
    down)
      echo "${RED}${BOLD}The app is down:${RESET} the new version failed and the previous one could not be started either."
      ;;
  esac
}

# The helper containers move to the new version only once the new web app is healthy (step 8). Says so when a deploy
# stops after changing something but before that.
helpers_status() {
  if ((HELPERS_PENDING)) && [[ "$APP_STATE" != untouched ]]; then
    echo "$(helper_list) still run the version from before this deploy."
  fi
}

# Prints the failure report and exits. The first argument is what went wrong in one sentence; the rest are lines
# with the likely cause and the fix.
fail() {
  trap - ERR
  local headline="$1"
  shift
  emit ""
  if ((CHECK_ONLY)); then
    emit "${RED}${BOLD}${I_BAD} Not ready to deploy${RESET}"
  elif ((STEP > 0)); then
    emit "${RED}${BOLD}${I_BAD} Deploy failed at step $STEP/$TOTAL_STEPS: $STEP_NAME${RESET}"
  else
    emit "${RED}${BOLD}${I_BAD} Deploy failed${RESET}"
  fi
  emit ""
  emit "  ${BOLD}$headline${RESET}"
  for line in "$@"; do emit "  $line"; done
  if [[ -n "$TMP_OUT" && -s "$TMP_OUT" ]]; then
    emit ""
    emit "  From the output:"
    while IFS= read -r line; do emit "    ${DIM}|${RESET} $line"; done < <(clean_output | tail -n 12)
  fi
  emit ""
  emit "  $(app_status)"
  local helpers
  helpers="$(helpers_status)"
  if [[ -n "$helpers" ]]; then emit "  $helpers"; fi
  emit ""
  emit "  ${BOLD}Full log:${RESET} $LOG"
  exit 1
}

on_error() {
  # set -E hands this trap to $(...) subshells too, where a non-zero status is often expected (the caller tests it).
  # Only the main shell decides; a failure that matters there arrives as a failed assignment or command.
  if ((BASH_SUBSHELL > 0)); then return 0; fi
  fail "Unexpected error: '$3' exited with status $1 (scripts/deploy.sh line $2)." \
    "This is probably a bug in the deploy script or an unusual setup. The full log has the details."
}

on_interrupt() {
  trap - ERR INT TERM
  emit ""
  emit "${YELLOW}${BOLD}Deploy interrupted.${RESET} $(app_status) $(helpers_status)"
  if [[ "$APP_STATE" == stopped ]]; then emit "To start it again as it is: docker compose up -d --no-build"; fi
  emit "Full log: $LOG"
  exit 130
}

LOCK_HELD=0
cleanup() {
  if [[ "${HOLDING:-0}" == 1 ]]; then release_hold; fi
  if [[ -n "$TMP_OUT" ]]; then rm -f "$TMP_OUT"; fi
  if ((LOCK_HELD)); then rm -rf "$LOCK_DIR"; fi
  if [[ -n "$LOG" && -f "$LOG" ]]; then ln -sfn "$(basename "$LOG")" "$LOG_DIR/deploy-latest.log" 2>/dev/null || true; fi
}

trap 'on_error $? $LINENO "$BASH_COMMAND"' ERR
trap on_interrupt INT TERM
trap cleanup EXIT

# ---------------------------------------------------------------------------------------------------------------
# Helpers

# A setting as `docker compose` sees it: the exported environment wins over .env, like Compose itself.
# .env is parsed, not sourced, so odd characters in a token are safe.
env_value() {
  local value
  if value="$(printenv "$1")"; then
    printf '%s' "$value"
    return
  fi
  [[ -f .env ]] || return 0
  { grep -E "^[[:space:]]*$1=" .env || true; } | tail -n 1 | cut -d= -f2- | tr -d '\r' |
    sed -e 's/[[:space:]]*$//' -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\1/"
}

expand_home() {
  case "$1" in
    "~") printf '%s' "$HOME" ;;
    "~/"*) printf '%s/%s' "$HOME" "${1#\~/}" ;;
    *) printf '%s' "$1" ;;
  esac
}

file_uid() { stat -c %u "$1" 2>/dev/null || stat -f %u "$1"; }

# The container runs as uid 1000, so on Linux the bind-mounted folders must be writable by it.
writable_by_container() {
  local uid gid mode
  uid="$(stat -c %u "$1")" gid="$(stat -c %g "$1")" mode="$(stat -c %a "$1")"
  [[ "$uid" == 1000 ]] && return 0
  ((8#$mode & 2)) && return 0
  [[ "$gid" == 1000 ]] && ((8#$mode & 16)) && return 0
  return 1
}

short() { git rev-parse --short "$1" 2>/dev/null || printf '%s' "${1:0:7}"; }

web_running() {
  local services
  services="$(docker compose ps --status running --services 2>/dev/null || true)"
  grep -qx web <<<"$services"
}

image_id() { docker image inspect -f '{{.Id}}' "$1" 2>/dev/null || true; }

# The image a service's container runs (empty if it has no container).
container_image() {
  local cid
  cid="$(docker compose ps -a -q "$1" 2>/dev/null | head -n 1 || true)"
  if [[ -n "$cid" ]]; then docker inspect -f '{{.Image}}' "$cid" 2>/dev/null || true; fi
}

# "a", "a and b", "a, b and c".
join_names() {
  local out="" i
  for ((i = 1; i <= $#; i++)); do
    if ((i == 1)); then out="${!i}"; elif ((i == $#)); then out="$out and ${!i}"; else out="$out, ${!i}"; fi
  done
  printf '%s' "$out"
}

helper_list() { join_names ${HELPER_NAMES[@]+"${HELPER_NAMES[@]}"}; }

# The host part of a git URL: git@github.com:o/r.git, ssh://git@host:22/o/r, https://user:pw@host/o/r -> host.
url_host() {
  local u="$1"
  u="${u#*://}"
  u="${u#*@}"
  printf '%s' "${u%%[:/]*}"
}

# Never print a password or token embedded in an https URL.
redact_url() { printf '%s' "$1" | sed -E 's#(https?://)[^/@]+@#\1***@#'; }

# ---------------------------------------------------------------------------------------------------------------
# Step 1: checks. They report every problem they find, then stop before anything is changed if there was one.

check_tools() {
  local missing=0
  if ! command -v git >/dev/null 2>&1; then
    problem "git is not installed." "Fix: sudo apt-get install git"
    missing=1
  fi
  if ! command -v docker >/dev/null 2>&1; then
    problem "Docker is not installed." \
      "Fix: curl -fsSL https://get.docker.com | sh && sudo usermod -aG docker \"\$USER\"" \
      "     then log out and back in. See docs/runbook.md, \"Homelab install\"."
    missing=1
  fi
  if ! command -v curl >/dev/null 2>&1; then
    warn "curl is not installed, so the token check and the final HTTP check are skipped." "Fix: sudo apt-get install curl"
  fi
  if [[ "$EUID" -eq 0 && "$(file_uid "$ROOT")" != 0 ]]; then
    warn "You are running this as root, but $ROOT belongs to another user." \
      "Git then uses root's credentials (not yours), and files in logs/ end up owned by root." \
      "Better: run it as the user that owns $ROOT and is in the docker group."
  fi
  return "$missing"
}

check_checkout() {
  local out
  if ! out="$(git rev-parse --is-inside-work-tree 2>&1)"; then
    if [[ "$out" == *"dubious ownership"* ]]; then
      problem "Git refuses to work in $ROOT because it belongs to another user." \
        "Fix: run this script as the user that owns $ROOT (ls -ld $ROOT shows who)."
    else
      problem "$ROOT is not a git checkout, so there is nothing to deploy from." "Git said: $out"
    fi
    return 1
  fi

  HEAD_SHA="$(git rev-parse HEAD)"
  BRANCH="$(git symbolic-ref -q --short HEAD || true)"
  ok "Deploying $(short HEAD) \"$(git log -1 --format=%s HEAD)\"${BRANCH:+ on $BRANCH}"

  local unmerged
  unmerged="$(git diff --name-only --diff-filter=U | head -n 5 | paste -sd ' ' - || true)"
  if [[ -n "$unmerged" ]]; then
    problem "git pull left merge conflicts in: $unmerged" \
      "Fix: resolve them and commit, or throw the pull away with: git merge --abort" \
      "     (a server checkout normally has no local changes; see 'git status')."
  elif git rev-parse -q --verify MERGE_HEAD >/dev/null 2>&1 ||
    [[ -d "$(git rev-parse --git-path rebase-merge)" || -d "$(git rev-parse --git-path rebase-apply)" ]]; then
    problem "A git merge or rebase is still in progress." "Fix: finish it, or undo it with git merge --abort / git rebase --abort."
  fi

  local changed
  changed="$(git status --porcelain --untracked-files=no | head -n 5 | cut -c4- | paste -sd ' ' - || true)"
  if [[ -n "$changed" ]]; then
    warn "These files have local changes that are not committed: $changed" \
      "They are deployed as they are on disk. To drop them: git restore <file> (see git status)."
  fi
}

# Can this machine fetch from the remote without anyone typing a password? That is what the next `git pull` needs.
check_git_credentials() {
  if ((OFFLINE)); then
    note "Skipped the git remote and credentials check (--offline)."
    return
  fi

  local remote="origin" upstream="" ref="HEAD"
  if [[ -z "$BRANCH" ]]; then
    warn "This checkout is not on a branch (HEAD is detached at $(short HEAD), e.g. after going back to an older commit)." \
      "git pull does not work like this. To return to the latest code: git checkout main && git pull"
  else
    remote="$(git config "branch.$BRANCH.remote" || echo origin)"
    upstream="$(git rev-parse --abbrev-ref --symbolic-full-name '@{u}' 2>/dev/null || true)"
    if [[ -n "$upstream" ]]; then
      ref="refs/heads/$(git config "branch.$BRANCH.merge" | sed 's#^refs/heads/##' || true)"
    else
      warn "Branch $BRANCH does not track a remote branch, so git pull does not know what to pull." \
        "Fix: git branch --set-upstream-to=origin/$BRANCH"
    fi
  fi

  local url
  url="$(git remote get-url "$remote" 2>/dev/null || true)"
  if [[ -z "$url" ]]; then
    problem "This checkout has no git remote called '$remote', so it cannot pull updates." \
      "Fix: git remote add origin <the repository's URL>"
    return
  fi
  local shown host kind
  shown="$(redact_url "$url")"
  host="$(url_host "$url")"
  case "$url" in
    http://* | https://*) kind=https ;;
    file://* | /* | ./* | ../*) kind=local ;;
    *@*:* | ssh://* | *:*) kind=ssh ;;
    *) kind=local ;;
  esac

  # What credentials git has to offer, for the messages below.
  local have="" key_file=""
  if [[ "$kind" == ssh ]]; then
    if ssh-add -l >/dev/null 2>&1; then have="a key in ssh-agent"; fi
    for candidate in "$HOME"/.ssh/id_ed25519 "$HOME"/.ssh/id_ecdsa "$HOME"/.ssh/id_rsa "$HOME"/.ssh/id_ed25519_sk "$HOME"/.ssh/id_ecdsa_sk; do
      if [[ -f "$candidate" ]]; then
        key_file="$candidate"
        break
      fi
    done
    if [[ -z "$have" && -n "$key_file" ]]; then have="SSH key $key_file"; fi
    if [[ -z "$have" ]] && grep -iqE '^[[:space:]]*IdentityFile' "$HOME/.ssh/config" 2>/dev/null; then have="a key from ~/.ssh/config"; fi
  elif [[ "$kind" == https ]]; then
    local helper
    helper="$(git config --get-urlmatch credential.helper "$url" 2>/dev/null || true)"
    if [[ "$url" == *://*@* ]]; then
      have="credentials in the remote URL"
    elif [[ -n "$helper" ]]; then have="credential helper '$helper'"; fi
  fi

  # BatchMode / GIT_TERMINAL_PROMPT=0: fail instead of waiting for a password nobody will type.
  local -a git_env=(GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never)
  if [[ "$kind" == ssh ]]; then
    local ssh_base="${GIT_SSH_COMMAND:-$(git config --get core.sshCommand || echo ssh)}"
    git_env+=("GIT_SSH_COMMAND=$ssh_base -o BatchMode=yes -o ConnectTimeout=15")
  fi
  local out status=0
  log "\$ git ls-remote --exit-code $shown $ref   (non-interactive)"
  out="$(run_with_timeout 45 env "${git_env[@]}" git ls-remote --exit-code "$remote" "$ref" 2>&1)" || status=$?
  log "$out"
  log "(exit status $status)"

  local said
  said="$(printf '%s\n' "$out" | grep -Eiv '^[[:space:]]*$|^warning: Permanently added' | grep -Ei 'fatal|error|denied|failed|could not|unable|not found|timed out|refused|resolve' | head -n 1 || true)"
  if [[ -z "$said" ]]; then said="$(printf '%s\n' "$out" | tail -n 1)"; fi

  if ((status == 0)); then
    local how
    case "$kind" in
      ssh) how="over SSH${have:+ with $have}" ;;
      https) how="${have:+with $have}" how="${how:-without credentials (public repository)}" ;;
      *) how="(local path, no credentials needed)" ;;
    esac
    local remote_sha
    remote_sha="$(printf '%s\n' "$out" | awk 'NR == 1 { print $1 }')"
    ok "Git can pull from $shown $how."
    if [[ -n "$upstream" && "$remote_sha" != "$HEAD_SHA" ]]; then
      if git cat-file -e "$remote_sha^{commit}" 2>/dev/null && git merge-base --is-ancestor "$remote_sha" HEAD; then
        warn "This checkout has $(git rev-list --count "$remote_sha..HEAD") commit(s) that are not on $upstream. They are deployed too."
      else
        warn "$upstream has newer commits than this checkout, so this deploys $(short HEAD), not the latest code." \
          "If you meant to deploy the latest: git pull, then run this script again."
      fi
    fi
    return
  fi

  if ((status == 2)); then
    warn "Git reached $shown, but it has no branch ${ref#refs/heads/} (deleted or renamed?)." \
      "Point this branch at one that exists: git branch --set-upstream-to=origin/<branch>"
    return
  fi

  local offline_hint="To deploy without this check (e.g. no internet right now): scripts/deploy.sh --offline"
  if ((status == 124)) || printf '%s' "$out" | grep -Eiq 'could not resolve|timed out|network is unreachable|connection refused|no route to host|temporary failure in name resolution'; then
    problem "Can't reach $host to check the git credentials (network or DNS problem)." \
      "Git said: $said" \
      "Check this machine's network: ping -c1 $host" \
      "$offline_hint"
  elif printf '%s' "$out" | grep -Eiq 'host key verification failed'; then
    problem "SSH doesn't know $host's host key yet, so git can't connect non-interactively." \
      "Fix: run  ssh -T git@$host  once, check the fingerprint it shows against the one $host publishes" \
      "     (GitHub: https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/githubs-ssh-key-fingerprints)," \
      "     and answer yes. Then run this script again."
  elif [[ "$kind" == ssh ]] && printf '%s' "$out" | grep -Eiq 'permission denied|publickey'; then
    if [[ -n "$key_file" ]] && ! ssh-add -l >/dev/null 2>&1 && ! ssh-keygen -y -P "" -f "$key_file" >/dev/null 2>&1; then
      warn "Couldn't check git access without a passphrase: $key_file is passphrase-protected and not loaded in ssh-agent." \
        "git pull still works (it asks for the passphrase). To let this check run: eval \"\$(ssh-agent)\" && ssh-add"
      return
    fi
    if [[ -z "$have" ]]; then
      problem "No SSH key found, so git can't authenticate to $host to pull $shown." \
        "Fix: create a key:  ssh-keygen -t ed25519 -C \"gitlib deploy on \$(hostname)\"" \
        "     then add ~/.ssh/id_ed25519.pub to the repository as a read-only deploy key" \
        "     (GitHub: repository > Settings > Deploy keys > Add deploy key). Test with: ssh -T git@$host"
    else
      problem "$host rejected the SSH key ($have), so git can't pull $shown." \
        "Fix: add the public key (${key_file:-your key}.pub) to the repository as a read-only deploy key" \
        "     (GitHub: repository > Settings > Deploy keys), or to your account. Test with: ssh -T git@$host" \
        "Git said: $said"
    fi
  elif printf '%s' "$out" | grep -Eiq 'repository not found|does not appear to be a git repository|access denied|not have access'; then
    problem "$host says the repository doesn't exist or this machine's credentials can't see it." \
      "Remote: $shown" \
      "Fix: check the URL (git remote -v). For a private repository, the key or token must have access to it" \
      "     (a deploy key is added per repository; a token needs read access to Contents)." \
      "Git said: $said"
  elif [[ "$kind" == https ]] && printf '%s' "$out" | grep -Eiq 'could not read (username|password)|terminal prompts disabled|authentication failed|invalid username or password|401|403'; then
    problem "Git has no working credentials for $shown${have:+ ($have was tried)}." \
      "A public repository needs none, so this one is private or the saved token expired. Either:" \
      "  - Save a token once: create a fine-grained token with read-only Contents access to this repository," \
      "    then run  git config --global credential.helper store  and  git pull, entering the token as the" \
      "    password (git keeps it in ~/.git-credentials, readable only by you). Or" \
      "  - Switch to SSH with a deploy key:  git remote set-url $remote git@$host:<owner>/<repo>.git" \
      "Git said: $said"
  elif printf '%s' "$out" | grep -Eiq 'ssl|certificate'; then
    problem "The TLS connection to $host failed, so git can't pull." \
      "Common causes: the clock is wrong (check: date) or CA certificates are missing (sudo apt-get install ca-certificates)." \
      "Git said: $said"
  else
    problem "Git can't fetch from $shown non-interactively." \
      "Try it yourself to see why: git ls-remote $remote" \
      "Git said: $said" \
      "$offline_hint"
  fi
}

check_docker() {
  local out
  if ! out="$(docker compose version --short 2>&1)"; then
    problem "Docker's Compose plugin is missing ('docker compose' does not work)." \
      "Fix: sudo apt-get install docker-compose-plugin (or re-run https://get.docker.com)."
    return 1
  fi
  local compose_version="$out"
  if ! out="$(docker info --format '{{.ServerVersion}}' 2>&1)"; then
    if grep -Eiq 'permission denied' <<<"$out"; then
      problem "Your user isn't allowed to use Docker." \
        "Fix: sudo usermod -aG docker \"\$USER\", then log out and back in (or run: newgrp docker)."
    elif grep -Eiq 'cannot connect|daemon (is )?running|failed to connect to the docker api' <<<"$out"; then
      problem "Docker isn't running${DOCKER_HOST:+ (or DOCKER_HOST=$DOCKER_HOST points to the wrong place)}." \
        "Fix: sudo systemctl start docker   (and to start it at boot: sudo systemctl enable docker)" \
        "Docker said: $(tail -n 1 <<<"$out")"
    else
      problem "Docker doesn't answer." "Docker said: $(printf '%s\n' "$out" | tail -n 1)"
    fi
    return 1
  fi
  ok "Docker $out, Compose $compose_version"
  if web_running; then WAS_RUNNING=1; else WAS_RUNNING=0; fi
}

# Reads the settings the rest of the script uses and checks the ones that commonly break a deploy.
check_env() {
  local docker_ok="$1"
  if [[ ! -f .env ]]; then
    problem "There is no .env file in $ROOT, so the app would run with defaults meant for a laptop." \
      "Fix: cp .env.example .env, then set at least GITLIB_REPOS, GITLIB_BACKUPS, GITLIB_BIND and the" \
      "     Meilisearch key as described in docs/runbook.md, \"Homelab install\", step 4."
  else
    if grep -q $'\r' .env; then
      warn ".env has Windows line endings, which end up inside the values." "Fix: sed -i 's/\\r\$//' .env"
    fi
    local unknown="" key
    while IFS= read -r key; do
      if ! grep -Eq "^[[:space:]]*#?[[:space:]]*$key=" .env; then unknown="$unknown $key"; fi
    done < <(grep -Eo '^#?[A-Z][A-Z0-9_]*=' .env.example | tr -d '#=' | sort -u)
    if [[ -n "$unknown" ]]; then
      note "Settings in .env.example that your .env doesn't mention (all optional):$unknown"
    fi
  fi

  PORT="$(env_value GITLIB_PORT)" PORT="${PORT:-4000}"
  BIND="$(env_value GITLIB_BIND)" BIND="${BIND:-127.0.0.1}"
  BACKUPS_DIR="$(expand_home "$(env_value GITLIB_BACKUPS)")" BACKUPS_DIR="${BACKUPS_DIR:-./backups}"
  local repos meili_env meili_key
  repos="$(expand_home "$(env_value GITLIB_REPOS)")" repos="${repos:-$HOME/git}"
  meili_env="$(env_value MEILI_ENV)"
  meili_key="$(env_value GITLIB_MEILI_API_KEY)"

  if [[ "$meili_env" == production && ${#meili_key} -lt 16 ]]; then
    problem "MEILI_ENV=production needs GITLIB_MEILI_API_KEY of at least 16 characters (it has ${#meili_key}); search would not start." \
      "Fix: put the output of  openssl rand -hex 24  in GITLIB_MEILI_API_KEY in .env"
  fi
  if [[ "$(uname -s)" == Linux && "$BIND" == 127.0.0.1 ]]; then
    warn "GITLIB_BIND is 127.0.0.1, so the app only answers on this machine, not on your network." \
      "To reach it at http://<this machine's IP>:$PORT, set GITLIB_BIND=0.0.0.0 in .env."
  fi

  if [[ ! -d "$repos" ]]; then
    problem "The repositories folder $repos (GITLIB_REPOS) doesn't exist." \
      "If Docker creates it, it belongs to root and 'Clone locally' fails. Fix: mkdir -p \"$repos\"" \
      "(or correct GITLIB_REPOS in .env)."
  elif [[ "$(uname -s)" == Linux ]] && ! writable_by_container "$repos"; then
    warn "The repositories folder $repos isn't writable by the container user (uid 1000), so 'Clone locally' fails." \
      "Fix: sudo chown 1000:1000 \"$repos\""
  fi
  if [[ -d "$BACKUPS_DIR" && "$(uname -s)" == Linux ]] && ! writable_by_container "$BACKUPS_DIR"; then
    problem "The backups folder $BACKUPS_DIR (GITLIB_BACKUPS) isn't writable by the container user (uid 1000)." \
      "Fix: sudo chown 1000:1000 \"$BACKUPS_DIR\""
  fi

  if [[ "$docker_ok" == 1 ]]; then
    local out
    if ! out="$(docker compose config --quiet 2>&1)"; then
      problem "docker-compose.yml or .env has an error, so Compose can't read them." "Compose said: $(printf '%s\n' "$out" | head -n 3 || true)"
    else
      if [[ -f .env ]]; then ok ".env and docker-compose.yml are valid"; else ok "docker-compose.yml is valid"; fi
      # Read from the Compose file rather than repeated here, so a rename there can't leave this script behind.
      local config
      config="$(docker compose config 2>/dev/null || true)"
      PROJECT="$(awk '/^name:/ { print $2; exit }' <<<"$config")"
      IMAGE_REF="$(awk '/^services:/ { s = 1; next } s && /^  web:/ { w = 1; next } w && /^  [^ ]/ { exit } w && /^    image:/ { print $2; exit }' <<<"$config")"
      PROJECT="${PROJECT:-gitlib}" IMAGE_REF="${IMAGE_REF:-gitlib-web:latest}"
      PREVIOUS_REF="${IMAGE_REF%:*}:previous" HOLD_REF="${IMAGE_REF%:*}:deploy-hold"
      # The services `docker compose up` starts, as "name image built". The config lists only those of the active
      # profiles, so scan-runner is among them only with COMPOSE_PROFILES=appsec. Every one built from this checkout
      # with an image other than web's is a helper (agent-worker, scan-runner): built after web, started after it.
      local name image built
      while read -r name image built; do
        if [[ "$built" == 1 && "$image" != "$IMAGE_REF" ]]; then
          HELPER_NAMES+=("$name")
          HELPER_IMAGES+=("$image")
        else
          CORE_SERVICES+=("$name")
        fi
      done < <(awk -v project="$PROJECT" '
        function flush() { if (name != "") print name, (image != "" ? image : project "-" name), built; name = "" }
        /^services:/ { s = 1; next }
        s && /^[^ ]/ { flush(); exit }
        s && /^  [^ ]/ { flush(); name = $1; sub(/:$/, "", name); image = ""; built = 0; next }
        s && /^    build:/ { built = 1 }
        s && /^    image:/ { image = $2 }
        END { flush() }' <<<"$config")
    fi
  fi
}

# The tokens the app itself uses for GitHub and GitLab. Optional, so a bad one is a warning, not a stop.
check_tokens() {
  if ((OFFLINE)) || ! command -v curl >/dev/null 2>&1; then return; fi
  local token code
  token="$(env_value GITLIB_GITHUB_TOKEN)"
  if [[ -n "$token" ]]; then
    # The header goes in on stdin so the token never shows up in the process list.
    code="$(printf 'Authorization: Bearer %s\n' "$token" |
      curl -sS -o /dev/null -w '%{http_code}' --max-time 10 -H @- https://api.github.com/rate_limit 2>>"$LOG" || true)"
    case "$code" in
      200) ok "GitHub accepts GITLIB_GITHUB_TOKEN" ;;
      401) warn "GitHub rejected GITLIB_GITHUB_TOKEN (expired or revoked?). Repo pages show less GitHub data until it's replaced." \
        "Fix: create a new read-only token, put it in .env; this deploy applies it." ;;
      *) note "Couldn't reach api.github.com to check GITLIB_GITHUB_TOKEN (HTTP ${code:-000}); carrying on." ;;
    esac
  fi
  token="$(env_value GITLIB_GITLAB_TOKEN)"
  if [[ -n "$token" ]]; then
    local base
    base="$(env_value GITLIB_GITLAB_URL)" base="${base:-https://gitlab.com}"
    code="$(printf 'PRIVATE-TOKEN: %s\n' "$token" |
      curl -sS -o /dev/null -w '%{http_code}' --max-time 10 -H @- "${base%/}/api/v4/personal_access_tokens/self" 2>>"$LOG" || true)"
    case "$code" in
      200) ok "GitLab accepts GITLIB_GITLAB_TOKEN" ;;
      401) warn "GitLab rejected GITLIB_GITLAB_TOKEN (expired or revoked?). The GitLab tabs stay empty until it's replaced." \
        "Fix: create a new token with the read_api scope and put it in .env." ;;
      *) note "Couldn't reach $base to check GITLIB_GITLAB_TOKEN (HTTP ${code:-000}); carrying on." ;;
    esac
  fi
}

check_disk() {
  local dir free_kb
  dir="$(docker info --format '{{.DockerRootDir}}' 2>/dev/null || true)"
  [[ -n "$dir" && -d "$dir" ]] || dir="$ROOT"
  free_kb="$(df -Pk "$dir" 2>/dev/null | awk 'NR == 2 { print $4 }')"
  [[ "$free_kb" =~ ^[0-9]+$ ]] || return 0
  local free_gb=$((free_kb / 1024 / 1024))
  if ((free_kb < 1024 * 1024)); then
    problem "Only ${free_kb} KB of disk space is free where Docker keeps its data ($dir); the build needs a few GB." \
      "See what uses it: docker system df. Free build cache: docker builder prune. Old images: docker image prune"
  elif ((free_gb < 5)); then
    warn "Only ${free_gb} GB of disk space is free where Docker keeps its data ($dir). The build may run out." \
      "See what uses it: docker system df. Free build cache: docker builder prune"
  else
    ok "${free_gb} GB of disk space free"
  fi
}

LAST_SHA="" LAST_SHORT=""
describe_changes() {
  [[ -f "$STATE_FILE" ]] || {
    note "No earlier deploy recorded by this script, so this is treated as the first."
    return
  }
  local recorded_at
  read -r LAST_SHA recorded_at <"$STATE_FILE" || true
  if [[ -z "$LAST_SHA" ]] || ! git cat-file -e "$LAST_SHA^{commit}" 2>/dev/null; then
    note "The last deploy recorded commit ${LAST_SHA:-?}, which this checkout doesn't have."
    LAST_SHA=""
    return
  fi
  LAST_SHORT="$(short "$LAST_SHA")"
  if [[ "$LAST_SHA" == "$HEAD_SHA" ]]; then
    note "Same commit as the last deploy ($recorded_at): deploying it again."
    return
  fi
  if ! git merge-base --is-ancestor "$LAST_SHA" HEAD; then
    warn "This goes back from $(short "$LAST_SHA") (deployed $recorded_at) to an older or different commit." \
      "If that release upgraded the planning database, the older code refuses it; the migration step says so" \
      "and the fix is then to restore the backup taken before that upgrade (scripts/restore.sh)."
    return
  fi
  note "Last deploy: $(short "$LAST_SHA") ($recorded_at). $(git rev-list --count "$LAST_SHA..HEAD") new commit(s) since."
  local files
  files="$(git diff --name-only "$LAST_SHA" HEAD)"
  if grep -qx '.env.example' <<<"$files"; then
    warn ".env.example changed since the last deploy: there may be new settings to copy into .env." \
      "See what changed: git diff $(short "$LAST_SHA") HEAD -- .env.example"
  fi
  if grep -qx 'docker-compose.yml' <<<"$files"; then
    note "docker-compose.yml changed: containers are recreated with the new configuration."
  fi
  if grep -qx 'packages/core/src/planning/migrations.ts' <<<"$files"; then
    note "There are new database migrations; they are applied in step 5, after the backup."
  fi
  if grep -qx 'docs/runbook.md' <<<"$files"; then
    note "docs/runbook.md changed; worth a look: git diff $(short "$LAST_SHA") HEAD -- docs/runbook.md"
  fi
}

# ---------------------------------------------------------------------------------------------------------------
# Steps 2-9

OLD_IMAGE_ID="" NEW_IMAGE_ID="" OLD_PREVIOUS_ID="" SCHEMA_CHANGED=0 HOLDING=0 HAVE_PREVIOUS=0
# The helpers (see check_env) and what step 3 left each one with: built (the new image), stale (its build failed, so it
# keeps the image it had) or missing (its build failed and it never had an image, so it can't be started).
HELPER_NAMES=() HELPER_IMAGES=() HELPER_STATE=() CORE_SERVICES=() HELPERS_PENDING=0

# Removes the temporary tag do_build puts on the image that was serving. Only the tag goes; the image keeps its others.
release_hold() {
  if ((HOLDING)); then
    docker image rm "$HOLD_REF" >>"$LOG" 2>&1 || true
    HOLDING=0
  fi
}

do_backup() {
  step "Backing up the data"
  if ((SKIP_BACKUP)); then
    warn "Skipped (--skip-backup). If a migration goes wrong there is no backup from just before it."
    return
  fi
  if ! docker volume inspect "${PROJECT}_gitlib-data" >/dev/null 2>&1; then
    note "No data volume yet (first install), so there is nothing to back up."
    return
  fi
  if run_logged scripts/backup.sh; then
    local name
    name="$(grep -Eo 'gitlib-backup-[0-9TZ]+\.tar\.gz' "$TMP_OUT" | tail -n 1 || true)"
    BACKUP_FILE="${BACKUPS_DIR%/}/$name"
    if [[ -n "$name" ]]; then ok "Saved $BACKUP_FILE"; else ok "Done"; fi
  elif output_has 'Nothing to back up'; then
    note "There is no data to back up yet (the app has never been opened)."
  elif output_has 'permission denied'; then
    fail "The backup couldn't be written to $BACKUPS_DIR (permission denied)." \
      "Fix: sudo chown 1000:1000 \"$BACKUPS_DIR\"  (the container writes as uid 1000), then run this script again."
  elif output_has 'no space left'; then
    fail "The disk is full, so the backup couldn't be written." "See what uses the space: df -h; docker system df"
  else
    fail "The backup failed, so the deploy stopped before changing anything." \
      "Database migrations can't be undone without a backup, which is why this is a hard stop." \
      "Fix the cause shown below and run this script again. If you accept the risk: scripts/deploy.sh --skip-backup"
  fi
}

# Why a `docker compose build` failed, from its output: sets BUILD_CAUSE (one sentence) and BUILD_FIX (what to do).
# $1 is the service. Only web's failure stops the deploy, so only web gets the advice to deploy an older commit.
BUILD_CAUSE="" BUILD_FIX=()
explain_build_failure() {
  local code_error='error during build|Build failed with|error TS[0-9]+|SyntaxError|[[]ERROR[]]'
  if output_has 'no space left on device'; then
    BUILD_CAUSE="The build ran out of disk space."
    BUILD_FIX=("Free some: docker builder prune (build cache), docker image prune (unused images). See: docker system df")
  elif output_has 'exit code: 137|killed|heap out of memory|ENOMEM|cannot allocate memory'; then
    BUILD_CAUSE="The build ran out of memory."
    BUILD_FIX=("The build needs about 2 GB of RAM. Give the VM more memory, or add swap:"
      "  sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile")
  elif output_has 'EAI_AGAIN|ENOTFOUND|ETIMEDOUT|ECONNRESET|i/o timeout|TLS handshake timeout|failed to resolve source metadata|dial tcp|network is unreachable'; then
    BUILD_CAUSE="The build couldn't download what it needs (the Node base image or npm packages)."
    BUILD_FIX=("Check this machine's internet access: curl -sI https://registry.npmjs.org | head -1"
      "If only Docker Hub is the problem and the base image is already here: scripts/deploy.sh --offline")
  elif output_has 'can only install packages when your package.json and package-lock.json'; then
    BUILD_CAUSE="npm refused to install: package.json and package-lock.json disagree in this commit."
    BUILD_FIX=("That's a problem in the commit itself. Check that CI passed for it on GitHub, or go back to the last one that"
      "deployed (${LAST_SHORT:-see logs/.last-deploy}): git checkout <commit>, then run this script again.")
  elif output_has "$code_error"; then
    keep_output_from "$code_error"
    BUILD_CAUSE="This commit doesn't build (a code error, not a problem with this machine)."
    if [[ "$1" == web ]]; then
      BUILD_FIX=("Check that CI passed for $(short HEAD) on GitHub. To deploy the previous version instead:"
        "  git checkout ${LAST_SHORT:-<last good commit>} && scripts/deploy.sh"
        "  (and git checkout main once a fix is pushed).")
    else
      BUILD_FIX=("Check that CI passed for $(short HEAD) on GitHub.")
    fi
  else
    BUILD_CAUSE="Building the image failed."
    BUILD_FIX=("The output below says why; the full log has all of it."
      "Running it with --no-cache sometimes helps after an interrupted build.")
  fi
}

do_build() {
  step "Building the new version (the current one keeps running)"
  note "Builds $(join_names web ${HELPER_NAMES[@]+"${HELPER_NAMES[@]}"}). This usually takes a few minutes. To watch: tail -f $LOG"
  OLD_IMAGE_ID="$(image_id "$IMAGE_REF")"
  OLD_PREVIOUS_ID="$(image_id "$PREVIOUS_REF")"
  # Hold on to the image that is serving now with a tag. Docker's containerd image store (the default for new installs
  # since Docker 29) forgets an image as soon as its last tag moves, and then there would be nothing to go back to.
  if [[ -n "$OLD_IMAGE_ID" ]] && docker tag "$IMAGE_REF" "$HOLD_REF" >>"$LOG" 2>&1; then HOLDING=1; fi

  if ((!OFFLINE)); then
    if ! run_logged docker compose pull --quiet meilisearch; then
      fail "Couldn't download the Meilisearch image." \
        "Check this machine's internet access (Docker Hub). If the image is already here: scripts/deploy.sh --offline"
    fi
  fi

  local -a args=(build)
  if ((!OFFLINE)); then args+=(--pull); fi
  if ((NO_CACHE)); then args+=(--no-cache); fi
  local started=$SECONDS
  if ! run_logged docker compose "${args[@]}" web; then
    explain_build_failure web
    fail "$BUILD_CAUSE" "${BUILD_FIX[@]}"
  fi
  NEW_IMAGE_ID="$(image_id "$IMAGE_REF")"
  # Keep the image that was serving until now as :previous, to go back to it if the new one fails.
  if ((HOLDING)) && [[ "$OLD_IMAGE_ID" != "$NEW_IMAGE_ID" ]] && docker tag "$HOLD_REF" "$PREVIOUS_REF" >>"$LOG" 2>&1; then
    HAVE_PREVIOUS=1
  fi
  release_hold
  if [[ -n "$OLD_IMAGE_ID" && "$OLD_IMAGE_ID" == "$NEW_IMAGE_ID" ]]; then
    ok "Built web in $(duration $((SECONDS - started))); the image is unchanged (nothing in the app changed)."
  else
    ok "Built web in $(duration $((SECONDS - started)))"
  fi
  build_helpers "${args[@]}"
}

# Builds the helpers' images, after web and one at a time (a 2 GB VM can't build two at once). Their containers keep
# running the old image until step 8. The helpers are optional parts of gitlib, so a failed build warns instead of
# stopping the deploy: the web app still gets its upgrade, and the helper keeps the image it had. That image may not
# work with the new web app (scan-runner shares its HTTP contract with it), which the warning says.
build_helpers() {
  local i name image before started line
  local -a lines
  if ((${#HELPER_NAMES[@]} > 0)); then HELPERS_PENDING=1; fi
  for ((i = 0; i < ${#HELPER_NAMES[@]}; i++)); do
    name="${HELPER_NAMES[$i]}" image="${HELPER_IMAGES[$i]}"
    before="$(image_id "$image")"
    started=$SECONDS
    if run_logged docker compose "$@" "$name"; then
      HELPER_STATE[$i]=built
      if [[ -n "$before" && "$before" == "$(image_id "$image")" ]]; then
        ok "Built $name in $(duration $((SECONDS - started))); the image is unchanged."
      else
        ok "Built $name in $(duration $((SECONDS - started)))"
      fi
      continue
    fi
    explain_build_failure "$name"
    lines=("$BUILD_CAUSE" "${BUILD_FIX[@]}" "Once it is fixed: docker compose up -d --build $name   (or run scripts/deploy.sh again)")
    while IFS= read -r line; do lines+=("${DIM}|${RESET} $line"); done < <(clean_output | tail -n 8)
    if [[ -n "$before" ]]; then
      HELPER_STATE[$i]=stale
      warn "$name couldn't be rebuilt, so it stays on its previous version, which may not work with the new web app." "${lines[@]}"
    else
      HELPER_STATE[$i]=missing
      warn "$name couldn't be built, and there is no earlier image of it, so it won't be started." "${lines[@]}"
    fi
  done
}

do_stop() {
  step "Stopping the web app"
  if web_running; then
    if ! run_logged docker compose stop web; then
      fail "Docker couldn't stop the web app." "Try it by hand: docker compose stop web"
    fi
    APP_STATE=stopped
    ok "Stopped"
  else
    APP_STATE=stopped
    note "It wasn't running."
  fi
}

# Starts the image that was serving before this deploy. Never touches the data, so it is only a way back when
# the database schema is still one the previous version understands.
start_previous_version() {
  if ((!HAVE_PREVIOUS)); then
    log "There is no earlier image to go back to."
    return 1
  fi
  emit "      ${YELLOW}${I_WARN}${RESET} Starting the previous version again so the app stays up ..."
  docker tag "$PREVIOUS_REF" "$IMAGE_REF" >>"$LOG" 2>&1 || return 1
  run_logged docker compose up -d --no-build web || return 1
  if wait_healthy 120; then
    APP_STATE=rolled_back
    ok "The previous version is back up and healthy."
    return 0
  fi
  return 1
}

do_migrate() {
  step "Applying database migrations"
  mkdir -p "$BACKUPS_DIR" # the tools container mounts it; if Docker created it, it would belong to root
  if run_logged docker compose run --rm --no-deps -T gitlib migrate; then
    local result
    result="$(grep -E '^(Created|Upgraded|Databases are up to date)' "$TMP_OUT" | tail -n 1 || true)"
    ok "${result:-Done}"
    if [[ "$result" == Upgraded* ]]; then SCHEMA_CHANGED=1; fi
    return
  fi

  local -a cause
  if output_has 'newer than this gitlib understands'; then
    cause=("The data was written by a newer gitlib than the code being deployed (is an older commit checked out?)."
      "To deploy the latest code instead: git checkout main && git pull && scripts/deploy.sh"
      "To really go back to this older code, follow docs/runbook.md, \"Going back to an older version\".")
  elif output_has 'database is locked|SQLITE_BUSY'; then
    cause=("Something else has the database open (a gitlib command still running?)."
      "Fix: check  docker ps  for other gitlib containers, wait for them to finish, then run this script again.")
  else
    cause=("A database migration failed; the output below has the error. Each migration runs in a transaction,"
      "so the one that failed left no trace. It needs a fix in the code: check that CI passed for $(short HEAD).")
  fi
  local saved_out
  saved_out="$(mktemp "${TMPDIR:-/tmp}/gitlib-deploy-migrate.XXXXXX")"
  cp "$TMP_OUT" "$saved_out"
  if ! start_previous_version; then
    APP_STATE=down
    if ((HAVE_PREVIOUS)); then
      cause+=("" "The previous version didn't come up either (see: docker compose logs --tail 100 web). If a migration"
        "of this deploy did apply before one failed, it refuses the database. Put back the data from before this deploy:"
        "  scripts/restore.sh ${BACKUP_FILE:-<the newest backup from before this deploy>} && docker compose up -d --no-build")
    else
      cause+=("" "There is no earlier version on this machine to go back to. Fix the cause and run this script again.")
    fi
  fi
  cp "$saved_out" "$TMP_OUT"
  rm -f "$saved_out"
  fail "The database migrations failed." "${cause[@]}"
}

do_start() {
  step "Starting the app"
  # Everything but the helpers, which follow in step 8 once the new web app is healthy. If it isn't and the previous
  # version is started again, they are then still on the version that goes with it.
  local -a services=()
  if ((${#HELPER_NAMES[@]} > 0 && ${#CORE_SERVICES[@]} > 0)); then services=("${CORE_SERVICES[@]}"); fi
  if run_logged docker compose up -d --no-build ${services[@]+"${services[@]}"}; then
    APP_STATE=unhealthy # until the health check says otherwise
    ok "Started"
    return
  fi
  if output_has 'port is already allocated|address already in use'; then
    fail "Port $PORT is already used by another program on this machine." \
      "Fix: stop that program, or set GITLIB_PORT in .env to a free port; then run this script again." \
      "See what holds it: sudo ss -ltnp | grep :$PORT"
  elif output_has 'meilisearch.*(unhealthy|failed)|dependency failed'; then
    docker compose logs --no-color --tail 30 meilisearch >"$TMP_OUT" 2>&1 || true
    cat "$TMP_OUT" >>"$LOG"
    fail "Meilisearch (the search service) didn't start, so the web app couldn't either." \
      "Its log is below (more: docker compose logs meilisearch). Usual causes:" \
      "  - MEILI_ENV=production without a 16+ character GITLIB_MEILI_API_KEY in .env" \
      "  - a database from another Meilisearch version; the index can be rebuilt safely, see docs/runbook.md," \
      "    Troubleshooting: docker compose down && docker volume rm ${PROJECT}_meili-data && docker compose up -d"
  elif output_has 'mounts denied|bind source path does not exist|no such file or directory'; then
    fail "A folder that .env points to doesn't exist." "Check GITLIB_REPOS and GITLIB_BACKUPS in .env, then run this script again."
  else
    fail "Docker couldn't start the containers." "The output below says why. Status: docker compose ps"
  fi
}

# Waits for the web container's own health check (an HTTP request inside the container).
HEALTH_RESULT=""
wait_healthy() {
  local timeout="$1" deadline=$((SECONDS + $1)) cid state status health restarts
  cid="$(docker compose ps -a -q web 2>/dev/null | head -n 1 || true)"
  if [[ -z "$cid" ]]; then
    HEALTH_RESULT=missing
    return 1
  fi
  while :; do
    state="$(docker inspect -f '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}} {{.RestartCount}}' "$cid" 2>/dev/null || echo "missing none 0")"
    read -r status health restarts <<<"$state"
    log "health: status=$status health=$health restarts=$restarts"
    if [[ "$health" == healthy ]]; then
      HEALTH_RESULT=healthy
      return 0
    elif [[ "$health" == unhealthy ]]; then
      HEALTH_RESULT=unhealthy
      return 1
    elif [[ "$status" == exited || "$status" == dead || "$status" == missing ]] || ((restarts > 0)) || [[ "$status" == restarting ]]; then
      HEALTH_RESULT=crashed
      return 1
    elif ((SECONDS >= deadline)); then
      HEALTH_RESULT=timeout
      return 1
    fi
    sleep 3
  done
}

do_health() {
  step "Waiting for the app to report healthy"
  local started=$SECONDS
  if wait_healthy "$HEALTH_TIMEOUT"; then
    APP_STATE=started
    ok "Healthy after $(duration $((SECONDS - started)))"
    http_check
    check_ai_setting
    return
  fi

  docker compose logs --no-color --tail 60 web >"$TMP_OUT" 2>&1 || true
  {
    echo "--- docker compose logs --tail 60 web"
    cat "$TMP_OUT"
  } >>"$LOG"

  local headline
  case "$HEALTH_RESULT" in
    crashed) headline="The new version crashes on startup." ;;
    unhealthy) headline="The new version started, but its health check fails (it doesn't answer HTTP requests)." ;;
    timeout) headline="The new version didn't report healthy within ${HEALTH_TIMEOUT}s." ;;
    *) headline="The web container is missing after starting it." ;;
  esac
  local -a hints=("Its log is below; more with: docker compose logs --tail 200 web")
  if [[ "$HEALTH_RESULT" == crashed || "$HEALTH_RESULT" == unhealthy ]]; then
    hints+=("This is a problem in the new code rather than on this machine. Once a fix is pushed: git pull && scripts/deploy.sh")
  fi
  if output_has 'newer than this gitlib understands'; then
    hints+=("The data was written by a newer gitlib than this code. Deploy the newer code, or restore a backup made by this version.")
  fi
  if [[ "$HEALTH_RESULT" == timeout ]]; then
    hints+=("It may just be slow. Check again in a minute: docker compose ps"
      "To wait longer next time: GITLIB_DEPLOY_HEALTH_TIMEOUT=300 scripts/deploy.sh")
    if ((HELPERS_PENDING)); then
      hints+=("Once it is healthy, run scripts/deploy.sh again to move $(helper_list) to the new version too.")
    fi
    fail "$headline" "${hints[@]}"
  fi

  # Going back to the previous image is only safe if this deploy didn't upgrade the database schema.
  local saved_out
  saved_out="$(mktemp "${TMPDIR:-/tmp}/gitlib-deploy-health.XXXXXX")"
  cp "$TMP_OUT" "$saved_out"
  if ((!SCHEMA_CHANGED && HAVE_PREVIOUS)); then
    if ! start_previous_version; then APP_STATE=down; fi
  else
    APP_STATE=unhealthy
    if ((SCHEMA_CHANGED && HAVE_PREVIOUS)); then
      hints+=("" "The previous version was not started again: this deploy upgraded the database, and older code refuses it."
        "To go back anyway (anything saved since the backup is lost):"
        "  docker tag $PREVIOUS_REF $IMAGE_REF"
        "  scripts/restore.sh ${BACKUP_FILE:-<the newest backup from before this deploy>}   # stops, restores, starts"
        "  git checkout ${LAST_SHORT:-<the commit deployed before>}   # so the checkout matches what runs")
    fi
  fi
  cp "$saved_out" "$TMP_OUT"
  rm -f "$saved_out"
  fail "$headline" "${hints[@]}"
}

lan_address() {
  local ip=""
  if command -v hostname >/dev/null 2>&1; then ip="$(hostname -I 2>/dev/null | awk '{ print $1 }' || true)"; fi
  # Not ${ip:-...}: bash 3.2 (macOS) reads the apostrophe in the default as the start of a quoted string.
  if [[ -z "$ip" ]]; then ip="<this machine's IP>"; fi
  printf '%s' "$ip"
}

APP_URL=""
http_check() {
  local host=127.0.0.1
  case "$BIND" in
    0.0.0.0 | 127.0.0.1 | "" | "::" | "[::]") APP_URL="http://$(lan_address):$PORT" ;;
    *) host="$BIND" APP_URL="http://$BIND:$PORT" ;;
  esac
  if [[ "$BIND" == 127.0.0.1 ]]; then APP_URL="http://localhost:$PORT (this machine only)"; fi
  command -v curl >/dev/null 2>&1 || return 0
  local code
  code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "http://$host:$PORT/" || true)"
  if [[ "$code" == 2* || "$code" == 3* ]]; then
    ok "http://$host:$PORT answers (HTTP $code)"
  else
    warn "The container is healthy, but http://$host:$PORT doesn't answer from this machine (HTTP ${code:-000})." \
      "Check the PORTS column of  docker compose ps  and GITLIB_PORT / GITLIB_BIND in .env."
  fi
}

# AI features are off unless something turns them on, so an install from before the switch existed loses the Ask panel.
# Asks the new image's CLI (it sees .env, config.toml and the Settings page's saved value) and warns when nothing
# sets it. Only ever a warning or a note: a deploy never fails over this.
check_ai_setting() {
  local out source enabled
  if ! out="$(docker compose run --rm --no-deps -T gitlib ai status --json 2>>"$LOG")"; then
    note "Couldn't read the AI setting (gitlib ai status failed; see the log)."
    return 0
  fi
  log "ai status: $out"
  source="$(grep -o '"source":"[a-z]*"' <<<"$out" | cut -d'"' -f4 || true)"
  enabled="$(grep -o '"enabled":[a-z]*' <<<"$out" | cut -d: -f2 || true)"
  case "$source" in
    default)
      warn "AI features are off: there is no AI setting yet, and it now defaults to off." \
        "Hidden until you turn it on: the Ask panel, the Ollama settings and the Dependabot notes." \
        "To turn it on: Settings > AI in the web app (applies at once), or [ai] enabled = true in config.toml," \
        "or GITLIB_AI_ENABLED=true in .env (then run this script again)." \
        "To keep it off and silence this warning: [ai] enabled = false in config.toml."
      ;;
    env | settings | config)
      local where="by GITLIB_AI_ENABLED"
      if [[ "$source" == settings ]]; then where="on the Settings page"; elif [[ "$source" == config ]]; then where="in config.toml"; fi
      if [[ "$enabled" == true ]]; then ok "AI features are on (set $where)"; else note "AI features are off (set $where)."; fi
      ;;
    *) note "Couldn't read the AI setting (gitlib ai status said: $out)." ;;
  esac
  return 0
}

# Appsec scans run in the scan-runner container, which only starts with the `appsec` Compose profile. Asks the new
# image's CLI whether appsec is on, and warns when it is but the runner isn't running (Settings > Application security
# then says "Not reachable"). Says nothing about the runner while appsec is off. Never fails the deploy.
check_scan_runner() {
  local out enabled state health profiles
  if ! out="$(docker compose run --rm --no-deps -T gitlib appsec status --json 2>>"$LOG")"; then
    note "Couldn't read the appsec setting (gitlib appsec status failed; see the log)."
    return 0
  fi
  log "appsec status: $out"
  enabled="$(grep -o '"enabled":[a-z]*' <<<"$out" | cut -d: -f2 || true)"
  case "$enabled" in
    true) ;;
    false) return 0 ;;
    *) note "Couldn't read the appsec setting (gitlib appsec status said: $out)."; return 0 ;;
  esac

  read -r state health <<<"$(docker compose ps -a --format '{{.State}} {{.Health}}' scan-runner 2>>"$LOG" | head -n 1 || true)" || true
  log "scan-runner: state=${state:-none} health=${health:-none}"
  if [[ "$state" == running && "$health" != unhealthy ]]; then
    ok "Appsec is on and the scan runner is running${health:+ ($health)}"
    return 0
  fi

  profiles="$(env_value COMPOSE_PROFILES)"
  if [[ "$state" == running ]]; then
    warn "Appsec is on, but the scan runner's health check fails, so scans can't run." \
      "Its log: docker compose logs --tail 50 scan-runner" \
      "Restart it: docker compose up -d --build scan-runner"
  elif [[ ",${profiles// /}," != *,appsec,* ]]; then
    warn "Appsec is on, but the scan runner isn't running, so scans can't run." \
      "It only starts with the appsec Compose profile. Add COMPOSE_PROFILES=appsec to .env, then:" \
      "  docker compose up -d --build scan-runner" \
      "See docs/runbook.md, \"Appsec scan runner\". If you do not want scans, turn appsec off in Settings instead."
  else
    warn "Appsec is on and COMPOSE_PROFILES has appsec, but the scan runner isn't running (${state:-not created})." \
      "Start it: docker compose up -d --build scan-runner" \
      "If it stops again, its log says why: docker compose logs --tail 50 scan-runner"
  fi
  return 0
}

# Moves the helpers to the images built in step 3, now that the new web app is healthy, then checks the scan runner.
# Like their builds, a failure here is a warning: the app itself is up. When a container was recreated, the image it ran
# is removed unless something still tags or uses it (Docker's classic image store would keep it, untagged, for good).
do_helpers() {
  local names
  names="$(helper_list)"
  step "Starting ${names:-the other containers} on the new version"
  HELPERS_PENDING=0
  local i name state old new line
  local -a lines
  for ((i = 0; i < ${#HELPER_NAMES[@]}; i++)); do
    name="${HELPER_NAMES[$i]}" state="${HELPER_STATE[$i]:-built}"
    if [[ "$state" == missing ]]; then
      note "$name isn't started: it couldn't be built (see step 3)."
      continue
    fi
    old="$(container_image "$name")"
    if ! run_logged docker compose up -d --no-build "$name"; then
      lines=("The web app is up without it. Status: docker compose ps $name   Log: docker compose logs --tail 50 $name")
      while IFS= read -r line; do lines+=("${DIM}|${RESET} $line"); done < <(clean_output | tail -n 8)
      warn "Docker couldn't start $name." "${lines[@]}"
      continue
    fi
    new="$(container_image "$name")"
    if [[ "$state" == stale ]]; then
      note "$name is running its previous version (it couldn't be rebuilt, see step 3)."
    elif [[ -z "$old" ]]; then
      ok "Started $name"
    elif [[ "$old" == "$new" ]]; then
      ok "$name was already on this version"
    else
      ok "$name now runs the new version"
    fi
    if [[ -n "$old" && "$old" != "$new" && "$(docker image inspect -f '{{len .RepoTags}}' "$old" 2>/dev/null || true)" == 0 ]]; then
      docker image rm "$old" >>"$LOG" 2>&1 || true
    fi
  done
  check_scan_runner
}

do_cleanup() {
  step "Tidying up"
  # The image that was "previous" before this deploy has just been replaced by the one that was serving.
  # With Docker's classic image store it stays behind untagged; the containerd store has already let it go.
  if ((HAVE_PREVIOUS)) && [[ -n "$OLD_PREVIOUS_ID" && "$OLD_PREVIOUS_ID" != "$OLD_IMAGE_ID" && "$OLD_PREVIOUS_ID" != "$NEW_IMAGE_ID" ]]; then
    if docker image rm "$OLD_PREVIOUS_ID" >>"$LOG" 2>&1; then ok "Removed an older image that is no longer needed"; fi
  fi
  if ((HAVE_PREVIOUS)); then
    note "Kept the version that was running before as $PREVIOUS_REF, to go back to it quickly."
  fi
  printf '%s %s\n' "$HEAD_SHA" "$(date -u +%Y-%m-%dT%H:%MZ)" >"$STATE_FILE"
  local old_logs
  old_logs="$(ls -1t "$LOG_DIR"/deploy-[0-9]*.log 2>/dev/null | tail -n +$((LOG_KEEP + 1)) || true)"
  if [[ -n "$old_logs" ]]; then
    printf '%s\n' "$old_logs" | while IFS= read -r file; do rm -f "$file"; done
  fi
  ok "Recorded $(short HEAD) as deployed"
}

# ---------------------------------------------------------------------------------------------------------------
# Main

if ! mkdir -p "$LOG_DIR" 2>/dev/null || [[ ! -w "$LOG_DIR" ]]; then
  echo "Deploy failed: can't write the log folder $LOG_DIR." >&2
  echo "Fix: sudo chown -R \"\$USER\": \"$LOG_DIR\"   (it may have been created by an earlier run as root)" >&2
  exit 1
fi
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
if ((CHECK_ONLY)); then LOG="$LOG_DIR/deploy-$STAMP-check.log"; else LOG="$LOG_DIR/deploy-$STAMP.log"; fi
(umask 077 && : >"$LOG")
TMP_OUT="$(mktemp "${TMPDIR:-/tmp}/gitlib-deploy.XXXXXX")"

if ((!CHECK_ONLY)); then
  if mkdir "$LOCK_DIR" 2>/dev/null; then
    LOCK_HELD=1
  else
    other="$(cat "$LOCK_DIR/pid" 2>/dev/null || true)"
    if [[ -n "$other" ]] && kill -0 "$other" 2>/dev/null; then
      echo "Deploy failed: another deploy is already running (process $other). Wait for it to finish." >&2
      echo "Its log: $(cat "$LOCK_DIR/log" 2>/dev/null || echo "$LOG_DIR")" >&2
      rm -f "$LOG"
      exit 1
    fi
    rm -rf "$LOCK_DIR"
    mkdir "$LOCK_DIR"
    LOCK_HELD=1
  fi
  echo $$ >"$LOCK_DIR/pid"
  echo "$LOG" >"$LOCK_DIR/log"
fi

if ((CHECK_ONLY)); then TOTAL_STEPS=1; fi
DEPLOY_STARTED=$SECONDS
emit "${BOLD}gitlib deploy${RESET}  $(date '+%Y-%m-%d %H:%M %Z')  $ROOT"
emit "${DIM}Full log: $LOG${RESET}"
log "options: check=$CHECK_ONLY offline=$OFFLINE skip_backup=$SKIP_BACKUP no_cache=$NO_CACHE health_timeout=$HEALTH_TIMEOUT"

HEAD_SHA="" BRANCH="" PORT=4000 BIND=127.0.0.1 BACKUPS_DIR=./backups
PROJECT=gitlib IMAGE_REF=gitlib-web:latest PREVIOUS_REF=gitlib-web:previous HOLD_REF=gitlib-web:deploy-hold

step "Checking that everything is ready"
tools_ok=1 docker_ok=0
check_tools || tools_ok=0
if ((tools_ok)); then
  if check_checkout; then
    describe_changes
    check_git_credentials
  fi
  if check_docker; then docker_ok=1; fi
fi
check_env "$docker_ok"
check_tokens
if ((docker_ok)); then check_disk; fi

if ((PROBLEMS > 0)); then
  : >"$TMP_OUT"
  fail "Found $PROBLEMS problem(s), marked $I_BAD above." \
    "Fix them and run scripts/deploy.sh again (scripts/deploy.sh --check repeats just these checks)."
fi
if ((CHECK_ONLY)); then
  emit ""
  if ((WARNINGS > 0)); then
    emit "${GREEN}${BOLD}${I_OK} Ready to deploy${RESET}, with $WARNINGS warning(s) marked $I_WARN above. Nothing was changed (--check)."
  else
    emit "${GREEN}${BOLD}${I_OK} Ready to deploy.${RESET} Nothing was changed (--check)."
  fi
  exit 0
fi

do_backup
do_build
do_stop
do_migrate
do_start
do_health
do_helpers
do_cleanup

emit ""
emit "${GREEN}${BOLD}${I_OK} Deployed $(short HEAD)${BRANCH:+ ($BRANCH)} in $(duration $((SECONDS - DEPLOY_STARTED))).${RESET}"
if [[ -n "$LAST_SHA" && "$LAST_SHA" != "$HEAD_SHA" ]] && git merge-base --is-ancestor "$LAST_SHA" HEAD 2>/dev/null; then
  emit "  What's new since $(short "$LAST_SHA"):"
  while IFS= read -r line; do emit "    $line"; done < <(git log --format='%h %s' --no-decorate -n 10 "$LAST_SHA..HEAD")
  count="$(git rev-list --count "$LAST_SHA..HEAD")"
  if ((count > 10)); then emit "    ... and $((count - 10)) more (git log $(short "$LAST_SHA")..HEAD)"; fi
fi
if [[ -n "$APP_URL" ]]; then emit "  Open:    $APP_URL"; fi
if [[ -n "$BACKUP_FILE" ]]; then emit "  Backup:  $BACKUP_FILE"; fi
if ((WARNINGS > 0)); then emit "  ${YELLOW}$WARNINGS warning(s) above (marked $I_WARN) are worth a look.${RESET}"; fi
emit "  Log:     $LOG"

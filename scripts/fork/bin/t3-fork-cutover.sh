#!/usr/bin/env bash
# Moves this Mac's T3 background service onto the fork, once. Later updates come from the update box.
#   check [version]   download, verify and record today's permissions. Changes nothing, safe any time.
#   run [version]     check, then stop T3, back up, switch, and prove every permission survived.
#   undo <backup>     put back what `run` replaced, including the database as it was at the stop.
# Run it from Terminal or Ghostty. See docs/fork/FORK_ENGINEERING.md.
set -euo pipefail

export PATH="${T3_FORK_TOOLS_DIR:+$T3_FORK_TOOLS_DIR:}/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
FORK_REPO="${T3_FORK_REPO:-chasemcdizzle/t3code}"
TOOLS="${T3_BUILDER_DIR:-$HOME/code_projects/t3code-fork-builder}/scripts/fork"
TEAM_ID=SCYYUXMNA9
APP="/Applications/T3 Code (Nightly).app"
T3_DIR="$HOME/.t3"
DATA="$T3_DIR/userdata"
STATE="$T3_DIR/runtime/service-state.json"
CLI="${T3_CLI:-/opt/homebrew/bin/t3}"
LAUNCHER="$HOME/Library/Application Support/T3ServiceLauncher/T3ServiceLauncher.app"
AGENTS="$HOME/Library/LaunchAgents"
DOMAIN="gui/$(id -u)"
SERVICE=com.t3tools.t3code.service
WATCHDOG=com.chase.t3-service-watch

say() { printf '\n==> %s\n' "$*"; }
stop() { printf 'STOPPED: %s\n' "$*" >&2; exit 1; }

refuse_inside_t3() {
  local pid=$$ command
  while [[ "$pid" -gt 1 ]]; do
    command="$(ps -o comm= -p "$pid")"
    case "$command" in
      *T3ServiceLauncher | */t3 | *"T3 Code"*) stop "This terminal belongs to T3, which this script stops. Use Terminal or Ghostty." ;;
    esac
    pid="$(ps -o ppid= -p "$pid" | tr -d ' ')"
  done
}

job_loaded() { launchctl print "$DOMAIN/$1" >/dev/null 2>&1; }
job_pid() { launchctl print "$DOMAIN/$SERVICE" 2>/dev/null | sed -n 's/^[[:space:]]*pid = //p' | head -n 1; }
active_version() { jq -r .activeVersion "$STATE"; }

# A switch that stops halfway, for any reason, goes back by itself.
SWITCHING=""
on_exit() {
  [[ -n "$SWITCHING" ]] || return 0
  local backup="$SWITCHING"
  SWITCHING=""
  printf '\nThe switch did not finish.\n' >&2
  cmd_undo "$backup"
  exit 1
}
trap on_exit EXIT
trap 'exit 130' INT TERM

# Every probe runs under the launcher, whatever terminal this is, so results compare like for like.
snapshot() {
  "$TOOLS/bin/run-as-launcher" "$1" "$(command -v node)" "$TOOLS/tcc-check.ts" snapshot --out "$2"
}

prepare() {
  local version="$1"
  [[ -x "$TOOLS/bin/run-as-launcher" ]] || stop "$TOOLS is not on the new fork yet. Publish a release first."
  if [[ -z "$version" ]]; then
    version="$(gh release list -R "$FORK_REPO" --limit 100 --json tagName --jq '.[].tagName' |
      { grep -E '^v[0-9.]+-nightly\.[0-9]{8}\.[0-9]{7,}$' || true; } | sort -V | tail -n 1)"
  fi
  VERSION="${version#v}"
  [[ -n "$VERSION" ]] || stop "No fork release found on $FORK_REPO"
  WORK="$T3_DIR/fork-release/cutover/$(date +%Y%m%d-%H%M%S)"
  mkdir -p "$WORK/cli" "$WORK/backup"

  say "Downloading and verifying t3 $VERSION"
  local archive="t3-$VERSION-darwin-arm64.tar.gz"
  (cd "$WORK" && gh release download "v$VERSION" -R "$FORK_REPO" --pattern "$archive" --pattern SHA256SUMS &&
    shasum -a 256 -c SHA256SUMS)
  tar -xzf "$WORK/$archive" --strip-components=1 -C "$WORK/cli"
  rm "$WORK/$archive"
  (cd "$TOOLS/../.." && node scripts/fork/verify-mac-signature.ts --team "$TEAM_ID" "$WORK/cli/t3" "$APP")
  [[ "$("$WORK/cli/t3" --version)" == *"$VERSION"* ]] || stop "The download is not version $VERSION"

  say "Building the service launcher"
  "$TOOLS/service-launcher/build.sh" "$WORK" >/dev/null
  "$WORK/T3ServiceLauncher.app/Contents/MacOS/T3ServiceLauncher" --print-target

  say "Permissions before"
  snapshot "$LAUNCHER" "$WORK/before.json"
  say "The same permissions with the new launcher"
  snapshot "$WORK/T3ServiceLauncher.app" "$WORK/staged.json" >/dev/null
  node "$TOOLS/tcc-check.ts" compare "$WORK/before.json" "$WORK/staged.json"
}

stop_service() {
  job_loaded "$SERVICE" || return 0
  launchctl bootout --wait "$DOMAIN/$SERVICE" || true
  for ((i = 0; i < 100; i++)); do job_loaded "$SERVICE" || return 0; sleep 1; done
  stop "The service did not stop. Nothing was changed."
}

start_service() {
  for ((i = 0; i < 10; i++)); do
    if launchctl bootstrap "$DOMAIN" "$AGENTS/$SERVICE.plist" 2>/dev/null || job_loaded "$SERVICE"; then return 0; fi
    sleep 1
  done
  return 1
}

quit_app() {
  pgrep -qf "^$APP_PATTERN" || return 0
  osascript -e 'tell application id "com.t3tools.t3code" to quit' || true
  for ((i = 0; i < 60; i++)); do pgrep -qf "^$APP_PATTERN" || return 0; sleep 1; done
  stop "T3 Code is still open. Quit it, then run this again. Nothing was changed."
}
APP_PATTERN='/Applications/T3 Code \(Nightly\)\.app/Contents/MacOS/'

# Clones, so the 30 GB database costs no time or space. Only valid while the service is stopped.
back_up() {
  local backup="$1" file
  cp -p "$STATE" "$AGENTS/$SERVICE.plist" "$CLI" "$backup/"
  mkdir -p "$backup/data" "$backup/versions"
  for file in "$DATA"/*.sqlite "$DATA"/*.sqlite-wal "$DATA"/*.sqlite-shm; do
    if [[ -f "$file" ]]; then cp -c -p "$file" "$backup/data/"; fi
  done
  cp -c -R -p "$T3_DIR/runtime/versions/$(active_version)" "$backup/versions/"
  cp -c -R -p "$LAUNCHER" "$backup/"
}

swap_launcher() {
  if cmp -s "$1/Contents/MacOS/T3ServiceLauncher" "$LAUNCHER/Contents/MacOS/T3ServiceLauncher"; then return 0; fi
  rm -rf "$LAUNCHER.new"
  ditto "$1" "$LAUNCHER.new"
  rm -rf "$LAUNCHER.old"
  mv "$LAUNCHER" "$LAUNCHER.old"
  mv "$LAUNCHER.new" "$LAUNCHER"
  rm -rf "$LAUNCHER.old"
}

server_answers() {
  [[ -f "$DATA/server-runtime.json" ]] &&
    [[ "$(jq -r .serverVersion "$DATA/server-runtime.json")" == "$1" ]] &&
    curl -fs -m 5 -o /dev/null "$(jq -r .origin "$DATA/server-runtime.json")/.well-known/t3/environment"
}

verify_running() {
  local pid running
  for ((i = 0; i < 90; i++)); do
    pid="$(job_pid)"
    running="$([[ -n "$pid" ]] && ps -o comm= -p "$pid" || true)"
    if [[ "$running" == "$LAUNCHER/"* && "$(active_version)" == "$1" ]] && server_answers "$1"; then
      echo "The service runs $1 through the launcher (PID $pid)."
      return 0
    fi
    sleep 1
  done
  echo "Expected $1 under $LAUNCHER, found $(active_version) under ${running:-nothing}." >&2
  return 1
}

cmd_undo() {
  local backup="$1" old file
  [[ -f "$backup/service-state.json" ]] || stop "$backup is not a cutover backup"
  old="$(jq -r .activeVersion "$backup/service-state.json")"
  say "Going back to $old"
  quit_app
  stop_service
  # The replaced database stays next to the backup until you delete it.
  mkdir -p "$backup/replaced"
  for file in "$DATA"/*.sqlite "$DATA"/*.sqlite-wal "$DATA"/*.sqlite-shm; do
    if [[ -f "$file" ]]; then mv "$file" "$backup/replaced/"; fi
  done
  for file in "$backup"/data/*; do cp -c -p "$file" "$DATA/"; done
  if [[ ! -d "$T3_DIR/runtime/versions/$old" ]]; then cp -c -R -p "$backup/versions/$old" "$T3_DIR/runtime/versions/"; fi
  swap_launcher "$backup/T3ServiceLauncher.app"
  cp -p "$backup/service-state.json" "$STATE"
  cp -p "$backup/t3" "$CLI"
  cp -p "$backup/$SERVICE.plist" "$AGENTS/"
  rm -f "$T3_DIR/runtime/.restart-pending"
  start_service || stop "The service did not start. Run: launchctl bootstrap $DOMAIN '$AGENTS/$SERVICE.plist'"
  if [[ -f "$AGENTS/$WATCHDOG.plist" ]]; then launchctl bootstrap "$DOMAIN" "$AGENTS/$WATCHDOG.plist" 2>/dev/null || true; fi
  verify_running "$old"
  open -a "$APP"
}

cmd_run() {
  # macOS can forbid a terminal to change apps. A new date on one file finds out and changes nothing.
  touch "$LAUNCHER/Contents/Info.plist" 2>/dev/null ||
    stop "macOS keeps this terminal from changing apps. Allow it in System Settings, Privacy & Security, App Management."
  prepare "$1"
  local backup="$WORK/backup"
  say "Ready to switch from $(active_version) to $VERSION"
  echo "This quits T3 Code and restarts its service. Every running agent turn and terminal ends."
  read -r -p "Type 'switch' to continue: " answer
  [[ "$answer" == switch ]] || stop "Nothing was changed."

  quit_app
  if job_loaded "$WATCHDOG"; then launchctl bootout "$DOMAIN/$WATCHDOG" || true; fi
  stop_service
  say "Backing up to $backup"
  if ! back_up "$backup"; then
    start_service || true
    stop "The backup failed, so the old service was started again. Nothing was changed."
  fi
  SWITCHING="$backup"

  # The new version installs itself, from the fork's own feed, with upstream's own install code.
  say "Switching"
  swap_launcher "$WORK/T3ServiceLauncher.app"
  "$WORK/cli/t3" update "$VERSION" --yes
  # `update` moves the `t3` command only when it was started through it.
  T3CODE_INSTALL_BIN_DIR="$(dirname "$CLI")" "$T3_DIR/runtime/versions/$VERSION/t3" install
  verify_running "$VERSION"
  # From here on the service works, so a lost permission is reported instead of undone.
  SWITCHING=""
  echo "Undo, if you need to: $0 undo '$backup'"

  say "Permissions after the switch"
  snapshot "$LAUNCHER" "$WORK/after.json"
  node "$TOOLS/tcc-check.ts" compare "$WORK/before.json" "$WORK/after.json"

  say "Permissions after a restart"
  launchctl kickstart -k "$DOMAIN/$SERVICE"
  verify_running "$VERSION"
  snapshot "$LAUNCHER" "$WORK/restarted.json" >/dev/null
  node "$TOOLS/tcc-check.ts" compare "$WORK/before.json" "$WORK/restarted.json"

  # Retired last, so a failed switch still has it to go back to.
  if [[ -f "$AGENTS/$WATCHDOG.plist" ]]; then mv "$AGENTS/$WATCHDOG.plist" "$backup/$WATCHDOG.plist.retired"; fi
  rm -rf "$WORK/cli" "$WORK/T3ServiceLauncher.app"
  open -a "$APP"
  say "Done. The service is on $VERSION."
  echo "Delete the backup in a few days. It holds disk space as the database changes."
}

case "${1:-}" in
  check) prepare "${2:-}"; rm -rf "$WORK/cli" "$WORK/backup" "$WORK/T3ServiceLauncher.app"; say "Everything checks out for $VERSION. Nothing was changed." ;;
  run) refuse_inside_t3; cmd_run "${2:-}" ;;
  undo) refuse_inside_t3; cmd_undo "${2:?usage: t3-fork-cutover.sh undo <backup>}" ;;
  *) sed -n '2,6s/^# \{0,1\}//p' "$0"; exit 2 ;;
esac

#!/usr/bin/env bash
# Installs the fork's commands to ~/.local/bin and checks the fork's rules before each push from
# this checkout. The hook stays untracked: a tracked one makes check:changed run every test.
set -euo pipefail

root="$(cd "$(dirname "$0")/../../.." && pwd)"
for name in t3-fork-release t3-fork-cutover.sh; do
  target="$HOME/.local/bin/$name"
  if [[ -f "$target" ]] && ! cmp -s "$root/scripts/fork/bin/$name" "$target"; then
    cp -p "$target" "$target.bak-$(date +%Y%m%d-%H%M%S)"
  fi
  install -m 755 "$root/scripts/fork/bin/$name" "$target"
  echo "Installed $target"
done

hook="$root/.vite-hooks/pre-push"
exclude="$(git -C "$root" rev-parse --path-format=absolute --git-common-dir)/info/exclude"
grep -qxF /.vite-hooks/pre-push "$exclude" 2>/dev/null || echo /.vite-hooks/pre-push >>"$exclude"
echo 'if [ -f scripts/fork/check-fork-footprint.ts ]; then node scripts/fork/check-fork-footprint.ts; fi' >"$hook"
chmod 755 "$hook"
echo "Installed $hook"

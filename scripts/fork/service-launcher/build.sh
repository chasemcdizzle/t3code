#!/usr/bin/env bash
# Builds and signs T3ServiceLauncher.app: build.sh <output directory> [signing identity]
# Rebuild it only when this folder changes. Its grants depend on the bundle id and team, so both
# are checked here against what macOS stores for the installed copy.
set -euo pipefail

source_dir="$(cd "$(dirname "$0")" && pwd)"
app="${1:?usage: build.sh <output directory> [signing identity]}/T3ServiceLauncher.app"
identity="${2:-Developer ID Application: Nicholas Chase (SCYYUXMNA9)}"
installed="$HOME/Library/Application Support/T3ServiceLauncher/T3ServiceLauncher.app"

[[ -e "$app" ]] && { echo "$app already exists" >&2; exit 1; }
mkdir -p "$app/Contents/MacOS"
cp "$source_dir/Info.plist" "$app/Contents/Info.plist"
clang -std=c17 -Os -Wall -Wextra -Werror -mmacosx-version-min=13.0 \
  -o "$app/Contents/MacOS/T3ServiceLauncher" "$source_dir/main.c"
codesign --force --options runtime --timestamp --entitlements "$source_dir/entitlements.plist" \
  --sign "$identity" "$app"
codesign --verify --strict "$app"

if [[ -d "$installed" ]]; then
  requirement="$(codesign -d -r- "$installed" 2>/dev/null | sed -n 's/^designated => //p')"
  codesign --verify -R="$requirement" "$app"
  echo "Keeps the installed copy's grants."
fi
echo "$app"

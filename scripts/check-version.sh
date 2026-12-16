#!/usr/bin/env bash
# Fails when the release version is not the same everywhere it is written down.
# Single source of truth: the VERSION file at the repo root.
#   usage: scripts/check-version.sh [tag]      e.g. scripts/check-version.sh v1.27.0
set -euo pipefail
cd "$(dirname "$0")/.."
v="$(tr -d '[:space:]' < VERSION)"
[[ "$v" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] || { echo "VERSION '$v' is not SemVer (MAJOR.MINOR.PATCH)" >&2; exit 1; }
bad=0
check() { [[ "$2" == "$v" ]] || { echo "$1 is '$2', VERSION is '$v'" >&2; bad=1; }; }
check packages/openclaw-superlink/package.json "$(node -p "require('./packages/openclaw-superlink/package.json').version")"
check packages/openclaw-superlink/openclaw.plugin.json "$(node -p "require('./packages/openclaw-superlink/openclaw.plugin.json').version")"
grep -q "^## \[$v\]" CHANGELOG.md || { echo "CHANGELOG.md has no '## [$v]' section" >&2; bad=1; }
if [[ -n "${1:-}" ]]; then check "tag" "${1#v}"; fi
[[ $bad -eq 0 ]] && echo "version $v consistent"
exit $bad

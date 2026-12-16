#!/usr/bin/env bash
# Prints the CHANGELOG.md section for one version (used as the GitHub Release body).
#   usage: scripts/release-notes.sh 1.27.0
set -euo pipefail
cd "$(dirname "$0")/.."
v="${1#v}"
awk -v h="## [$v]" 'index($0,h)==1{f=1;next} f&&/^## \[/{exit} f' CHANGELOG.md | sed -e "/./,\$!d" -e :a -e '/^\n*$/{$d;N;ba' -e '}'

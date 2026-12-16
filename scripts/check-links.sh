#!/usr/bin/env bash
# Verifies that relative links in tracked Markdown files point to existing files.
set -u
cd "$(git rev-parse --show-toplevel)"
bad=0
while IFS= read -r f; do
  [ -f "$f" ] || continue
  d=$(dirname "$f")
  grep -o '\](\([^)#]*\)[^)]*)' "$f" | sed 's/^](//;s/)$//' | while IFS= read -r l; do
    t=${l%%#*}
    case "$t" in ''|http*|mailto:*) continue;; esac
    [ -e "$d/$t" ] || echo "BROKEN: $f -> $l"
  done
done < <(git ls-files '*.md'; git ls-files --others --exclude-standard '*.md') | sort -u > /tmp/links.$$ 
cat /tmp/links.$$; n=$(wc -l < /tmp/links.$$); rm -f /tmp/links.$$
[ "$n" -eq 0 ] && echo "links ok" || exit 1

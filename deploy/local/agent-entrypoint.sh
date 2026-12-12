#!/bin/sh
# Wait until the Hub answers, then keep applying skill commands.
set -eu
i=0
until wget -q -O /dev/null http://hub:8080/healthz; do
  i=$((i + 1))
  if [ "$i" -gt 60 ]; then
    echo "hub did not become ready" >&2
    exit 1
  fi
  sleep 2
done
exec node /opt/superlink/dist/inventory/cli.js --watch

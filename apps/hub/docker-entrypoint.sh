#!/bin/sh
# Discover an ephemeral ngrok URL over the internal network when no fixed
# HUB_PUBLIC_URL is configured; otherwise pass through unchanged.
set -eu

if [ -z "${HUB_PUBLIC_URL:-}" ]; then
  admin="${NGROK_ADMIN_INTERNAL_URL:-http://ngrok:4040}"
  echo "hub-entrypoint: HUB_PUBLIC_URL not set, discovering from $admin ..." >&2
  i=0
  url=""
  while [ "$i" -lt 60 ]; do
    body="$(wget -q -T 2 -O - "$admin/api/tunnels" 2>/dev/null || true)"
    url="$(printf '%s' "$body" | sed -n 's/.*"public_url":"\([^"]*\)".*/\1/p' | head -n1)"
    if [ -n "$url" ]; then
      break
    fi
    i=$((i + 1))
    sleep 1
  done
  if [ -z "$url" ]; then
    echo "hub-entrypoint: FATAL: could not discover public URL from $admin within 60s" >&2
    exit 1
  fi
  echo "hub-entrypoint: discovered public URL: $url" >&2
  export HUB_PUBLIC_URL="$url"
fi

exec /usr/local/bin/superlink-hub "$@"

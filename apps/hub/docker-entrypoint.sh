#!/bin/sh
# The image starts as root so the edge desired volume can be made writable by
# the unprivileged runtime user, then the process drops privileges.
# The public URL is adopted from the edge status file after the process is up.
# Ngrok's inspection API is loopback-only inside the edge container, so this
# entrypoint does not call it.
set -eu

if [ "$(id -u)" -eq 0 ]; then
  mkdir -p /data/attachments /data/edge/in
  chown superlink:superlink /data/attachments /data/edge/in
  # The admin TLS key is mounted from the host. Root reads it whatever its mode is, so the host file
  # can stay private (0600) instead of world-readable: hand the process its own copy, readable only by it.
  if [ -n "${HUB_ADMIN_TLS_KEY_FILE:-}" ] && [ -r "$HUB_ADMIN_TLS_KEY_FILE" ]; then
    mkdir -p /run/hub-tls
    chmod 700 /run/hub-tls
    cp "$HUB_ADMIN_TLS_KEY_FILE" /run/hub-tls/server.key
    chown -R superlink:superlink /run/hub-tls
    chmod 400 /run/hub-tls/server.key
    export HUB_ADMIN_TLS_KEY_FILE=/run/hub-tls/server.key
  fi
  exec su-exec superlink:superlink "$0" "$@"
fi

exec /usr/local/bin/superlink-hub "$@"

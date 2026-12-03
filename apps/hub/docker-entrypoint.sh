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
  exec su-exec superlink:superlink "$0" "$@"
fi

exec /usr/local/bin/superlink-hub "$@"

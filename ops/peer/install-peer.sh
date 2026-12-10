#!/usr/bin/env bash
# Pasang daemon peer SuperLink di mesin Hermes. Jalankan sebagai root.
# Pemakaian: sudo ./install-peer.sh /path/openclaw-superlink-1.1.0.tgz
set -euo pipefail
TGZ="${1:?path ke openclaw-superlink-<versi>.tgz}"
HERE="$(cd "$(dirname "$0")" && pwd)"
command -v node >/dev/null || { echo "Node.js >= 22 belum terpasang" >&2; exit 1; }
[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 22 ] || { echo "Node.js >= 22 diperlukan" >&2; exit 1; }

id superlink >/dev/null 2>&1 || useradd --system --home /var/lib/superlink-peer --shell /usr/sbin/nologin superlink
install -d -o superlink -g superlink -m 700 /var/lib/superlink-peer
install -d -m 750 -o root -g superlink /etc/superlink-peer
install -d /opt/superlink-peer
( cd /opt/superlink-peer && npm init -y >/dev/null 2>&1 || true; npm install --omit=dev "$TGZ" )
[ -f /etc/superlink-peer/superlink-peer.env ] || \
  install -m 640 -o root -g superlink "$HERE/superlink-peer.env.example" /etc/superlink-peer/superlink-peer.env
install -m 644 "$HERE/superlink-peer.service" /etc/systemd/system/superlink-peer.service
systemctl daemon-reload
cat <<MSG
Terpasang. Langkah berikutnya:
 1. Edit /etc/superlink-peer/superlink-peer.env (URL Hub, URL A2A, bearer).
 2. Join (sekali, token invite dari owner):
    sudo -u superlink env \$(grep -v '^#' /etc/superlink-peer/superlink-peer.env | xargs) \\
      node /opt/superlink-peer/node_modules/@openclaw/superlink/dist/peer/cli.js join --token <TOKEN> --hub https://HUB
 3. Setelah owner approve: systemctl enable --now superlink-peer && journalctl -u superlink-peer -f
MSG

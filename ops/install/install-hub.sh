#!/usr/bin/env bash
# Pasang SuperLink Hub tanpa Docker (Linux/macOS), tanpa root. Satu perintah.
# Pemakaian:
#   ./install-hub.sh --owner-public-key <hasil "superlink-owner whoami"> [--pg-url postgres://...] [--bind 127.0.0.1:8080]
#                    [--dir ~/.superlink] [--binary /path/superlink-hub] [--release-tag vX.Y.Z] [--no-service]
# Tanpa --pg-url dibuat instance PostgreSQL privat (butuh initdb, pg_ctl, psql terpasang).
set -euo pipefail
OWNER_KEY=""; OWNER_ID="owner"; DIR="$HOME/.superlink"; PGURL=""; PGPORT=55432; BIND="127.0.0.1:8080"
BINARY=""; TAG=""; REPO="yeremiapane/Plugins-Openclaw"; NOSVC=0
while [ $# -gt 0 ]; do
  case "$1" in
    --owner-public-key) OWNER_KEY="$2"; shift 2;; --owner-id) OWNER_ID="$2"; shift 2;;
    --dir) DIR="$2"; shift 2;; --pg-url) PGURL="$2"; shift 2;; --pg-port) PGPORT="$2"; shift 2;;
    --bind) BIND="$2"; shift 2;; --binary) BINARY="$2"; shift 2;; --release-tag) TAG="$2"; shift 2;;
    --repo) REPO="$2"; shift 2;; --no-service) NOSVC=1; shift;;
    *) echo "argumen tidak dikenal: $1" >&2; exit 2;;
  esac
done
[[ "$OWNER_KEY" =~ ^[A-Za-z0-9_-]{43}$ ]] || { echo "--owner-public-key wajib: base64url 43 karakter (superlink-owner whoami)" >&2; exit 2; }
command -v openssl >/dev/null || { echo "openssl diperlukan" >&2; exit 1; }
umask 077
mkdir -p "$DIR/bin" "$DIR/data"
OS="$(uname -s | tr A-Z a-z)"; ARCH="$(uname -m)"
case "$ARCH" in x86_64|amd64) ARCH=amd64;; aarch64|arm64) ARCH=arm64;; *) echo "arsitektur tidak didukung: $ARCH" >&2; exit 1;; esac
HERE="$(cd "$(dirname "$0")" && pwd)"; ROOT="$(cd "$HERE/../.." && pwd)"
EXE="$DIR/bin/superlink-hub"

# --- 1. binary ---
if [ -n "$BINARY" ]; then cp "$BINARY" "$EXE"
elif [ -f "$ROOT/apps/hub/go.mod" ] && command -v go >/dev/null; then
  echo "Build Hub dari source..."; (cd "$ROOT/apps/hub" && CGO_ENABLED=0 go build -trimpath -o "$EXE" ./cmd/superlink-hub)
else
  command -v curl >/dev/null || { echo "curl diperlukan" >&2; exit 1; }
  [ -n "$TAG" ] || TAG="$(curl -fsSL "https://api.github.com/repos/$REPO/releases/latest" | sed -n 's/.*"tag_name": *"\([^"]*\)".*/\1/p' | head -1)"
  NAME="superlink-$TAG-$OS-$ARCH.tar.gz"; T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
  curl -fsSL "https://github.com/$REPO/releases/download/$TAG/$NAME" -o "$T/$NAME"
  curl -fsSL "https://github.com/$REPO/releases/download/$TAG/SHA256SUMS" -o "$T/SHA256SUMS"
  WANT="$(grep " $NAME\$" "$T/SHA256SUMS" | cut -d' ' -f1)"
  GOT="$( (sha256sum "$T/$NAME" 2>/dev/null || shasum -a 256 "$T/$NAME") | cut -d' ' -f1)"
  [ -n "$WANT" ] && [ "$WANT" = "$GOT" ] || { echo "checksum $NAME tidak cocok; dibatalkan" >&2; exit 1; }
  tar -xzf "$T/$NAME" -C "$T"; cp "$(find "$T" -name superlink-hub -type f | head -1)" "$EXE"
fi
chmod 755 "$EXE"

# --- 2. PostgreSQL ---
PGSTART=""
if [ -z "$PGURL" ]; then
  for c in initdb pg_ctl psql; do command -v "$c" >/dev/null || { echo "PostgreSQL belum terpasang ($c tidak ada). Pasang PostgreSQL 14+ atau beri --pg-url." >&2; exit 1; }; done
  if [ ! -f "$DIR/pgdata/PG_VERSION" ]; then
    [ ! -f "$DIR/hub.env" ] || { echo "$DIR/hub.env ada tetapi pgdata tidak; pakai --pg-url atau bersihkan $DIR" >&2; exit 1; }
    PGPASS="$(openssl rand -hex 18)"; printf '%s' "$PGPASS" > "$DIR/.pgpw"
    initdb -D "$DIR/pgdata" -U superlink -A scram-sha-256 --pwfile="$DIR/.pgpw" -E UTF8 >/dev/null; rm -f "$DIR/.pgpw"
    PGURL="postgres://superlink:$PGPASS@127.0.0.1:$PGPORT/superlink?sslmode=disable"
    NEWDB=1
  fi
  PGSTART="pg_ctl -D '$DIR/pgdata' -o '-p $PGPORT -c listen_addresses=127.0.0.1 -c unix_socket_directories=' -l '$DIR/pg.log' -w start >/dev/null"
  (echo > "/dev/tcp/127.0.0.1/$PGPORT") 2>/dev/null || eval "$PGSTART"
  if [ "${NEWDB:-0}" = 1 ]; then PGPASSWORD="$PGPASS" psql -h 127.0.0.1 -p "$PGPORT" -U superlink -d postgres -tAc 'create database superlink' >/dev/null; fi
fi

# --- 3. konfigurasi (dibuat sekali, tidak ditimpa) ---
TOKEN=""
if [ ! -f "$DIR/hub.env" ]; then
  TOKEN="$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n')"
  SHA="$(printf '%s' "$TOKEN" | openssl dgst -sha256 | sed 's/.*= *//')"
  {
    echo "DATABASE_URL=$PGURL"; echo "HUB_BIND_ADDR=$BIND"; echo "HUB_OWNER_ID=$OWNER_ID"
    echo "HUB_OWNER_API_TOKEN_SHA256=$SHA"; echo "HUB_OWNER_GRANT_SECRET=$(openssl rand -base64 48 | tr -d '\n')"
    echo "HUB_OWNER_PUBLIC_KEY=$OWNER_KEY"; echo "HUB_ATTACHMENT_STORAGE_DIR=$DIR/data/attachments"
  } > "$DIR/hub.env"; chmod 600 "$DIR/hub.env"
fi

# --- 4. launcher + layanan ---
{
  echo '#!/usr/bin/env bash'; echo 'set -a; . "$(dirname "$0")/hub.env"; set +a'
  [ -z "$PGSTART" ] || echo "(echo > /dev/tcp/127.0.0.1/$PGPORT) 2>/dev/null || $PGSTART"
  echo 'exec "$(dirname "$0")/bin/superlink-hub" >> "$(dirname "$0")/hub.log" 2>&1'
} > "$DIR/run-hub.sh"; chmod 700 "$DIR/run-hub.sh"

if [ "$NOSVC" = 1 ]; then nohup "$DIR/run-hub.sh" >/dev/null 2>&1 &
elif [ "$OS" = linux ] && command -v systemctl >/dev/null; then
  U="$HOME/.config/systemd/user"; mkdir -p "$U"
  printf '[Unit]\nDescription=SuperLink Hub\nAfter=network-online.target\n\n[Service]\nExecStart=%s/run-hub.sh\nRestart=always\nRestartSec=3\n\n[Install]\nWantedBy=default.target\n' "$DIR" > "$U/superlink-hub.service"
  systemctl --user daemon-reload; systemctl --user enable --now superlink-hub
  loginctl enable-linger "$USER" 2>/dev/null || echo "catatan: jalankan 'sudo loginctl enable-linger $USER' agar Hub hidup tanpa login"
elif [ "$OS" = darwin ]; then
  P="$HOME/Library/LaunchAgents/com.superlink.hub.plist"; mkdir -p "$(dirname "$P")"
  printf '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>Label</key><string>com.superlink.hub</string><key>ProgramArguments</key><array><string>%s/run-hub.sh</string></array><key>RunAtLoad</key><true/><key>KeepAlive</key><true/></dict></plist>\n' "$DIR" > "$P"
  launchctl unload "$P" 2>/dev/null || true; launchctl load "$P"
else echo "systemd/launchd tidak ada: Hub dijalankan tanpa layanan"; nohup "$DIR/run-hub.sh" >/dev/null 2>&1 &
fi

# --- 5. cek siap ---
HP="${BIND/0.0.0.0/127.0.0.1}"
for _ in $(seq 1 40); do curl -fs -o /dev/null "http://$HP/readyz" 2>/dev/null && { OK=1; break; }; sleep 1; done
[ "${OK:-0}" = 1 ] || { echo "Hub belum siap. Lihat $DIR/hub.log" >&2; exit 1; }
echo; echo "Hub siap di http://$HP (konfigurasi: $DIR/hub.env)"
[ -z "$TOKEN" ] || { echo "Token API owner (tampil SEKALI, simpan aman, jangan ditempel ke chat):"; echo "  $TOKEN"; }
echo "Berikutnya: taruh Hub di belakang reverse proxy HTTPS bila diakses dari luar mesin ini."

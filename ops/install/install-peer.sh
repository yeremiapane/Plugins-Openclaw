#!/usr/bin/env bash
# Pasang peer SuperLink tanpa Docker (Linux/macOS), tanpa root. Satu perintah.
# Pemakaian:
#   export SUPERLINK_A2A_BEARER='<bearer agent lokal>'
#   ./install-peer.sh --token <undangan> --hub https://hub.contoh.com --a2a-url http://127.0.0.1:18789 [--package x.tgz|https://...] [--no-service]
set -euo pipefail
TOKEN=""; HUB=""; A2A=""; PKG=""; NOSVC=0; REPO="yeremiapane/Plugins-Openclaw"
while [ $# -gt 0 ]; do
  case "$1" in
    --token) TOKEN="$2"; shift 2;; --hub) HUB="$2"; shift 2;; --a2a-url) A2A="$2"; shift 2;;
    --package) PKG="$2"; shift 2;; --repo) REPO="$2"; shift 2;; --no-service) NOSVC=1; shift;;
    *) echo "argumen tidak dikenal: $1" >&2; exit 2;;
  esac
done
[ -n "$TOKEN" ] && [ -n "$HUB" ] && [ -n "$A2A" ] || { echo "wajib: --token --hub --a2a-url" >&2; exit 2; }
[ -n "${SUPERLINK_A2A_BEARER:-}" ] || { echo "set SUPERLINK_A2A_BEARER dulu (bearer A2A agent lokal)" >&2; exit 2; }
command -v node >/dev/null || { echo "Node.js >= 22 belum terpasang" >&2; exit 1; }
[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 22 ] || { echo "Node.js >= 22 diperlukan" >&2; exit 1; }
command -v npm >/dev/null || { echo "npm tidak ditemukan" >&2; exit 1; }

TMP=""
cleanup() { [ -z "$TMP" ] || rm -rf "$TMP"; }; trap cleanup EXIT
if [ -z "$PKG" ] || [[ "$PKG" == https://* ]]; then
  command -v curl >/dev/null || { echo "curl diperlukan untuk mengunduh paket" >&2; exit 1; }
  TMP="$(mktemp -d)"
  if [ -z "$PKG" ]; then
    URL="$(curl -fsSL "https://api.github.com/repos/$REPO/releases/latest" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const a=JSON.parse(s).assets.find(x=>/^openclaw-superlink-.*\.tgz$/.test(x.name));if(!a)process.exit(1);console.log(a.browser_download_url)})')" \
      || { echo "rilis terbaru tidak punya paket .tgz; pakai --package" >&2; exit 1; }
  else URL="$PKG"; fi
  curl -fsSL "$URL" -o "$TMP/pkg.tgz"; PKG="$TMP/pkg.tgz"
fi

# Prefix npm di home user supaya tidak butuh sudo.
PREFIX="${SUPERLINK_NPM_PREFIX:-$HOME/.superlink/npm}"
mkdir -p "$PREFIX"
npm install -g --omit=dev --prefix "$PREFIX" "$PKG"
BIN="$PREFIX/bin/superlink-peer"
[ -x "$BIN" ] || { echo "superlink-peer tidak ditemukan di $PREFIX/bin" >&2; exit 1; }

export SUPERLINK_A2A_URL="$A2A" SUPERLINK_NO_AUTORUN=1
"$BIN" join --token "$TOKEN" --hub "$HUB"
[ "$NOSVC" = 1 ] || "$BIN" service install --start
echo "Selesai. Minta owner menyetujui pairing di dashboard; peer terhubung otomatis setelahnya."
echo "Cek: $BIN status ; $BIN service status"

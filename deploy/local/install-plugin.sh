#!/bin/sh
# Installs the trial plugin into $HOME/.local so it survives on the home volume.
set -eu

if [ -z "${HOME:-}" ]; then
  echo "HOME is not set" >&2
  exit 1
fi

export PATH="$HOME/.local/bin:$PATH"
mkdir -p "$HOME/.local"
tgz=/opt/plugin/openclaw-superlink.tgz
if [ ! -f "$tgz" ]; then
  echo "paket plugin tidak ada di $tgz" >&2
  exit 1
fi

# npm links the bin to the ESM file. Node then sees a different path than
# import.meta.url, so the CLI returns without doing anything. Replace the link.
write_peer_bin() {
  bin="$HOME/.local/bin/superlink-peer"
  rm -f "$bin"
  cat > "$bin" <<'EOF'
#!/bin/sh
root="$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)"
exec node "$root/lib/node_modules/@openclaw/superlink/dist/peer/cli.js" "$@"
EOF
  chmod 755 "$bin"
}

runtime="${OPENCLAW_SUPERLINK_RUNTIME:-}"

if [ "$runtime" = "openclaw" ]; then
  if ! command -v openclaw >/dev/null 2>&1; then
    echo "Memasang CLI openclaw ke $HOME/.local. Langkah ini mengunduh paket dari npm."
    if ! npm install -g --prefix "$HOME/.local" openclaw; then
      echo "Pemasangan openclaw gagal. CLI resmi meminta Node >=24.16 <25 atau >=26.1. Image ini memakai $(node -v)." >&2
      exit 1
    fi
  else
    echo "CLI openclaw sudah ada: $(command -v openclaw)"
  fi
  echo "Memasang bin superlink-peer dari paket uji."
  npm install -g --prefix "$HOME/.local" "$tgz"
  write_peer_bin
  echo "Mendaftarkan plugin ke OpenClaw."
  if ! openclaw plugins install "$tgz"; then
    echo "plugins install pada berkas tgz ditolak. Mencoba bentuk npm-pack." >&2
    openclaw plugins install "npm-pack:$tgz"
  fi
  echo
  echo "Plugin terpasang. SUPERLINK_ROLE=peer sudah diatur oleh compose."
  echo "Buat undangan di dashboard, lalu:"
  echo "  openclaw superlink join --token <TOKEN> --hub http://hub:8080"
  echo "Jika perintah itu ditolak, pakai CLI yang sama:"
  echo "  superlink-peer join --token <TOKEN> --hub http://hub:8080"
  echo "Jawab y setelah SAS dan fingerprint cocok dengan layar owner."
  echo "Container ini lalu menjalankan sambungan sendiri. Agen muncul di peta tanpa perintah run."
  echo "Jangan jalankan openclaw gateway bersamaan: itu membuka sambungan kedua."
else
  echo "Memasang superlink-peer ke $HOME/.local."
  echo "Hermes tidak memuat openclaw.plugin.json. Paket yang sama dipasang sebagai CLI."
  npm install -g --prefix "$HOME/.local" "$tgz"
  write_peer_bin
  echo
  echo "Buat undangan di dashboard, lalu:"
  echo "  superlink-peer join --token <TOKEN> --hub http://hub:8080"
  echo "Jawab y setelah SAS dan fingerprint cocok dengan layar owner."
  echo "Container ini lalu menjalankan sambungan sendiri."
  echo "Agen dan konfigurasinya muncul di peta hanya jika program hermes terpasang."
fi

#!/bin/sh
# Build and start the local trial stack. Safe to run again.
set -eu
cd "$(dirname "$0")"

if ! docker compose version >/dev/null 2>&1; then
  echo "Docker Compose tidak ditemukan." >&2
  exit 1
fi
if ! command -v openssl >/dev/null 2>&1 || ! command -v node >/dev/null 2>&1; then
  echo "openssl dan node diperlukan untuk membuat kunci lokal." >&2
  exit 1
fi

for p in 18080 18088; do
  if ss -ltn 2>/dev/null | grep -q ":${p} "; then
    if ! docker compose -f compose.yaml ps --format '{{.Ports}}' 2>/dev/null | grep -q ":${p}->"; then
      echo "Port ${p} sudah dipakai oleh proses lain. Hentikan proses itu sebelum menjalankan uji lokal." >&2
      exit 1
    fi
  fi
done

if [ ! -f secrets/hub.env ]; then
  node ./gen-secrets.mjs
fi
if ! grep -q '^pbkdf2\$600000\$' secrets/password.hash; then
  echo "Hash kata sandi di secrets/password.hash tidak utuh. Hapus deploy/local/secrets lalu jalankan ulang." >&2
  exit 1
fi

if [ ! -f secrets/tls/hub/server.pem ] || [ ! -f secrets/tls/dashboard/dash.pem ]; then
  work=secrets/tls/work
  mkdir -p "$work" secrets/tls/hub secrets/tls/hub-client secrets/tls/dashboard
  (
    cd "$work"
    umask 077
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-384 -nodes -days 825 \
      -subj "/CN=superlink-local-ca" -keyout ca.key -out ca.pem 2>/dev/null
    openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-384 -nodes \
      -subj "/CN=hub" -keyout server.key -out server.csr 2>/dev/null
    printf 'subjectAltName=DNS:hub,DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n' > server.ext
    openssl x509 -req -in server.csr -CA ca.pem -CAkey ca.key -CAcreateserial \
      -days 825 -extfile server.ext -out server.pem 2>/dev/null
    openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-384 -nodes \
      -subj "/CN=dashboard-bff" -keyout client.key -out client.csr 2>/dev/null
    printf 'extendedKeyUsage=clientAuth\n' > client.ext
    openssl x509 -req -in client.csr -CA ca.pem -CAkey ca.key -CAcreateserial \
      -days 825 -extfile client.ext -out client.pem 2>/dev/null
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 825 \
      -subj "/CN=localhost" \
      -addext "subjectAltName=DNS:localhost,IP:127.0.0.1" \
      -keyout dash.key -out dash.pem 2>/dev/null
  )
  cp "$work/ca.pem" "$work/server.pem" "$work/server.key" secrets/tls/hub/
  cp "$work/ca.pem" "$work/client.pem" "$work/client.key" secrets/tls/hub-client/
  cp "$work/dash.pem" "$work/dash.key" secrets/tls/dashboard/
  chmod 755 secrets/tls secrets/tls/hub secrets/tls/hub-client secrets/tls/dashboard
  chmod 644 secrets/tls/hub/* secrets/tls/hub-client/* secrets/tls/dashboard/*
  rm -rf "$work"
fi
chmod 755 secrets/dash-key secrets/tls secrets/tls/hub secrets/tls/hub-client secrets/tls/dashboard
chmod 644 secrets/dash-key/sign.key secrets/password.hash secrets/tls/hub/* secrets/tls/hub-client/* secrets/tls/dashboard/*

mkdir -p \
  agent-home/.claude/skills/catatan-lokal \
  agent-home/.codex/skills/catatan-lokal \
  agent-home/superlink
if [ ! -f agent-home/.claude/settings.json ]; then
  cp fixtures/claude/settings.json agent-home/.claude/settings.json
fi
if [ ! -f agent-home/.claude/skills/catatan-lokal/SKILL.md ]; then
  cp fixtures/claude/skills/catatan-lokal/SKILL.md agent-home/.claude/skills/catatan-lokal/SKILL.md
fi
if [ ! -f agent-home/.codex/config.toml ]; then
  cp fixtures/codex/config.toml agent-home/.codex/config.toml
fi
if [ ! -f agent-home/.codex/skills/catatan-lokal/SKILL.md ]; then
  cp fixtures/codex/skills/catatan-lokal/SKILL.md agent-home/.codex/skills/catatan-lokal/SKILL.md
fi
if [ ! -f agent-home/superlink/owner.key ]; then
  cp secrets/owner.key agent-home/superlink/owner.key
  chmod 600 agent-home/superlink/owner.key
fi

docker compose -f compose.yaml up -d --build

echo "Menunggu dashboard…"
i=0
until curl -kf -o /dev/null --max-time 3 https://127.0.0.1:18088/; do
  i=$((i + 1))
  if [ "$i" -gt 90 ]; then
    echo "Dashboard belum menjawab." >&2
    docker compose -f compose.yaml logs --tail 60 hub dashboard agent >&2 || true
    exit 1
  fi
  sleep 2
done

echo "DASHBOARD_READY"
echo "Buka https://127.0.0.1:18088"
echo "Pengguna: admin"
echo "Kata sandi: superlink-local"
echo "Sertifikat ditandatangani sendiri. Lanjutkan di peramban."
echo "Hentikan dengan: docker compose -f deploy/local/compose.yaml down"

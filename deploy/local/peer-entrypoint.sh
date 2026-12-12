#!/bin/sh
# Keeps the trial peer container alive and seeds files only when they are missing.
set -eu

if [ "${START_A2A_STUB:-}" = "1" ]; then
  node /opt/superlink-trial/a2a-stub.mjs >/tmp/a2a-stub.log 2>&1 &
  i=0
  until node -e "fetch('http://127.0.0.1:9900/healthz').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"; do
    i=$((i + 1))
    if [ "$i" -gt 50 ]; then
      echo "a2a stub did not become ready" >&2
      cat /tmp/a2a-stub.log >&2 || true
      exit 1
    fi
    sleep 0.2
  done
fi

if [ -n "${OPENCLAW_SUPERLINK_CONFIG_FILE:-}" ] && [ ! -e "$OPENCLAW_SUPERLINK_CONFIG_FILE" ]; then
  mkdir -p "$(dirname "$OPENCLAW_SUPERLINK_CONFIG_FILE")"
  case "$OPENCLAW_SUPERLINK_CONFIG_FILE" in
    *.yaml|*.yml)
      cat > "$OPENCLAW_SUPERLINK_CONFIG_FILE" <<'EOF'
model:
  provider: "local"
  default: "stub"
agent:
  max_turns: 8
EOF
      ;;
    *.json)
      cat > "$OPENCLAW_SUPERLINK_CONFIG_FILE" <<'EOF'
{
  "agents": {
    "defaults": {
      "model": { "primary": "local/stub" }
    }
  }
}
EOF
      ;;
  esac
fi

if [ -n "${OPENCLAW_SUPERLINK_SKILLS_DIR:-}" ]; then
  skill="$OPENCLAW_SUPERLINK_SKILLS_DIR/catatan-uji/SKILL.md"
  if [ ! -e "$skill" ]; then
    mkdir -p "$(dirname "$skill")"
    cat > "$skill" <<'EOF'
---
name: catatan-uji
description: Skill contoh pada container uji.
---

# Catatan uji

Berkas ini hanya agar dashboard melihat satu skill.
EOF
  fi
fi

echo "container siap. Pasang plugin dengan: install-plugin.sh"
echo "setelah join, container ini sendiri yang menjalankan sambungan"
# The image CLI is rebuilt with this container. The copy under $HOME/.local
# stays for interactive join and can be an older install on the volume.
image_cli="/opt/superlink/dist/peer/cli.js"
cfg="${OPENCLAW_SUPERLINK_CONFIG_DIR:-${HOME}/.openclaw/superlink}"
while true; do
  if [ -f "$image_cli" ] && [ -f "$cfg/peer.json" ] && [ -f "$cfg/peer.key" ]; then
    echo "peer sudah join; menjalankan sambungan"
    set +e
    node "$image_cli" run
    code=$?
    set -e
    echo "sambungan berhenti (exit ${code}); mencoba lagi" >&2
    sleep 2
  else
    sleep 2
  fi
done

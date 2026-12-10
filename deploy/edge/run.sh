#!/bin/sh
# Applies the Hub's desired edge by running either ngrok or Caddy.
# The authtoken lives only in the desired volume. status.json is written to a
# separate directory the Hub mounts read-only.
set -eu

DESIRED="${EDGE_DESIRED_DIR:-${EDGE_DIR:-/data/edge}}"
STATUS="${EDGE_STATUS_DIR:-$DESIRED}"
# Certificate and ACME account keys stay on a volume only the edge mounts.
CADDY_DIR="${EDGE_CADDY_DIR:-$STATUS/caddy}"
mkdir -p "$STATUS"

json_get() {
  # Prints one string field from a flat JSON object. Empty when absent.
  sed -n "s/.*\"$1\"[[:space:]]*:[[:space:]]*\"\\([^\"]*\\)\".*/\\1/p" "$2" | head -n 1
}

json_num() {
  sed -n "s/.*\"$1\"[[:space:]]*:[[:space:]]*\\([0-9][0-9]*\\).*/\\1/p" "$2" | head -n 1
}

is_link() {
  [ -L "$1" ]
}

write_status() {
  # $1 ready true/false, $2 public url, $3 detail. The report repeats the
  # desired revision so a stale file cannot be mistaken for this request.
  ready="$1"
  url="$2"
  detail="$3"
  mode=""
  domain=""
  rev=0
  if [ -f "$DESIRED/desired.json" ] && ! is_link "$DESIRED/desired.json"; then
    mode=$(json_get mode "$DESIRED/desired.json")
    domain=$(json_get domain "$DESIRED/desired.json")
    rev=$(json_num revision "$DESIRED/desired.json")
    rev=${rev:-0}
  fi
  tmp=$(mktemp "$STATUS/status.XXXXXX")
  printf '{"ready":%s,"publicUrl":"%s","detail":"%s","mode":"%s","domain":"%s","revision":%s}\n' \
    "$ready" "$url" "$detail" "$mode" "$domain" "$rev" > "$tmp"
  chmod 644 "$tmp"
  if is_link "$STATUS/status.json"; then
    rm -f "$STATUS/status.json"
  fi
  mv -f "$tmp" "$STATUS/status.json"
}

child=0
waiter=0

stop_child() {
  if [ "$waiter" -ne 0 ]; then
    kill "$waiter" 2>/dev/null || true
    wait "$waiter" 2>/dev/null || true
    waiter=0
  fi
  if [ "$child" -ne 0 ]; then
    kill "$child" 2>/dev/null || true
    wait "$child" 2>/dev/null || true
    child=0
  fi
}

trap 'stop_child; exit 0' TERM INT

read_token() {
  if is_link "$DESIRED/ngrok.token" || [ ! -s "$DESIRED/ngrok.token" ]; then
    return 1
  fi
  token=$(tr -d '\n\r' < "$DESIRED/ngrok.token")
  case "$token" in
    *[!A-Za-z0-9_-]*) return 1 ;;
  esac
  [ -n "$token" ]
}

apply() {
  stop_child
  if is_link "$DESIRED/desired.json" || is_link "$DESIRED/ngrok.token"; then
    write_status false "" "edge file is a symlink"
    return
  fi
  if [ ! -f "$DESIRED/desired.json" ]; then
    write_status false "" "desired state is not available"
    return
  fi
  mode=$(json_get mode "$DESIRED/desired.json")
  domain=$(json_get domain "$DESIRED/desired.json")
  write_status false "" "starting"
  if [ "$mode" = "domain" ]; then
    case "$domain" in
      ""|*[!a-z0-9.-]*|.*|*.|*..*|*-.*|.*-|-*)
        write_status false "" "domain is not a DNS name"
        return
        ;;
    esac
    case "$domain" in
      *-)
        write_status false "" "domain is not a DNS name"
        return
        ;;
      *.*) ;;
      *)
        write_status false "" "domain is not a DNS name"
        return
        ;;
    esac
    mkdir -p "$CADDY_DIR"
    {
      echo '{'
      echo '  admin off'
      echo '  persist_config off'
      email="${CADDY_ACME_EMAIL:-}"
      # Hyphen is last so it is literal. A range from '+' to '@' was the old typo.
      case "$email" in
        *[!A-Za-z0-9._%@+-]*) email="" ;;
      esac
      if [ -n "$email" ]; then
        echo "  email ${email}"
      fi
      echo '  storage file_system {'
      echo "    root ${CADDY_DIR}"
      echo '  }'
      echo '}'
      echo "${domain} {"
      echo '  reverse_proxy hub:8080'
      echo '}'
    } > "$STATUS/Caddyfile"
    caddy run --config "$STATUS/Caddyfile" --adapter caddyfile &
    child=$!
    (
      i=0
      while [ "$i" -lt 90 ]; do
        if curl -fsS --resolve "${domain}:443:127.0.0.1" "https://${domain}/healthz" >/dev/null 2>&1; then
          write_status true "https://${domain}" "caddy serving"
          exit 0
        fi
        i=$((i + 1))
        sleep 2
      done
      write_status false "https://${domain}" "certificate or DNS is not ready"
    ) &
    waiter=$!
    return
  fi

  if ! read_token; then
    write_status false "" "ngrok token missing"
    return
  fi
  export NGROK_AUTHTOKEN="$token"
  # The inspection API listens on loopback only. Other containers cannot reach it.
  cat > /tmp/ngrok.yml <<'EOF'
version: 3
agent:
  web_addr: 127.0.0.1:4040
  web_allow_hosts:
    - 127.0.0.1
    - localhost
EOF
  if [ -n "$domain" ]; then
    ngrok http --config /tmp/ngrok.yml --url="$domain" hub:8080 >/tmp/ngrok.log 2>&1 &
  else
    ngrok http --config /tmp/ngrok.yml hub:8080 >/tmp/ngrok.log 2>&1 &
  fi
  child=$!
  (
    i=0
    while [ "$i" -lt 30 ]; do
      body=$(curl -fsS http://127.0.0.1:4040/api/tunnels 2>/dev/null || true)
      url=$(printf '%s' "$body" | sed -n 's/.*"public_url":"\(https:[^"]*\)".*/\1/p' | head -n 1)
      if [ -n "$url" ]; then
        if [ -z "$domain" ] || [ "$url" = "https://${domain}" ]; then
          write_status true "$url" "ngrok tunnel up"
          exit 0
        fi
      fi
      i=$((i + 1))
      sleep 1
    done
    write_status false "" "ngrok tunnel did not come up"
  ) &
  waiter=$!
}

last=""
while true; do
  if is_link "$DESIRED/desired.json"; then
    cur="symlink"
  else
    cur=$(cat "$DESIRED/desired.json" 2>/dev/null || true)
  fi
  if [ -f "$DESIRED/ngrok.token" ] && ! is_link "$DESIRED/ngrok.token"; then
    tok=$(cksum "$DESIRED/ngrok.token" 2>/dev/null || echo missing)
  else
    tok=missing
  fi
  sig="${cur}|${tok}"
  if [ "$sig" != "$last" ]; then
    last="$sig"
    apply
  fi
  if [ "$child" -ne 0 ] && ! kill -0 "$child" 2>/dev/null; then
    write_status false "" "edge process exited"
    child=0
    last=""
  fi
  sleep 2
done

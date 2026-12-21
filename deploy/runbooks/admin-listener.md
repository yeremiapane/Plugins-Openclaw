# Private admin listener (dashboard / BFF)

The admin listener is a **second HTTP server** inside the Hub on its own port
(`HUB_ADMIN_BIND_ADDR`, container port 9443). ngrok only forwards `hub:8080`, so
nothing on this listener is reachable from the public URL. It serves the
read-only dashboard endpoints plus the existing owner routes.

## Defence layers

1. **Separate port.** ngrok targets `hub:8080` only; compose publishes 9443 on `127.0.0.1` only.
2. **Network allowlist** (`HUB_ADMIN_ALLOWED_CIDRS`, default loopback + RFC1918/ULA) on the TCP peer address. Anything else gets a bare 404.
3. **Relay-header refusal.** Requests carrying `X-Forwarded-*`, `Forwarded`, `Via`, `Ngrok-*`, `Cf-*`, `X-Real-Ip` are refused, so a request relayed through a tunnel/proxy is rejected even from an allowed address.
4. **TLS 1.3 only**, mandatory (plaintext only with `HUB_ADMIN_ALLOW_PLAINTEXT=true` on a loopback bind, development). Optional **mutual TLS** (`HUB_ADMIN_TLS_CLIENT_CA_FILE`): only holders of a client cert from your CA connect.
5. **Bearer + scopes** as before (`invite.read`, `conversation.read`, `delivery.read`, `audit.read`, `config.read`, plus `peer.list`). State changes still require the Ed25519 live-guard proof.
6. **Security headers** (`no-store`, HSTS, `nosniff`, CSP `default-src 'none'`, no framing).

The Hub refuses to start if the admin config is unsafe (same address as the public one, TLS missing without the loopback dev flag, bad CIDRs, cert without key).

## Enable

```sh
cd deploy
bash admin-tls/gen-certs.sh hub dashboard-bff   # -> admin-tls/hub/{ca,server}.pem+server.key, admin-tls/dashboard/{ca,client}.pem+client.key
mv admin-tls/ca.key ~/offline-safe/             # CA key stays offline (compose never mounts it)
# Linux: sudo chown 10001 admin-tls/dashboard/client.key && chmod 400 admin-tls/dashboard/client.key
# .env
HUB_ADMIN_BIND_ADDR=0.0.0.0:9443               # inside the container only; host side is 127.0.0.1
HUB_ADMIN_TLS_CERT_FILE=/run/admin-tls/server.pem
HUB_ADMIN_TLS_KEY_FILE=/run/admin-tls/server.key
HUB_ADMIN_TLS_CLIENT_CA_FILE=/run/admin-tls/ca.pem
docker compose --env-file .env -f compose.yaml -f compose.admin-port.yaml up -d --build hub   # the override publishes 127.0.0.1:9443 for the checks below
```

Verify (from the host):

```sh
curl --cacert admin-tls/ca.pem --cert admin-tls/dashboard/client.pem --key admin-tls/dashboard/client.key \
     -H "Authorization: Bearer $OWNER_TOKEN" https://localhost:9443/v1/admin/config
# Public URL must NOT serve admin routes (404):
curl -s -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $OWNER_TOKEN" \
     https://<ngrok-domain>/v1/audit-events
```

Remote access: use an SSH tunnel (`ssh -L 9443:127.0.0.1:9443 host-b`) or a VPN. Do not publish 9443 or add it to ngrok.

## Public owner routes (important)

`HUB_PUBLIC_OWNER_ROUTES` defaults to **true** because the owner plugin currently reaches the Hub through the public ngrok URL; turning it off now would break it. The Hub logs a warning while owner routes remain public. After the owner plugin is pointed at the admin listener (private network/VPN), set `HUB_PUBLIC_OWNER_ROUTES=false` so the public tunnel exposes only health and peer-facing routes.

**Not together with the dashboard key.** When `HUB_DASHBOARD_PUBLIC_KEY` is set, the admin listener verifies guarded actions against the dashboard key only, so the owner key is accepted nowhere except the public listener. The Hub therefore refuses to start with `HUB_DASHBOARD_PUBLIC_KEY` set and `HUB_PUBLIC_OWNER_ROUTES=false`. Use one or the other until the owner key is supported on the admin listener.

## Metrics

With the admin listener on, `/metrics` moves there. Set `HUB_METRICS_PUBLIC=true` to keep it public as well; otherwise scrape it with `monitoring/prometheus-admin.yml` (mTLS to `https://hub:9443`, same job name so the alerts keep working). With the admin listener on and neither of these done, the default `prometheus.yml` job reports `up == 0`.

## Admin port on the host

The compose file no longer publishes 9443 to the host. The dashboard does not need it (it uses `hub:9443` on the internal network). For host-side access, e.g. the `curl` check above or a host-local Prometheus:

```sh
docker compose -f compose.yaml -f compose.admin-port.yaml up -d hub   # 127.0.0.1:${HUB_ADMIN_HOST_PORT:-9443}
```

## Rotating / revoking

Re-run `gen-certs.sh` (new CA), redeploy, and distribute the new client cert. Old client certs stop working immediately because the CA changes.

## Not covered yet

Postgres link uses `sslmode=disable` on the private compose network; attachments are not encrypted at rest.

## 1.28 update (planned)

When TLS is enabled, `HUB_ADMIN_TLS_CLIENT_CA_FILE` is **required** (mTLS); the Hub refuses to start without it. `HUB_BIND_ADDR` defaults to `127.0.0.1:8080`. See [upgrading](../../docs/upgrading.md).

# SuperLink Hub monitoring overlay

This directory is a **self-contained, optional** overlay — it is not wired
into `deploy/compose.yaml` (that file is owned by another concurrent change)
and does not add Prometheus/Grafana as new compose services. Point your
**existing** Prometheus/Grafana stack at the Hub using the files here.

## What the Hub exposes

`GET /metrics` on the same bind address/port as everything else
(`HUB_BIND_ADDR`, default `0.0.0.0:8080`; no separate listener). Controlled by
`HUB_METRICS_ENABLED` (default `true`) and `HUB_METRICS_PATH` (default
`/metrics`) — see `.env.example`. Prometheus text exposition format; no
secrets, tokens, or request/response bodies are ever included (see
`apps/hub/internal/metrics` package doc for the exact posture).

**Access control:** with the admin listener on, `/metrics` lives there (mutual TLS; see
`prometheus-admin.yml`). On the public listener (admin listener off, or `HUB_METRICS_PUBLIC=true`) the Hub
serves `/metrics` only when `HUB_METRICS_TOKEN` is set, and logs a warning instead when it is not. The public
listener is the one tunneled via ngrok in `deploy/compose.yaml`, so set the token (see `.env.example`) — this is
a separate credential from the owner API's bearer token, so a leaked owner
token alone does not also grant metrics access. When set, every scrape must
send `Authorization: Bearer <HUB_METRICS_TOKEN>`; see `prometheus.yml` for the
matching scrape-config `bearer_token` field.

Key metrics: `hub_wss_connections_{active,accepted_total,rejected_total}`,
`hub_wss_frames_rejected_total`, `hub_delivery_{attempts,acked,retries}_total`,
`hub_delivery_dead_letters_total`, `hub_delivery_quarantined_total`,
`hub_auth_liveguard_failures_total`, `hub_http_requests_total` /
`hub_http_request_duration_seconds`, plus standard `go_*`/`process_*`
collectors.

## Wiring it up

1. Copy or merge `prometheus.yml`'s `scrape_configs` entry into your existing
   Prometheus config, and `alerts.yml` into your `rule_files`.
2. Pick the right target for how your Prometheus reaches the Hub container:
   - Same Docker network as the compose stack (join `superlink_internal`):
     scrape `hub:8080`.
   - Prometheus running on the Docker host instead: scrape `127.0.0.1:8080`
     (the loopback mapping `deploy/compose.yaml` already publishes).
   - A real deployment behind ngrok/a reverse proxy: scrape whatever private
     address actually reaches the container — never scrape the public
     ngrok URL for metrics.
3. Reload/restart your Prometheus so it picks up the new scrape job and
   rules.
4. (Optional) Point Grafana at that Prometheus data source and build panels
   from the metric names above — no Hub-specific Grafana config is shipped
   here.

## Alerts shipped in `alerts.yml`

`HubDown`, `HubDeliveryDeadLetterRateSpike`,
`HubNoSuccessfulDeliveriesWhileAttempting`, `HubWSSRejectionRateSpike`,
`HubDeliveryQuarantineGrowing`, `HubAuthLiveGuardFailureSpike`. Thresholds are
starting points — tune `expr`/`for` to your fleet size and traffic before
relying on them in production.

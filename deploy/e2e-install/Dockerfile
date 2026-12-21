# syntax=docker/dockerfile:1
# End-to-end test of the guided installer: `superlink install` for the admin AND for a peer, in one clean container.
# Build from the repository root:  docker build -f deploy/e2e-install/Dockerfile -t superlink-e2e .
# The Go binaries are built from this checkout (there is no public release yet), the plugin is packed with `npm pack`
# and installed globally, exactly as a user would get it from a registry.

FROM node:26-alpine AS ui
WORKDIR /ui
COPY apps/dashboard/ui/package.json apps/dashboard/ui/package-lock.json ./
RUN npm ci
COPY apps/dashboard/ui/index.html apps/dashboard/ui/vite.config.js ./
COPY apps/dashboard/ui/src ./src
RUN npm run build

FROM golang:1.26.12-alpine AS go
WORKDIR /src
COPY apps/hub/ ./apps/hub/
COPY apps/dashboard/ ./apps/dashboard/
COPY packages/protocol/ ./packages/protocol/
RUN rm -rf apps/dashboard/web
COPY --from=ui /web/ apps/dashboard/web/
RUN cd apps/hub && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/superlink-hub ./cmd/superlink-hub
RUN cd apps/dashboard && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/superlink-dashboard .

FROM node:25-bookworm-slim AS pack
WORKDIR /pkg
COPY packages/openclaw-superlink/ ./
RUN rm -rf dist node_modules *.tgz && npm ci && npm pack --silent && mv openclaw-superlink-*.tgz /plugin.tgz

FROM node:25-bookworm-slim
# The private PostgreSQL that `setup` creates needs the server tools (they are not on PATH on Debian; setup looks in /usr/lib/postgresql).
RUN apt-get update && apt-get install -y --no-install-recommends postgresql ca-certificates curl zip \
    && rm -rf /var/lib/apt/lists/* \
    && (systemctl disable postgresql 2>/dev/null || true)
COPY --from=pack /plugin.tgz /tmp/plugin.tgz
RUN npm install -g /tmp/plugin.tgz && rm /tmp/plugin.tgz
COPY --from=go /out/ /opt/sl-bin/
COPY deploy/e2e-install/fake-openclaw.mjs /opt/e2e/fake-openclaw.mjs
COPY deploy/e2e-install/openclaw /usr/local/bin/openclaw
COPY deploy/e2e-install/run.sh /opt/e2e/run.sh
COPY deploy/e2e-install/pkg-e2e.mjs /opt/e2e/pkg-e2e.mjs
COPY deploy/e2e-install/health-e2e.mjs /opt/e2e/health-e2e.mjs
COPY deploy/e2e-install/link-e2e.mjs /opt/e2e/link-e2e.mjs
COPY deploy/e2e-install/governance-e2e.mjs /opt/e2e/governance-e2e.mjs
RUN chmod +x /usr/local/bin/openclaw /opt/e2e/run.sh \
    && useradd -m -s /bin/sh sl
USER sl
WORKDIR /home/sl
ENTRYPOINT ["/bin/sh", "/opt/e2e/run.sh"]

# syntax=docker/dockerfile:1
# Static, non-root Hub image built with the sibling protocol module.

# --- build stage ---
FROM golang:1.26-alpine AS build
WORKDIR /src

# Preserve the relative replace path between modules.
COPY apps/hub/ ./apps/hub/
COPY packages/protocol/ ./packages/protocol/

WORKDIR /src/apps/hub
RUN go mod download
# CGO disabled => fully static binary; trim symbols for size.
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" \
    -o /out/superlink-hub ./cmd/superlink-hub

# --- runtime stage ---
FROM alpine:3.20
RUN apk add --no-cache ca-certificates \
    && addgroup -S superlink && adduser -S -G superlink superlink
# Writable attachment mount for the unprivileged runtime user.
RUN mkdir -p /data/attachments && chown -R superlink:superlink /data
COPY --from=build /out/superlink-hub /usr/local/bin/superlink-hub
# The entrypoint uses BusyBox wget for optional ngrok discovery.
COPY apps/hub/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh
USER superlink:superlink
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]

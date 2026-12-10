# Public edge: ngrok helper or Caddy for an operator-owned domain.
# The ngrok binary is fetched at build time; Caddy comes from its official image.
FROM caddy:2-alpine
USER root
RUN apk add --no-cache curl
ARG TARGETARCH
RUN set -eux; \
    case "${TARGETARCH:-amd64}" in \
      amd64) arch=amd64 ;; \
      arm64) arch=arm64 ;; \
      *) echo "unsupported architecture ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    curl -fsSL -o /tmp/ngrok.tgz "https://bin.equinox.io/c/bNyj1mQVY4c/ngrok-v3-stable-linux-${arch}.tgz"; \
    mkdir -p /tmp/ngrok-extract; \
    tar -C /tmp/ngrok-extract -xzf /tmp/ngrok.tgz; \
    ngrok_bin=""; \
    for f in /tmp/ngrok-extract/ngrok /tmp/ngrok-extract/*/ngrok; do \
      if [ -f "$f" ]; then ngrok_bin="$f"; break; fi; \
    done; \
    test -n "$ngrok_bin"; \
    mv "$ngrok_bin" /usr/local/bin/ngrok; \
    chmod 755 /usr/local/bin/ngrok; \
    rm -rf /tmp/ngrok.tgz /tmp/ngrok-extract; \
    ngrok version
COPY run.sh /usr/local/bin/edge-run
RUN chmod 755 /usr/local/bin/edge-run
ENTRYPOINT ["/usr/local/bin/edge-run"]

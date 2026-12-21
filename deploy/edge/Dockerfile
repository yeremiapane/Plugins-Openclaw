# Public edge: ngrok helper or Caddy for an operator-owned domain.
# ngrok 3.39.16 is pinned by URL and sha256. The floating stable channel is not used.
# Caddy comes from its official image.
FROM caddy:2-alpine
USER root
RUN apk add --no-cache curl
ARG TARGETARCH
RUN set -eux; \
    case "${TARGETARCH:-amd64}" in \
      amd64) \
        url="https://bin.ngrok.com/a/czMR7VWvk45/ngrok-v3-3.39.16-linux-amd64.tar.gz"; \
        sum=cdbf5c546bab1fd53cfe7444e6e58784ea5247d489ee3c1f57da18c3dcf69836 ;; \
      arm64) \
        url="https://bin.ngrok.com/a/hJzEmt8HytF/ngrok-v3-3.39.16-linux-arm64.tar.gz"; \
        sum=86782616e19867373167f226ec2512532bed1744e838e2cb24cc9e47b956f5db ;; \
      *) echo "unsupported architecture ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    curl -fsSL -o /tmp/ngrok.tgz "$url"; \
    echo "${sum}  /tmp/ngrok.tgz" | sha256sum -c -; \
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

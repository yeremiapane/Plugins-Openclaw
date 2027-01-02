# syntax=docker/dockerfile:1
# Static, non-root dashboard BFF. The React UI is compiled first, then embedded.

FROM node:26-alpine AS ui
WORKDIR /ui
COPY apps/dashboard/ui/package.json apps/dashboard/ui/package-lock.json ./
RUN npm ci
COPY apps/dashboard/ui/index.html apps/dashboard/ui/vite.config.js ./
COPY apps/dashboard/ui/src ./src
RUN npm run build

FROM golang:1.26.12-alpine AS build
WORKDIR /src
COPY apps/dashboard/ ./apps/dashboard/
# go.mod replaces the protocol module with this folder (shared skill-source rules).
COPY packages/protocol/ ./packages/protocol/
RUN rm -rf apps/dashboard/web
COPY --from=ui /web/ apps/dashboard/web/
WORKDIR /src/apps/dashboard
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/dashboard .

FROM alpine:3.23
RUN apk add --no-cache ca-certificates \
    && addgroup -S dash && adduser -S -u 10001 -G dash dash
COPY --from=build /out/dashboard /usr/local/bin/dashboard
RUN mkdir /data && chown dash:dash /data && chmod 700 /data
VOLUME /data
USER dash:dash
EXPOSE 8088
ENTRYPOINT ["/usr/local/bin/dashboard"]

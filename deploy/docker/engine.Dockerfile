# syntax=docker/dockerfile:1
# The Ayana engine: proxy, firewall, HTTPS and the dashboard API in one binary.
# Built from the repository root:  docker build -f deploy/docker/engine.Dockerfile .

FROM golang:1.26-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod go mod download
COPY cmd ./cmd
COPY internal ./internal
COPY pkg ./pkg
# Pure Go (SQLite is modernc.org/sqlite), so a static binary with no C toolchain.
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    CGO_ENABLED=0 go build -trimpath -buildvcs=false -ldflags="-s -w" -o /out/ayana ./cmd/ayana && \
    CGO_ENABLED=0 go build -trimpath -buildvcs=false -ldflags="-s -w" -o /out/ayana-cli ./cmd/ayana-cli

FROM alpine:3.22
# CA roots for ACME and HTTPS services; time zones for logs.
RUN apk add --no-cache ca-certificates tzdata
COPY --from=build /out/ayana /out/ayana-cli /usr/local/bin/

# Container defaults; every one can be changed with the same variable (see .env.example).
# HTTPS is off: usually Traefik or cloudflared in front does it. AYANA_HTTPS=:443 turns it on.
ENV AYANA_PROXY=":80" \
    AYANA_HTTPS="" \
    AYANA_ADMIN="0.0.0.0:9090" \
    AYANA_DB="/data/ayana.db" \
    AYANA_DATA="/data/ayana-data"

# The database, certificates, ACME accounts and the local CA's key live here.
VOLUME /data
EXPOSE 80 443 443/udp 9090

HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=3 \
    CMD wget -qO- http://127.0.0.1:9090/v1/auth/status >/dev/null || exit 1

ENTRYPOINT ["ayana"]

# The Durable Streams project's production server (its Caddy plugin), built from its source at a fixed commit.
# Go checks the module against the public checksum database, so the same commit always builds the same code.
# Go 1.25, not newer: built with Go 1.27, this version of Caddy stops at start with "expected ModuleMap".
FROM golang:1.25-alpine AS build
ENV CGO_ENABLED=0
# main of 2026-09-10: caddy-v0.3.0 plus the file store and live-read fixes made after it.
ARG DURABLE_STREAMS_COMMIT=461b40267aabd644558f9b19dbb9507dd5f691cf
# Pinned recovery correction and separately qualified, default-OFF absolute expiry worker.
RUN apk add --no-cache python3
COPY patches/patch-pinned-store.py patches/patch-absolute-expiry.py patches/absolute-expiry-gc.go /tmp/
RUN set -eu; \
    test "$DURABLE_STREAMS_COMMIT" = "461b40267aabd644558f9b19dbb9507dd5f691cf"; \
    module_dir="$(go mod download -json github.com/durable-streams/durable-streams/packages/caddy-plugin@${DURABLE_STREAMS_COMMIT} | python3 -c 'import sys,json; print(json.load(sys.stdin)["Dir"])')"; \
    target=/tmp/pinned-streams-recovery-build; \
    mkdir "$target"; \
    cp -a "$module_dir/." "$target/"; \
    chmod u+w "$target" "$target/module.go" "$target/store" "$target/store/file_store.go" "$target/store/bbolt.go"; \
    python3 /tmp/patch-pinned-store.py "$target"; \
    python3 /tmp/patch-absolute-expiry.py "$target" /tmp/absolute-expiry-gc.go; \
    cd "$target"; \
    gofmt -w module.go store/file_store.go store/bbolt.go store/papel_absolute_expiry_gc.go; \
    go build -trimpath -ldflags="-s -w" -o /go/bin/caddy ./cmd/caddy

FROM alpine:3.22
RUN apk add --no-cache ca-certificates
COPY --from=build /go/bin/caddy /usr/local/bin/durable-streams-server
COPY Caddyfile start.sh /etc/durable-streams/
EXPOSE 4437
CMD ["sh", "/etc/durable-streams/start.sh"]

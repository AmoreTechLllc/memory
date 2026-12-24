# The Durable Streams project's production server (its Caddy plugin), built from its source at a fixed commit.
# Go checks the module against the public checksum database, so the same commit always builds the same code.
# Go 1.25, not newer: built with Go 1.27, this version of Caddy stops at start with "expected ModuleMap".
FROM golang:1.25-alpine AS build
ENV CGO_ENABLED=0
# main of 2026-09-10: caddy-v0.3.0 plus the file store and live-read fixes made after it.
ARG DURABLE_STREAMS_COMMIT=461b40267aabd644558f9b19dbb9507dd5f691cf
RUN go install -trimpath -ldflags="-s -w" \
    github.com/durable-streams/durable-streams/packages/caddy-plugin/cmd/caddy@${DURABLE_STREAMS_COMMIT}

FROM alpine:3.22
RUN apk add --no-cache ca-certificates
COPY --from=build /go/bin/caddy /usr/local/bin/durable-streams-server
COPY Caddyfile start.sh /etc/durable-streams/
EXPOSE 4437
CMD ["sh", "/etc/durable-streams/start.sh"]

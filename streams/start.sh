#!/bin/sh
# Without a token, "Bearer " would open every stream: refuse to start instead.
set -eu
token="${DURABLE_STREAMS_TOKEN:-}"
if [ "${#token}" -lt 32 ]; then
  echo "DURABLE_STREAMS_TOKEN must be at least 32 characters" >&2
  exit 1
fi
exec durable-streams-server run --config /etc/durable-streams/Caddyfile --adapter caddyfile

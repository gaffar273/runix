#!/usr/bin/env bash
# Use real inherited file descriptors and real PostgreSQL/Redis on the Linux runner.
set -euo pipefail
source infra/rolling-update.sh
pids=()
cleanup() {
  kill "${pids[@]}" 2>/dev/null || true
  wait || true
}
trap cleanup EXIT

for pair in api:24000 proxy:28080; do
  entry=apps/${pair%:*}/src/index.ts
  systemd-socket-activate -l "127.0.0.1:${pair#*:}" \
    -E DATABASE_URL -E REDIS_URL -E RUNIX_API_KEY -E RUNIX_BASE_DOMAIN \
    "$(command -v node)" --import tsx "$entry" &
  pids+=("$!")
  RUNIX_STANDBY=1 API_PORT=14000 PROXY_PORT=18080 node --import tsx "$entry" &
  pids+=("$!")
done

wait_ready standby direct
for i in {1..20}; do
  if probe primary 24000/health && probe primary 28080/ready -H 'Host: runix-probe.invalid'; then
    echo 'PASS inherited sockets and standby readiness'
    exit 0
  fi
  sleep 1
done
exit 1

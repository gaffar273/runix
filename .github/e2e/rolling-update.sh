#!/usr/bin/env bash
# Simulate service and Caddy failures without touching the host service manager.
set -euo pipefail
source infra/rolling-update.sh
tmp=$(mktemp -d)
trap 'rm -r "$tmp"' EXIT
upstreams=$tmp/upstreams
log=$tmp/log

info() { echo "$*" >> "$log"; }
warn() { info "$@"; }
die() { info "$@"; exit 1; }
systemctl() {
  info "$@"
  case "$*" in
    "is-active --quiet caddy") [ "$scenario" != fresh ] ;;
    "is-active --quiet "*.socket) [ "$scenario" != legacy ] && [ "$scenario" != fresh ] ;;
    "reload caddy")
      if [ -f "$upstreams" ]; then
        grep -qx RUNIX_API_UPSTREAM=127.0.0.1:14000 "$upstreams"
        grep -qx RUNIX_PROXY_UPSTREAM=127.0.0.1:18080 "$upstreams"
        active=standby
      else active=primary; fi ;;
    "restart runix@api") [ "$scenario" != restart_failure ] ;;
    "stop runix-standby@api "*) [ "$active" = primary ] ;;
    "restart runix@worker") [ "$active" = primary ] ;;
  esac
}
wait_ready() {
  info "check $*"
  [ "$scenario" != "fail_$1_$2" ] || return 1
  [ "$2" != caddy ] || [ "$active" = "$1" ]
}
expect() {
  scenario=$1
  active=primary
  : > "$log"
  local result=ok
  (set -e; rollout) || result=failed
  if [ "$result" != "$2" ]; then cat "$log"; exit 1; fi
  echo "PASS $scenario ($result)"
}
before() {
  local first second
  first=$(grep -nxF "$1" "$log" | head -1 | cut -d: -f1)
  second=$(grep -nxF "$2" "$log" | head -1 | cut -d: -f1)
  [ "$first" -lt "$second" ]
}

expect fresh ok
before "start runix-api.socket" "start runix@api"
before "start caddy" "restart runix@worker"
expect legacy ok
before "check standby caddy" "stop runix@api"
before "stop runix@proxy" "start runix-proxy.socket"
expect normal ok
before "check standby direct" "reload caddy"
before "check standby caddy" "restart runix@api"
before "check primary direct" "check primary caddy"
before "check primary caddy" "stop runix-standby@api runix-standby@proxy"
before "stop runix-standby@api runix-standby@proxy" "restart runix@worker"
[ ! -e "$upstreams" ]
for failing in fail_standby_direct fail_standby_caddy restart_failure fail_primary_direct fail_primary_caddy; do
  expect "$failing" failed
  if grep -q 'restart runix@worker' "$log"; then exit 1; fi
  if [[ $failing = fail_standby* ]] && grep -q 'restart runix@api' "$log"; then exit 1; fi
  if [ "$failing" != fail_standby_direct ]; then
    test -s "$upstreams"
    if grep -q 'stop runix-standby' "$log"; then exit 1; fi
    expect recovery ok
    [ ! -e "$upstreams" ]
  fi
done

#!/bin/sh
# Start or update the Docker Compose install. The systemd installer is infra/install.sh.
set -eu
cd "$(dirname "$0")"

fail() { echo "$*" >&2; exit 1; }
mode=""
domain=""
http=""
https=""
local_port=""
source=registry
action=install
while [ "$#" -gt 0 ]; do
  case "$1" in
    start|stop|pause|status) action=$1 ;;
    --mode) [ "$#" -ge 2 ] || fail "Missing mode"; mode=$2; shift ;;
    --domain) [ "$#" -ge 2 ] || fail "Missing domain"; domain=$2; shift ;;
    --build|--offline)
      [ "$source" = registry ] || fail "Choose either --build or --offline."
      source=${1#--} ;;
    *) fail "Usage: sh install.sh [start|stop|pause|status] [--mode lan|public|tunnel] [--domain hostname] [--build|--offline]" ;;
  esac
  shift
done

# Compose normally gives the caller's environment precedence over --env-file.
unset RUNIX_LOCAL_PORT RUNIX_MODE RUNIX_BASE_DOMAIN RUNIX_HTTP_PORT RUNIX_HTTPS_PORT RUNIX_IMAGE RUNIX_VERSION RUNIX_JANITOR_INTERVAL_HOURS RUNIX_BUILD_CONCURRENCY RUNIX_BUILD_CPUS RUNIX_BUILD_MEMORY_MB
compose() { docker compose -f compose.yaml --env-file "$settings" "$@"; }
settings=runix.env
control() {
  compose run --rm -T --no-deps --pull never --entrypoint node api --input-type=module - "$1" < infra/docker/control.mjs
}
if [ "$action" != install ] && [ ! -f "$settings" ]; then fail "Run sh install.sh first."; fi
case "$action" in
  status) compose ps -a; control status; exit ;;
  stop|pause)
    control check
    if [ "$action" = pause ]; then
      result=$(compose exec -T api node --input-type=module - < infra/docker/pause.mjs) ||
        fail "Could not warn dashboard users. Hosting was left running."
      [ "$result" = ready ] || { echo "Pause cancelled."; exit 0; }
    fi
    compose stop
    control stop
    exit ;;
  start) [ "$source" != registry ] || source=offline ;;
esac
if [ ! -f "$settings" ]; then
  settings=infra/docker/runix.env.example
  caddy=$(compose ps -aq caddy)
  if [ -n "$caddy" ]; then
    # Preserve the previous install even if it was stopped and its shell variables are gone.
    local_container=$(compose ps -aq local)
    if [ -n "$local_container" ]; then
      local_port=$(docker inspect --format '{{(index (index .HostConfig.PortBindings "4080/tcp") 0).HostPort}}' "$local_container")
    fi
    vars=$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$caddy")
    ports=$(docker inspect --format '{{range $p, $b := .HostConfig.PortBindings}}{{range $b}}{{println $p .HostPort}}{{end}}{{end}}' "$caddy")
    mode=${mode:-$(echo "$vars" | sed -n 's/^RUNIX_MODE=//p')}
    domain=${domain:-$(echo "$vars" | sed -n 's/^RUNIX_BASE_DOMAIN=//p')}
    http=$(echo "$ports" | sed -n 's|^80/tcp ||p')
    https=$(echo "$ports" | sed -n 's|^443/tcp ||p')
    [ -n "$mode" ] && [ -n "$domain" ] && [ -n "$http" ] && [ -n "$https" ] ||
      fail "Cannot detect previous settings. Copy infra/docker/runix.env.example to runix.env and edit it."
  fi
fi

setting() { sed -n "s/^$1=//p" "$settings" | tr -d '\r'; }
if [ "$settings" = runix.env ]; then
  [ -z "$mode" ] || [ "$mode" = "$(setting RUNIX_MODE)" ] || fail "Edit RUNIX_MODE in runix.env to change mode."
  [ -z "$domain" ] || [ "$domain" = "$(setting RUNIX_BASE_DOMAIN)" ] || fail "Edit RUNIX_BASE_DOMAIN in runix.env to change domain."
fi
mode=${mode:-$(setting RUNIX_MODE)}
domain=${domain:-$(setting RUNIX_BASE_DOMAIN)}
http=${http:-$(setting RUNIX_HTTP_PORT)}
https=${https:-$(setting RUNIX_HTTPS_PORT)}
case "$mode" in
  lan) ;;
  public|tunnel) case "$domain" in *.*) ;; *) fail "Set a full domain for $mode mode." ;; esac ;;
  *) fail "RUNIX_MODE must be lan, public or tunnel." ;;
esac
case "$domain" in
  ''|*[!a-z0-9.-]*|.*|*.|*..*|-*|*-|*.-*|*-.*) fail "Use a lowercase hostname without a scheme or port." ;;
esac
local_port=${local_port:-$(setting RUNIX_LOCAL_PORT)}
local_port=${local_port:-4080}
case "$local_port" in 80|"$http"|"$https") fail "Use a separate local dashboard port other than 80." ;; esac
for port in "$http" "$https" "$local_port"; do
  case "$port" in ''|*[!0-9]*|0*) fail "Use ports from 1 to 65535." ;; esac
  [ "$port" -le 65535 ] || fail "Use ports from 1 to 65535."
done
if [ "$settings" = infra/docker/runix.env.example ]; then
  (set -C; sed -e "s/^RUNIX_MODE=.*/RUNIX_MODE=$mode/" \
    -e "s/^RUNIX_BASE_DOMAIN=.*/RUNIX_BASE_DOMAIN=$domain/" \
    -e "s/^RUNIX_HTTP_PORT=.*/RUNIX_HTTP_PORT=$http/" \
    -e "s/^RUNIX_LOCAL_PORT=.*/RUNIX_LOCAL_PORT=$local_port/" \
    -e "s/^RUNIX_HTTPS_PORT=.*/RUNIX_HTTPS_PORT=$https/" "$settings" > runix.env)
  settings=runix.env
  echo "Saved settings in runix.env"
fi

if [ "$action" = start ]; then control resume; fi
case "$source" in
  build) compose build api caddy; compose up -d --wait --no-build ;;
  offline) compose up -d --wait --no-build --pull never ;;
  registry) compose up -d --wait --no-build --pull always ;;
esac
if [ "$action" = install ]; then
  compose exec -T api node --input-type=module - resume < infra/docker/control.mjs
fi
compose exec -T api node --input-type=module < infra/docker/welcome.mjs

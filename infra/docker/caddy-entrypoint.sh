#!/bin/sh
# Caddy for Runix in Docker. Public mode gets HTTPS certificates (Caddyfile); LAN and tunnel mode
# serve plain HTTP (Caddyfile.http). Caddy needs the root key for its certificate check.
set -eu
set -a
. /secrets/runix.env
set +a
unset POSTGRES_PASSWORD GITHUB_WEBHOOK_SECRET
settings="${RUNIX_NETWORK_DIR:-/runix-network}/dashboard"
if [ -s "$settings" ]; then
  {
    read -r RUNIX_MODE
    read -r RUNIX_BASE_DOMAIN
  } < "$settings"
  export RUNIX_MODE RUNIX_BASE_DOMAIN
fi
case "${RUNIX_MODE:-lan}" in
  public) config=/etc/caddy/Caddyfile ;;
  lan|tunnel) config=/etc/caddy/Caddyfile.http ;;
  *) echo "RUNIX_MODE must be public, lan or tunnel (got: $RUNIX_MODE)" >&2; exit 1 ;;
esac
if [ "${1:-}" = reload ]; then
  exec caddy reload --config "$config" --adapter caddyfile
fi
exec caddy run --config "$config" --adapter caddyfile

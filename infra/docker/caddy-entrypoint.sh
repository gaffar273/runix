#!/bin/sh
# Caddy for Runix in Docker. Public mode gets HTTPS certificates (Caddyfile); LAN and tunnel mode
# serve plain HTTP (Caddyfile.http). Caddy needs the root key for its certificate check.
set -eu
set -a
. /secrets/runix.env
set +a
unset POSTGRES_PASSWORD GITHUB_WEBHOOK_SECRET
case "${RUNIX_MODE:-lan}" in
  public) config=/etc/caddy/Caddyfile ;;
  lan|tunnel) config=/etc/caddy/Caddyfile.http ;;
  *) echo "RUNIX_MODE must be public, lan or tunnel (got: $RUNIX_MODE)" >&2; exit 1 ;;
esac
exec caddy run --config "$config" --adapter caddyfile

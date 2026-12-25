#!/bin/sh
# Entry point of the Runix image.
#   init            create the secrets on the first start (shared volume /secrets), then exit
#   api|worker|proxy  run that service
set -eu

SECRETS=/secrets/runix.env
PG_SECRET=/secrets/postgres-password
# Encrypts the credentials stored in Postgres. It has a file of its own, which only the Runix
# services read, so that Postgres and Caddy never hold it.
SECRET_KEY=/secrets/secret-key

case "${1:-api}" in
  init)
    if [ ! -s "$SECRETS" ]; then
      umask 077
      pg_password=$(openssl rand -hex 24)
      printf '%s' "$pg_password" > "$PG_SECRET.tmp"
      {
        echo "RUNIX_API_KEY=$(openssl rand -hex 32)"
        echo "GITHUB_WEBHOOK_SECRET=$(openssl rand -hex 32)"
        echo "POSTGRES_PASSWORD=$pg_password"
      } > "$SECRETS.tmp"
      # Postgres runs as its own user and only needs its password.
      chmod 644 "$PG_SECRET.tmp"
      mv "$PG_SECRET.tmp" "$PG_SECRET"
      mv "$SECRETS.tmp" "$SECRETS"
      echo "Runix: created new secrets."
    fi
    # Installations from before encryption get their key on the first start after the update.
    if [ ! -s "$SECRET_KEY" ]; then
      umask 077
      openssl rand -hex 32 > "$SECRET_KEY.tmp"
      mv "$SECRET_KEY.tmp" "$SECRET_KEY"
      echo "Runix: created the encryption key. Back it up together with the database (docs/compose.md)."
    fi
    case "${RUNIX_MODE:-lan}" in
      public|tunnel) dashboard="https://${RUNIX_BASE_DOMAIN:-localhost}" ;;
      *) port="${RUNIX_HTTP_PORT:-80}"; [ "$port" = 80 ] && port="" || port=":$port"
         dashboard="http://${RUNIX_BASE_DOMAIN:-localhost}$port" ;;
    esac
    echo "Runix dashboard: $dashboard (mode: ${RUNIX_MODE:-lan})"
    # The setup key remains a root credential. Keep it out of persistent Docker logs.
    echo "Show the setup key with: docker compose --env-file runix.env exec api setup-key"
    exit 0
    ;;
  api|worker|proxy)
    [ -s "$SECRETS" ] || { echo "Missing $SECRETS: the init service creates it" >&2; exit 1; }
    set -a
    . "$SECRETS"
    set +a
    export DATABASE_URL="postgresql://runix:${POSTGRES_PASSWORD}@${RUNIX_POSTGRES_HOST:-postgres}:5432/runix"
    export REDIS_URL="redis://${RUNIX_REDIS_HOST:-redis}:6379"
    unset POSTGRES_PASSWORD
    [ -s "$SECRET_KEY" ] || { echo "Missing $SECRET_KEY: the init service creates it" >&2; exit 1; }
    RUNIX_SECRET_KEY=$(cat "$SECRET_KEY")
    export RUNIX_SECRET_KEY
    exec node_modules/.bin/tsx "apps/$1/src/index.ts"
    ;;
  *)
    exec "$@"
    ;;
esac

#!/usr/bin/env bash
# End-to-end checks for .github/workflows/e2e.yml against a running Runix.
#
#   run.sh app         RUNIX_URL APP_DOMAIN   Admin account, CLI login, Railpack-built Python app
#   run.sh databases   RUNIX_URL APP_DOMAIN   Five engines: data across recreation, backup and
#                                             restore (local folder and S3), link to the app,
#                                             and a schedule set to fire on its own clock
#   run.sh scheduled   RUNIX_URL              Waits for that scheduled backup
#
# RUNIX_SETUP_KEY must hold the server's setup key for `app`. State (token, ids) is kept in
# $E2E_STATE (default ./e2e-state) so the steps can run separately.
set -Eeuo pipefail

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
STATE=${E2E_STATE:-$PWD/e2e-state}
mkdir -p "$STATE"
URL=${2:?RUNIX_URL}
API="$URL/api"
APP_DOMAIN=${3:-}
EMAIL=e2e@runix.test
PASSWORD=e2e-password-$(hostname | md5sum | cut -c1-8)

log() { printf '\n\033[1m==> %s\033[0m\n' "$*"; }
fail() { printf '\033[31mFAILED: %s\033[0m\n' "$*" >&2; exit 1; }
cli() { (cd "$ROOT" && npx --no-install tsx apps/cli/src/index.ts "$@"); }

# call METHOD PATH [JSON]: prints the response body; fails with it on an HTTP error.
call() {
  local method=$1 route=$2 body=${3:-} out status
  out=$(mktemp)
  status=$(curl -sS -o "$out" -w '%{http_code}' -X "$method" "$API$route" \
    -H "Authorization: Bearer $(cat "$STATE/token")" \
    ${body:+-H "Content-Type: application/json" --data "$body"})
  if [ "$status" -ge 400 ]; then cat "$out" >&2; rm -f "$out"; fail "$method $route returned HTTP $status"; fi
  cat "$out"; rm -f "$out"
}

# until_true SECONDS DESCRIPTION COMMAND...: retries COMMAND every 3 seconds.
until_true() {
  local limit=$1 what=$2; shift 2
  local deadline=$((SECONDS + limit))
  until "$@"; do
    [ "$SECONDS" -lt "$deadline" ] || fail "timed out after ${limit}s: $what"
    sleep 3
  done
}

expect_eq() { [ "$1" = "$2" ] || fail "$3: expected '$2', got '$1'"; echo "ok: $3 = $1"; }

machine() { case "$(uname -m)" in aarch64|arm64) echo aarch64 ;; *) echo x86_64 ;; esac; }

# ---------------------------------------------------------------------------------------------

step_app() {
  log "Health, then the first account (admin) with the setup key"
  curl -fsS "$API/health"; echo
  curl -fsS "$API/auth/config" | grep -q '"needsSetup":true' || fail "a fresh install should ask for setup"
  curl -fsS -X POST "$API/auth/signup" -H "Content-Type: application/json" \
    --data "$(jq -n --arg e "$EMAIL" --arg p "$PASSWORD" --arg k "${RUNIX_SETUP_KEY:?}" \
      '{email: $e, password: $p, setupKey: $k, client: "cli", clientName: "e2e"}')" \
    | jq -er .token > "$STATE/token"
  cli login --url "$URL" --key "$(cat "$STATE/token")"

  log "Deploy a Python app with no Dockerfile or package.json (Railpack)"
  local app="$STATE/python-app"
  rm -rf "$app"; cp -r "$ROOT/.github/e2e/python-app" "$app"
  cli deploy "$app" --name py --slug py | tee "$STATE/deploy.log"
  grep -q "\[detected\]" "$STATE/deploy.log" || echo "(no [detected] lines in the CLI output; see the build log)"
  local body
  body=$(curl -fsS --retry 10 --retry-delay 3 --retry-all-errors "http://py.$APP_DOMAIN/")
  expect_eq "$body" "runix-e2e python $(machine)" "app answer through the proxy"
}

# ---------------------------------------------------------------------------------------------
# Per-engine data: a list/table "e2e" in the database's own container, written with its own CLI.

exec_db() { docker exec "$1" sh -c "$2"; }

write_row() {
  local engine=$1 container=$2
  case "$engine" in
    postgres) exec_db "$container" 'psql -v ON_ERROR_STOP=1 -qU "$POSTGRES_USER" -d "$POSTGRES_DB" -c "CREATE TABLE IF NOT EXISTS e2e (v text); INSERT INTO e2e VALUES ('"'x'"')"' ;;
    mysql) exec_db "$container" 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -uroot "$MYSQL_DATABASE" -e "CREATE TABLE IF NOT EXISTS e2e (v text); INSERT INTO e2e VALUES ('"'x'"')"' ;;
    mariadb) exec_db "$container" 'MYSQL_PWD="$MARIADB_ROOT_PASSWORD" mariadb -uroot "$MARIADB_DATABASE" -e "CREATE TABLE IF NOT EXISTS e2e (v text); INSERT INTO e2e VALUES ('"'x'"')"' ;;
    redis) exec_db "$container" 'REDISCLI_AUTH="$REDIS_PASSWORD" redis-cli RPUSH e2e x >/dev/null' ;;
    mongodb) exec_db "$container" 'mongosh --quiet -u "$MONGO_INITDB_ROOT_USERNAME" -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin "$MONGO_INITDB_DATABASE" --eval "db.e2e.insertOne({ v: 1 })" >/dev/null' ;;
  esac
}

count_rows() {
  local engine=$1 container=$2
  case "$engine" in
    postgres) exec_db "$container" 'psql -tAU "$POSTGRES_USER" -d "$POSTGRES_DB" -c "SELECT count(*) FROM e2e"' ;;
    mysql) exec_db "$container" 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -uroot -N "$MYSQL_DATABASE" -e "SELECT count(*) FROM e2e"' ;;
    mariadb) exec_db "$container" 'MYSQL_PWD="$MARIADB_ROOT_PASSWORD" mariadb -uroot -N "$MARIADB_DATABASE" -e "SELECT count(*) FROM e2e"' ;;
    redis) exec_db "$container" 'REDISCLI_AUTH="$REDIS_PASSWORD" redis-cli LLEN e2e' ;;
    mongodb) exec_db "$container" 'mongosh --quiet -u "$MONGO_INITDB_ROOT_USERNAME" -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin "$MONGO_INITDB_DATABASE" --eval "print(db.e2e.countDocuments())"' ;;
  esac | tr -d '[:space:]'
}

db_status() { call GET "/databases/$1" | jq -r .status; }
db_running() { local s; s=$(db_status "$1"); [ "$s" = error ] && { call GET "/databases/$1" | jq .statusMessage; fail "database $1 failed"; }; [ "$s" = running ]; }
count_is() { [ "$(count_rows "$1" "$2" 2>/dev/null)" = "$3" ]; }

job_done() { # job_done DB_ID backups|restores JOB_ID
  local status
  status=$(call GET "/databases/$1" | jq -r --arg id "$3" ".$2[] | select(.id == \$id) | .status")
  [ "$status" = failed ] && { call GET "/databases/$1" | jq ".$2[] | select(.id == \"$3\")"; fail "$2 job $3 failed"; }
  [ "$status" = succeeded ]
}

backup() { # backup DB_ID DESTINATION_ID -> prints the backup id once it succeeded
  local id
  id=$(call POST "/databases/$1/backups" "{\"destinationId\":\"$2\"}" | jq -r .id)
  until_true 600 "backup $id" job_done "$1" backups "$id"
  echo "$id"
}

restore() { # restore DB_ID NAME BACKUP_ID
  local id
  id=$(call POST "/databases/$1/restore" "{\"backupId\":\"$3\",\"confirm\":\"$2\"}" | jq -r .id)
  until_true 600 "restore $id" job_done "$1" restores "$id"
}

step_databases() {
  log "Backup destinations: the default local folder and S3 storage (SeaweedFS)"
  local local_dest s3_dest
  local_dest=$(call POST /backup-destinations '{"name":"local","kind":"local"}' | jq -r .id)
  s3_dest=$(call POST /backup-destinations "$(jq -n --arg e "${E2E_S3_ENDPOINT:?}" \
    '{name: "seaweedfs", kind: "s3", endpoint: $e, bucket: "runix-e2e", region: "us-east-1",
      accessKeyId: "e2eaccess", secretAccessKey: "e2esecret-0123456789", forcePathStyle: true}')" | jq -r .id)
  call POST "/backup-destinations/$s3_dest/test"; echo

  log "Create PostgreSQL, MySQL, MariaDB, Redis and MongoDB"
  local engine
  for engine in postgres mysql mariadb redis mongodb; do
    call POST /databases "{\"name\":\"e2e-$engine\",\"engine\":\"$engine\"}" | jq -r .id > "$STATE/db-$engine"
  done
  for engine in postgres mysql mariadb redis mongodb; do
    until_true 900 "$engine to start" db_running "$(cat "$STATE/db-$engine")"
    echo "ok: $engine running ($(call GET "/databases/$(cat "$STATE/db-$engine")" | jq -r '.engineLabel + " " + .version'))"
  done

  log "Schedule an hourly backup of PostgreSQL; the 'scheduled' step waits for it"
  local pg; pg=$(cat "$STATE/db-postgres")
  call PATCH "/databases/$pg" "{\"backupDestinationId\":\"$local_dest\",\"backupIntervalHours\":1,\"backupKeep\":2}" >/dev/null
  call GET "/databases/$pg" | jq -r .backup.nextAt > "$STATE/scheduled-at"
  echo "next scheduled backup at $(cat "$STATE/scheduled-at")"

  for engine in postgres mysql mariadb redis mongodb; do
    local id name container local_backup s3_backup
    id=$(cat "$STATE/db-$engine"); name=e2e-$engine
    container=$(call GET "/databases/$id" | jq -r .containerName)
    log "$engine: data across recreation, backup and restore ($container)"
    write_row "$engine" "$container"; write_row "$engine" "$container"
    expect_eq "$(count_rows "$engine" "$container")" 2 "$engine rows written"
    call POST "/databases/$id/restart" >/dev/null
    until_true 600 "$engine to restart" db_running "$id"
    until_true 120 "$engine to answer after recreation" count_is "$engine" "$container" 2
    expect_eq "$(count_rows "$engine" "$container")" 2 "$engine rows after the container was recreated"

    local_backup=$(backup "$id" "$local_dest")
    write_row "$engine" "$container"
    s3_backup=$(backup "$id" "$s3_dest")
    write_row "$engine" "$container"
    expect_eq "$(count_rows "$engine" "$container")" 4 "$engine rows before restoring"
    restore "$id" "$name" "$s3_backup"
    until_true 120 "$engine to answer after the S3 restore" count_is "$engine" "$container" 3
    expect_eq "$(count_rows "$engine" "$container")" 3 "$engine rows after restoring the S3 backup"
    restore "$id" "$name" "$local_backup"
    until_true 120 "$engine to answer after the local restore" count_is "$engine" "$container" 2
    expect_eq "$(count_rows "$engine" "$container")" 2 "$engine rows after restoring the local backup"
  done

  log "Link PostgreSQL to the Python app as DATABASE_URL and redeploy"
  local project
  project=$(call GET /projects | jq -r '.[] | select(.slug == "py") | .id')
  call POST "/databases/$pg/links" "{\"projectId\":\"$project\"}" >/dev/null
  cli redeploy py
  local first second
  first=$(curl -fsS --retry 10 --retry-delay 3 --retry-all-errors "http://py.$APP_DOMAIN/db" | tr -d '[:space:]')
  second=$(curl -fsS "http://py.$APP_DOMAIN/db" | tr -d '[:space:]')
  expect_eq "$((second - first))" 1 "app writes through DATABASE_URL"
  local container; container=$(call GET "/databases/$pg" | jq -r .containerName)
  expect_eq "$(exec_db "$container" 'psql -tAU "$POSTGRES_USER" -d "$POSTGRES_DB" -c "SELECT count(*) FROM visits"' | tr -d '[:space:]')" \
    "$second" "visits seen in the database"
}

scheduled_done() {
  call GET "/databases/$(cat "$STATE/db-postgres")" \
    | jq -e '[.backups[] | select(.trigger == "scheduled")] | map(.status) | (index("succeeded") != null) or (if index("failed") != null then error("a scheduled backup failed") else false end)' >/dev/null
}

step_scheduled() {
  local due; due=$(cat "$STATE/scheduled-at")
  log "Waiting for the scheduled backup due at $due (worker's own clock)"
  until_true 5400 "the scheduled backup" scheduled_done
  call GET "/databases/$(cat "$STATE/db-postgres")" \
    | jq '{nextAt: .backup.nextAt, scheduled: [.backups[] | select(.trigger == "scheduled") | {status, created_at, finished_at, size_bytes}]}'
  local created
  created=$(call GET "/databases/$(cat "$STATE/db-postgres")" | jq -r '[.backups[] | select(.trigger == "scheduled")][0].created_at')
  [ "$(date -d "$created" +%s)" -ge "$(date -d "$due" +%s)" ] || fail "the scheduled backup ran before it was due ($created < $due)"
  echo "ok: scheduled backup queued at $created, due $due"
}

case "${1:-}" in
  app) step_app ;;
  databases) step_databases ;;
  scheduled) step_scheduled ;;
  *) sed -n '2,11p' "$0"; exit 2 ;;
esac

#!/usr/bin/env bash
# Runix installer for a fresh Ubuntu or Debian VM (AWS, GCP, Azure, DigitalOcean, Hetzner, ...).
#
#   curl -fsSL https://raw.githubusercontent.com/gaffar273/runix/main/infra/install.sh | sudo bash -s -- --domain runix.example.com
#
# Run it again at any time to update Runix in place. Existing secrets and data are kept.
#
# Options (each also readable from the environment variable in brackets):
#   --domain NAME          Base domain; apps get <slug>.NAME               [RUNIX_DOMAIN]
#   --mode MODE            How visitors reach this machine                 [RUNIX_MODE]
#                            public (default): a public IP; HTTPS certificates from Let's Encrypt
#                            lan: plain HTTP on the local network; --domain defaults to
#                                 <this machine's IP>.sslip.io, which every device can resolve
#                            tunnel: no public IP; connect a Cloudflare Tunnel in the dashboard
#   --repo URL             Git repository to install from                  [RUNIX_REPO]
#   --branch NAME          Branch to install                               [RUNIX_BRANCH]
#   --dir PATH             Install directory (default /srv/runix)          [RUNIX_DIR]
#   --no-swap              Do not create a swap file on small VMs
#   --postgres-port PORT   Local Postgres port on a fresh installation (default 5432)
#   --redis-port PORT      Local Redis port on a fresh installation (default 6379)
#   --yes                  Never prompt; fail if a required value is missing
set -Eeuo pipefail

REPO="${RUNIX_REPO:-https://github.com/gaffar273/runix.git}"
BRANCH="${RUNIX_BRANCH:-main}"
DIR="${RUNIX_DIR:-/srv/runix}"
DOMAIN="${RUNIX_DOMAIN:-}"
MODE="${RUNIX_MODE:-}"
NODE_MAJOR=24
# Builds repositories without a Dockerfile or package.json (Python, Go, PHP, Ruby, Java, ...).
# Keep in step with RAILPACK_VERSION in the Dockerfile.
RAILPACK_VERSION=0.46.1
MAKE_SWAP=1
ASSUME_YES=0
PG_PORT=
CACHE_PORT=
RUNIX_USER=runix
CREDENTIALS=/root/runix-credentials.txt

bold=$'\e[1m'; green=$'\e[32m'; yellow=$'\e[33m'; red=$'\e[31m'; reset=$'\e[0m'
[ -t 1 ] || { bold=; green=; yellow=; red=; reset=; }
CURRENT_STEP="Starting"
step() { CURRENT_STEP="$*"; printf '\n%s==> %s%s\n' "$bold" "$*" "$reset"; }
info() { printf '    %s\n' "$*"; }
warn() { printf '%s    ! %s%s\n' "$yellow" "$*" "$reset" >&2; }
die()  { printf '%sError: %s%s\n' "$red" "$*" "$reset" >&2; exit 1; }
trap 'die "Step \"$CURRENT_STEP\" failed (see the output above). Fix the cause and run the installer again; it resumes safely."' ERR

usage() { sed -n '1d; /^#/!q; s/^# \{0,1\}//p' "$0" 2>/dev/null; exit 0; }

while [ $# -gt 0 ]; do
  case "$1" in
    --domain) DOMAIN="${2:-}"; shift 2 ;;
    --mode) MODE="${2:-}"; shift 2 ;;
    # Accounts replaced the dashboard password; the option is accepted so older commands still run.
    --admin-password) warn "--admin-password is no longer used: create the admin account in the dashboard"; shift 2 ;;
    --repo) REPO="${2:-}"; shift 2 ;;
    --branch) BRANCH="${2:-}"; shift 2 ;;
    --dir) DIR="${2:-}"; shift 2 ;;
    --no-swap) MAKE_SWAP=0; shift ;;
    --postgres-port) PG_PORT="${2:?Missing Postgres port}"; shift 2 ;;
    --redis-port) CACHE_PORT="${2:?Missing Redis port}"; shift 2 ;;
    --yes|-y) ASSUME_YES=1; shift ;;
    -h|--help) usage ;;
    *) die "Unknown option: $1 (see --help)" ;;
  esac
done

# Prompts read from the terminal, so they also work with `curl ... | sudo bash`.
ask() {
  local prompt="$1" answer
  [ "$ASSUME_YES" = 1 ] && return 1
  [ -r /dev/tty ] || return 1
  printf '%s' "$prompt" > /dev/tty
  IFS= read -r answer < /dev/tty || return 1
  printf '%s' "$answer"
}

# From /: the folder the installer was started in (a home folder, /root) may be closed to that user.
as_runix() { (cd / && runuser -u "$RUNIX_USER" -- env HOME="/home/$RUNIX_USER" bash -c "cd '$DIR' && $1"); }
env_value() { [ -f "$DIR/.env" ] && sed -n "s/^$1=//p" "$DIR/.env" | tail -n 1 || true; }
random_hex() { openssl rand -hex "${1:-32}"; }

# ---------------------------------------------------------------------------------------------
step "Checking the system"
[ "$(id -u)" = 0 ] || die "Run as root, for example: curl -fsSL <url> | sudo bash -s -- --domain example.com"
[ -r /etc/os-release ] || die "Cannot detect the operating system"
. /etc/os-release
case "${ID:-} ${ID_LIKE:-}" in
  *ubuntu*|*debian*) info "OS: ${PRETTY_NAME:-$ID}" ;;
  *) die "This installer supports Ubuntu and Debian. For other systems follow infra/hosting.md." ;;
esac
command -v systemctl >/dev/null && [ -d /run/systemd/system ] || die "systemd is required"
exec 9>/run/runix-install.lock
flock -n 9 || die "Another Runix update is in progress"
case "$(uname -m)" in x86_64|aarch64|arm64) ;; *) die "Unsupported CPU architecture: $(uname -m)" ;; esac

# A rerun keeps the mode and the domain from the existing configuration.
[ -n "$MODE" ] || MODE="$(env_value RUNIX_MODE)"
MODE="${MODE:-public}"
case "$MODE" in public|lan|tunnel) ;; *) die "--mode must be public, lan or tunnel" ;; esac
[ -n "$DOMAIN" ] || DOMAIN="$(env_value RUNIX_BASE_DOMAIN)"
if [ "$MODE" = lan ] && { [ -z "$DOMAIN" ] || [ "$DOMAIN" = localhost ]; }; then
  # <ip>.sslip.io resolves to that IP on any device, with no DNS to set up.
  lan_ip=$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' | head -n 1)
  [ -n "$lan_ip" ] || die "Could not find this machine's LAN address; pass --domain"
  DOMAIN="$(printf '%s' "$lan_ip" | tr . -).sslip.io"
fi
[ -n "$DOMAIN" ] && [ "$DOMAIN" != localhost ] || DOMAIN="$(ask "Base domain for Runix (e.g. runix.example.com): ")" || true
DOMAIN="$(printf '%s' "$DOMAIN" | tr '[:upper:]' '[:lower:]' | sed 's#^https\?://##; s#/.*$##')"
[ -n "$DOMAIN" ] || die "A base domain is required: --domain runix.example.com"
printf '%s' "$DOMAIN" | grep -Eq '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$' \
  || die "\"$DOMAIN\" is not a valid domain name (no scheme, port or path)"
if [ "$MODE" = lan ]; then SCHEME=http; else SCHEME=https; fi
info "Mode: $MODE. Domain: $DOMAIN (apps at $SCHEME://<project>.$DOMAIN)"

saved_pg_port="$(env_value RUNIX_POSTGRES_PORT)"; saved_pg_port=${saved_pg_port:-5432}
saved_cache_port="$(env_value RUNIX_REDIS_PORT)"; saved_cache_port=${saved_cache_port:-6379}
PG_PORT=${PG_PORT:-$saved_pg_port}
CACHE_PORT=${CACHE_PORT:-$saved_cache_port}
for port in "$PG_PORT" "$CACHE_PORT"; do
  [[ "$port" =~ ^[1-9][0-9]{0,4}$ ]] && (( port <= 65535 )) || die "Invalid database port: $port"
done
[ "$PG_PORT" != "$CACHE_PORT" ] || die "Postgres and Redis need distinct ports"
if [ -f "$DIR/.env" ] && { [ "$PG_PORT" != "$saved_pg_port" ] || [ "$CACHE_PORT" != "$saved_cache_port" ]; }; then
  die "This installation already has database ports configured in $DIR/.env"
fi

mem_mb=$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)
disk_gb=$(df -Pk / | awk 'NR==2 {print int($4/1024/1024)}')
info "Memory: ${mem_mb} MB, free disk: ${disk_gb} GB"
[ "$disk_gb" -ge 10 ] || warn "Less than 10 GB free disk. Images and build cache will fill it quickly."

# ---------------------------------------------------------------------------------------------
step "Installing base packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq ca-certificates curl git gnupg openssl rsync debian-keyring debian-archive-keyring apt-transport-https >/dev/null

if [ "$MAKE_SWAP" = 1 ] && [ "$mem_mb" -lt 2500 ] && [ -z "$(swapon --show --noheadings)" ]; then
  step "Adding a 2 GB swap file (small VM; builds need the headroom)"
  if [ "$disk_gb" -ge 12 ]; then
    fallocate -l 2G /swapfile 2>/dev/null || dd if=/dev/zero of=/swapfile bs=1M count=2048 status=none
    chmod 600 /swapfile
    mkswap /swapfile >/dev/null
    swapon /swapfile
    grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
    info "Swap enabled"
  else
    warn "Not enough disk for swap; builds may run out of memory on this VM"
  fi
fi

step "Installing Docker"
if command -v docker >/dev/null && docker buildx version >/dev/null 2>&1; then
  info "Docker $(docker version --format '{{.Server.Version}}' 2>/dev/null || echo present) with buildx already installed"
else
  # Docker's own packages include the buildx plugin that builds need.
  curl -fsSL https://get.docker.com | sh >/dev/null
  info "Installed Docker $(docker version --format '{{.Server.Version}}')"
fi
systemctl enable --now docker >/dev/null 2>&1
docker compose version >/dev/null 2>&1 || die "The Docker Compose plugin is missing (apt-get install docker-compose-plugin)"

step "Installing Node.js $NODE_MAJOR"
current_node=$(node -v 2>/dev/null | sed 's/^v\([0-9]*\).*/\1/' || true)
if [ -n "$current_node" ] && [ "$current_node" -ge "$NODE_MAJOR" ]; then
  info "Node.js $(node -v) already installed"
else
  curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | bash - >/dev/null
  apt-get install -y -qq nodejs >/dev/null
  info "Installed Node.js $(node -v)"
fi

step "Installing Railpack $RAILPACK_VERSION"
if command -v railpack >/dev/null && railpack --version 2>/dev/null | grep -q " $RAILPACK_VERSION\$"; then
  info "Railpack $RAILPACK_VERSION already installed"
else
  case "$(uname -m)" in x86_64) railpack_arch=x86_64 ;; *) railpack_arch=arm64 ;; esac
  railpack_file="railpack-v${RAILPACK_VERSION}-${railpack_arch}-unknown-linux-musl.tar.gz"
  railpack_tmp=$(mktemp -d)
  curl -fsSL --retry 3 -o "$railpack_tmp/$railpack_file" \
    "https://github.com/railwayapp/railpack/releases/download/v${RAILPACK_VERSION}/${railpack_file}"
  curl -fsSL --retry 3 -o "$railpack_tmp/checksums.txt" \
    "https://github.com/railwayapp/railpack/releases/download/v${RAILPACK_VERSION}/checksums.txt"
  ( cd "$railpack_tmp" && grep " ${railpack_file}\$" checksums.txt | sha256sum -c - >/dev/null ) \
    || die "The Railpack download does not match its checksum"
  tar -xzf "$railpack_tmp/$railpack_file" -C /usr/local/bin railpack
  rm -rf "$railpack_tmp"
  info "Installed $(railpack --version)"
fi

step "Installing Caddy"
if command -v caddy >/dev/null; then
  info "Caddy $(caddy version | cut -d' ' -f1) already installed"
else
  curl -fsSL 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -fsSL 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
  chmod o+r /usr/share/keyrings/caddy-stable-archive-keyring.gpg /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -qq
  apt-get install -y -qq caddy >/dev/null
  info "Installed Caddy $(caddy version | cut -d' ' -f1)"
fi

# ---------------------------------------------------------------------------------------------
step "Creating the $RUNIX_USER user"
if ! id "$RUNIX_USER" >/dev/null 2>&1; then
  useradd --system --create-home --home-dir "/home/$RUNIX_USER" --shell /usr/sbin/nologin "$RUNIX_USER"
fi
# Docker access is root-equivalent: Runix is meant for repositories you trust.
usermod -aG docker "$RUNIX_USER"
info "User $RUNIX_USER can run Docker"

step "Fetching Runix ($BRANCH)"
mkdir -p "$(dirname "$DIR")"
if [ -d "$DIR/.git" ]; then
  chown -R "$RUNIX_USER:$RUNIX_USER" "$DIR"
  as_runix "git fetch --quiet origin '$BRANCH' && git checkout --quiet '$BRANCH' && git merge --ff-only --quiet 'origin/$BRANCH'" \
    || die "Could not update $DIR cleanly (local changes?). Resolve it with git, then run the installer again."
  info "Updated to $(as_runix 'git rev-parse --short HEAD')"
else
  [ ! -e "$DIR" ] || [ -z "$(ls -A "$DIR")" ] || die "$DIR exists and is not a Runix checkout"
  install -d -o "$RUNIX_USER" -g "$RUNIX_USER" "$DIR"
  ( cd / && runuser -u "$RUNIX_USER" -- git clone --quiet --branch "$BRANCH" "$REPO" "$DIR" )
  info "Cloned $(as_runix 'git rev-parse --short HEAD')"
fi

step "Writing configuration"
if [ ! -f "$DIR/.env" ]; then
  pg_password=$(random_hex 24)
  umask 077
  cat > "$DIR/.env" <<EOF
RUNIX_POSTGRES_PORT=${PG_PORT}
DATABASE_URL=postgresql://runix:${pg_password}@127.0.0.1:${PG_PORT}/runix
POSTGRES_PASSWORD=${pg_password}
RUNIX_REDIS_PORT=${CACHE_PORT}
REDIS_URL=redis://127.0.0.1:${CACHE_PORT}
RUNIX_BASE_DOMAIN=${DOMAIN}
RUNIX_API_KEY=$(random_hex 32)
GITHUB_WEBHOOK_SECRET=$(random_hex 32)
EOF
  umask 022
  info "Created $DIR/.env with new secrets"
else
  sed -i "s/^RUNIX_BASE_DOMAIN=.*/RUNIX_BASE_DOMAIN=${DOMAIN}/" "$DIR/.env"
  info "Kept existing $DIR/.env"
fi
if grep -q '^RUNIX_MODE=' "$DIR/.env"; then
  sed -i "s/^RUNIX_MODE=.*/RUNIX_MODE=${MODE}/" "$DIR/.env"
else
  echo "RUNIX_MODE=${MODE}" >> "$DIR/.env"
fi
# Encrypts the credentials stored in Postgres. Installations from before encryption get it now.
if ! grep -q '^RUNIX_SECRET_KEY=.' "$DIR/.env"; then
  # The file may have been edited by hand and lack its last line break.
  printf '\nRUNIX_SECRET_KEY=%s\n' "$(random_hex 32)" >> "$DIR/.env"
  info "Created the encryption key. Back up $DIR/.env together with the database"
fi
chown "$RUNIX_USER:$RUNIX_USER" "$DIR/.env"
chmod 600 "$DIR/.env"
API_KEY="$(env_value RUNIX_API_KEY)"
WEBHOOK_SECRET="$(env_value GITHUB_WEBHOOK_SECRET)"
[ -n "$API_KEY" ] || die "RUNIX_API_KEY is missing from $DIR/.env"

# Older versions protected the dashboard with a Caddy password; accounts replaced it.
rm -f /etc/caddy/runix-admin.hash /root/.runix-admin-password
umask 077
cat > /etc/caddy/runix.env <<EOF
RUNIX_BASE_DOMAIN=${DOMAIN}
RUNIX_API_KEY=${API_KEY}
RUNIX_MODE=${MODE}
EOF
umask 022
chown root:root /etc/caddy/runix.env
chmod 600 /etc/caddy/runix.env

# ---------------------------------------------------------------------------------------------
step "Installing dependencies and building the dashboard"
# Keep the served dashboard in place while Vite empties its output directory.
as_runix 'set -e
  npm ci --no-audit --no-fund --loglevel=error
  mkdir -p tmp
  stage=$(mktemp -d "$PWD/tmp/web.XXXXXXXX")
  npm run build --silent --workspace @runix/web -- --outDir "$stage"
  archive=$(cd apps/cli && npm pack --silent --pack-destination "$stage")
  mv "$stage/$archive" "$stage/runix-cli.tgz"
  test -s "$stage/index.html"
  chmod 755 "$stage"
  mkdir -p apps/web/dist
  rsync -a --delay-updates --delete-after "$stage/" apps/web/dist/
  rm -r "$stage"' >/dev/null
info "Dashboard built"

step "Starting Postgres and Redis"
# Compose normally gives shell variables precedence over --env-file. Use the
# saved ports that match the API and worker connection strings.
unset RUNIX_POSTGRES_PORT RUNIX_REDIS_PORT
as_runix "docker compose --env-file .env -f infra/docker-compose.yml up -d --wait --quiet-pull" >/dev/null 2>&1 \
  || as_runix "docker compose --env-file .env -f infra/docker-compose.yml up -d --wait"
as_runix "npm run migrate --silent"
info "Database ready and migrated"

step "Starting Runix services"
install -d -m 755 /usr/local/lib/runix-journal
install -m 644 "$DIR/infra/journal.mjs" "$DIR/apps/api/src/service-events.ts" /usr/local/lib/runix-journal/
install -m 644 "$DIR/infra/runix-journal.service" /etc/systemd/system/
for unit in runix@.service runix-standby@.service; do
  install -m 644 "$DIR/infra/$unit" "/etc/systemd/system/$unit"
  if [ "$DIR" != /srv/runix ]; then
    sed -i "s#/srv/runix#${DIR}#g" "/etc/systemd/system/$unit"
  fi
done
source "$DIR/infra/rolling-update.sh"
install_listener api 4000
install_listener proxy 8080

if [ "$MODE" = public ]; then step "Configuring Caddy (HTTPS)"; else step "Configuring Caddy (plain HTTP, $MODE mode)"; fi
if [ -f /etc/caddy/Caddyfile ] && ! grep -q 'runix' /etc/caddy/Caddyfile; then
  cp /etc/caddy/Caddyfile "/etc/caddy/Caddyfile.before-runix.$(date +%Y%m%d%H%M%S)"
  info "Backed up the previous Caddyfile"
fi
# Public mode gets certificates; LAN and tunnel mode serve plain HTTP (a tunnel ends HTTPS at Cloudflare).
if [ "$MODE" = public ]; then caddyfile=Caddyfile; else caddyfile=Caddyfile.http; fi
for pair in "$caddyfile:Caddyfile" "runix-common.caddy:runix-common.caddy"; do
  source_file="${pair%%:*}"; target="/etc/caddy/${pair#*:}"
  sed -e "s#/srv/runix#${DIR}#g" "$DIR/infra/$source_file" > "$target.new"
  install -m 640 -o root -g caddy "$target.new" "$target"
  rm -f "$target.new"
done
install -d /etc/systemd/system/caddy.service.d
printf '[Service]\nEnvironmentFile=/etc/caddy/runix.env\nEnvironmentFile=-%s\n' "$upstreams" \
  > /etc/systemd/system/caddy.service.d/runix.conf
systemctl daemon-reload
# Caddy serves the dashboard files directly, so it must be able to reach them.
chmod o+x "$DIR" "$DIR/apps" "$DIR/apps/web"
( set -a; . /etc/caddy/runix.env; set +a
  caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1 \
    || caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile ) || die "The generated Caddyfile is invalid"
step "Updating Runix listeners and worker"
systemctl enable caddy runix-journal runix@api runix@worker runix@proxy runix-api.socket runix-proxy.socket >/dev/null
systemctl restart runix-journal
rollout
info "API, worker and proxy are running"
info "Caddy is serving $DOMAIN and *.$DOMAIN"

# A tunnel needs no inbound ports at all; a LAN only plain HTTP.
if [ "$MODE" != tunnel ] && command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q 'Status: active'; then
  ufw allow OpenSSH >/dev/null; ufw allow 80/tcp >/dev/null
  if [ "$MODE" = lan ]; then
    info "Opened ports 22 and 80 in ufw"
  else
    ufw allow 443/tcp >/dev/null
    info "Opened ports 22, 80 and 443 in ufw"
  fi
fi

# ---------------------------------------------------------------------------------------------
dns_ip=$(getent ahostsv4 "$DOMAIN" 2>/dev/null | awk 'NR==1 {print $1}' || true)
wild_ip=$(getent ahostsv4 "runix-dns-check.$DOMAIN" 2>/dev/null | awk 'NR==1 {print $1}' || true)

umask 077
{
  echo "Runix credentials ($(date -u +%Y-%m-%dT%H:%M:%SZ))"
  echo "Dashboard:       $SCHEME://$DOMAIN"
  echo "Setup key:       $API_KEY   (also the server's root API key)"
  echo "Webhook URL:     $SCHEME://$DOMAIN/webhooks/github"
  echo "Webhook secret:  $WEBHOOK_SECRET"
} > "$CREDENTIALS"
umask 022
chmod 600 "$CREDENTIALS"

printf '\n%s%sRunix is installed.%s\n\n' "$bold" "$green" "$reset"
cat <<EOF
  Dashboard     $SCHEME://$DOMAIN
  First visit   create the admin account there; it asks for this setup key:
  Setup key     ${bold}$API_KEY${reset}
  Saved to      $CREDENTIALS (root only, with the webhook secret)

EOF
case "$MODE" in
  public)
    cat <<EOF
  DNS records (at your DNS provider, pointing to this VM's public IP):
      A   $DOMAIN
      A   *.$DOMAIN
EOF
    if [ -n "$dns_ip" ]; then echo "      $DOMAIN currently resolves to $dns_ip"; else warn "$DOMAIN does not resolve yet. HTTPS certificates are issued once it does."; fi
    [ -n "$wild_ip" ] || warn "*.$DOMAIN does not resolve yet. Add the wildcard record so projects get their own URLs."
    cat <<EOF

  Cloud firewall: allow inbound TCP 80 and 443 (AWS security group, GCP firewall rule,
  Azure NSG, ...). Keep every other port closed; Runix listens on localhost only.
EOF
    ;;
  lan)
    cat <<EOF
  LAN mode: devices on this network open the dashboard and apps over plain HTTP
  (http://<project>.$DOMAIN). Some routers block DNS answers that contain private addresses
  ("DNS rebinding protection"); if the names do not resolve, allow sslip.io there, or pass
  --domain with a name from your own local DNS. Port 80 must be reachable on the network.
EOF
    ;;
  tunnel)
    cat <<EOF
  Tunnel mode: no inbound ports are needed. In the dashboard, Settings > Cloudflare Tunnel
  shows how to create the tunnel and the public hostnames to add ($DOMAIN and
  *.$DOMAIN, service http://localhost:8081). Until the tunnel is connected, open the
  dashboard by this machine's IP address from the same network (http://<IP>).
EOF
    ;;
esac
cat <<EOF

  GitHub:        Settings > GitHub in the dashboard creates a GitHub App: private repositories
                 and deploys on every push, with no webhooks to set up by hand.
  CLI:           npm install -g $SCHEME://$DOMAIN/runix-cli.tgz, then runix login and runix deploy.
  Logs:          journalctl -u runix@api -u runix@worker -u runix@proxy -u caddy -f
  Update:        run this installer again.
EOF

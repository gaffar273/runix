# Running Runix

## Local development

Use Node 24.12+ or 26, npm, Git and Docker with Compose. To build repositories in languages other than Node.js (see [Builds](#how-deployments-behave)), also put [Railpack](https://github.com/railwayapp/railpack/releases) 0.46.1 on the `PATH`, or point `RUNIX_RAILPACK_BIN` at the binary; without it those builds fail with a message saying so. Run `npm ci` in the repo root, copy `.env.example` to `.env`, and set these local connection strings:

```dotenv
DATABASE_URL=postgresql://runix:runix_password@127.0.0.1:5432/runix
REDIS_URL=redis://127.0.0.1:6379
RUNIX_BASE_DOMAIN=localhost
```

Generate a bootstrap key with `openssl rand -hex 32` and set `RUNIX_API_KEY` in the API environment. Use that key to sign in to the dashboard. Settings lets you create and revoke additional keys.

Run `npm run dev:infra`. The API and the worker apply database migrations themselves when they start, so a fresh or older database is brought up to date automatically. To run them by hand, use `npm run migrate`. Applied migrations are recorded in the `schema_migrations` table. Installs that applied the SQL files manually before this table existed are safe: every migration is idempotent, so the first run only adds what is missing.

Run `npm run dev:api`, `npm run dev:worker`, `npm run dev:proxy`, and `npm run dev:web` in separate terminals. Open the URL Vite prints. Create a project with a cloneable Git URL, branch, and mode. Use Configuration to save environment variables and the server's listening port. Deploy queues a build. Select a deployment to view its logs. The live app opens at `http://<slug>.localhost:8080`.

## Windows host with WSL2

Use a dedicated Ubuntu or Debian WSL2 distribution with systemd enabled. Runix installs Docker Engine, Caddy and the Runix services inside that distribution and keeps builds and data on its Linux filesystem. Leave Docker Desktop integration disabled for the selected distribution.

From PowerShell, check the installed distributions with `wsl --list --verbose`. If you need a new one, run `wsl --install -d Ubuntu` and complete Ubuntu's first launch. If the installer reports that systemd is disabled, set `systemd=true` under `[boot]` in the distribution's `/etc/wsl.conf`, then restart the distribution.

In a Windows checkout of this repository, run the following with your domain. Use `-Distribution Debian` if your distribution is named Debian.

```powershell
.\infra\install.ps1 -Domain runix.example.com -CheckOnly
.\infra\install.ps1 -Domain runix.example.com
```

The second command provisions the distribution from Runix's main branch. It prints the dashboard URL and the setup key for creating the first admin account. If another service already uses port 5432 or 6379 on this machine, pass `-PostgresPort 25432 -RedisPort 26379` on the first install. Rerun the installer to update. It keeps the configured ports and secrets.

For public HTTPS, point the domain and its wildcard at the host's public IP. Configure the router, Windows firewall and WSL network to deliver inbound TCP 80 and 443 to Caddy.

### Start Runix when Windows boots

After installing Runix, open an elevated PowerShell as the Windows user who owns the WSL distribution and run:

```powershell
.\infra\enable-startup.ps1 -Distribution Ubuntu
```

The script registers a boot task under that account and starts it immediately. The task keeps WSL running while systemd starts Docker, Caddy and Runix. Rerunning the script updates the same task. Use `-WhatIf` to preview registration.

After rebooting, check the dashboard and run `wsl -d Ubuntu --exec systemctl is-active runix@api runix@worker runix@proxy docker caddy` to check the services. To remove automatic startup, use the task name printed by the script with `Stop-ScheduledTask -TaskName <name>` and `Unregister-ScheduledTask -TaskName <name>`.

## Linux VM: one-command install

On a fresh Ubuntu (22.04+) or Debian (12+) VM, point DNS at it first (see below), then run:

```sh
curl -fsSL https://raw.githubusercontent.com/gaffar273/runix/main/infra/install.sh | sudo bash -s -- --domain runix.example.com
```

The installer sets up Docker, Node.js, Caddy, Postgres and Redis, a `runix` service user, the systemd services, HTTPS, and generated secrets (`/srv/runix/.env`). On VMs with less than 2.5 GB of memory it adds a 2 GB swap file (`--no-swap` skips that). At the end it prints the dashboard URL and the setup key, and saves them to `/root/runix-credentials.txt`. Open the dashboard and create the admin account with that key (see Accounts below). Run the same command again to update Runix: secrets, data and accounts are kept. `--help` lists the options, such as `--branch`.

The rest of this section describes the same setup by hand.

## Linux VM: manual install

Use any Linux VM with systemd, the same Node/npm and Git prerequisites, Docker Engine from Docker's own repository (`curl -fsSL https://get.docker.com | sh`; it includes the BuildKit/buildx plugin that builds need, which distribution `docker.io` packages may lack), the `railpack` binary (0.46.1, from [its releases](https://github.com/railwayapp/railpack/releases)) in `/usr/local/bin`, and stock Caddy 2.8+ installed as a system service. Use a stable public IP. Set A records for your base domain and its wildcard to that IP, for example `runix.example.com` and `*.runix.example.com`. Publish AAAA records only if IPv6 reaches the same VM. Allow inbound TCP 80 and 443, plus administrative SSH access. The API, proxy, database and Redis use loopback.

1. Put the checkout at `/srv/runix`. Create a dedicated `runix` Linux user that owns the checkout and can run Docker. Install Node on its system PATH. Docker access is privileged. Use this single-operator installation for repositories you trust.
2. Create `/srv/runix/.env` owned by `runix` with mode 600. Set `RUNIX_BASE_DOMAIN` to the base hostname without a scheme or port. Set a random hexadecimal `POSTGRES_PASSWORD` before the first database startup and use it in `DATABASE_URL`. Set `REDIS_URL` as above. Generate a webhook secret with `openssl rand -hex 32` and set `GITHUB_WEBHOOK_SECRET`.
3. From the root of the checkout, run the following as `runix`. Apply the SQL commands below only for a fresh installation.

```sh
npm ci
npm run build:web
docker compose --env-file .env -f infra/docker-compose.yml up -d --wait
npm run migrate
```

4. Install the services and Caddyfile as an administrator:

```sh
sudo install -m 644 infra/runix@.service /etc/systemd/system/
sudo install -m 644 infra/Caddyfile /etc/caddy/Caddyfile
sudo systemctl daemon-reload
sudo systemctl enable --now runix@api runix@worker runix@proxy
```

5. Put `RUNIX_BASE_DOMAIN` and `RUNIX_API_KEY` in a root-owned mode-600 file at `/etc/caddy/runix.env`. Set the same bootstrap key in `/srv/runix/.env`. Caddy uses the key for its loopback TLS approval check. Give the Caddy service access via `sudo systemctl edit caddy`:

```ini
[Service]
EnvironmentFile=/etc/caddy/runix.env
```

6. Allow the Caddy service to traverse the checkout path and read `apps/web/dist`. Run `sudo systemctl restart caddy`, then open the HTTPS base domain and create the admin account with the setup key (`RUNIX_API_KEY`). Caddy obtains the base certificate automatically. For project hosts, Caddy checks the slug against the API before obtaining a certificate on first access. Wildcard DNS covers newly created projects with no DNS changes per project. Certificates are issued per hostname.

## Run anywhere: public, LAN or tunnel mode

Runix runs on any machine with Docker: a VPS, a home server, a laptop, a Raspberry Pi. Choose how visitors reach it with `RUNIX_MODE` (installer: `--mode`):

| Mode | For | URLs | Needs |
|---|---|---|---|
| `public` (installer default) | a server with a public IP | `https://<slug>.<domain>`, certificates from Let's Encrypt | DNS records, ports 80 and 443 open |
| `lan` (Compose default) | a home server or laptop, used on its own network | `http://<slug>.<domain>` | port 80 reachable on the network |
| `tunnel` | a machine with no public IP, reachable from anywhere | `https://<slug>.<domain>`, HTTPS ends at Cloudflare | a domain on Cloudflare, no open ports |

Several Runix installs can share one Docker engine (a development setup next to the Compose stack, say): each one labels its containers and images with its own install ID and cleans up only those. Only one of them can run a Cloudflare Tunnel, whose connector has a fixed name.

### Docker Compose (Linux, Windows, macOS, amd64 and arm64)

Install Docker (Docker Engine on Linux and in WSL2, or Docker Desktop on Windows and macOS), then:

```sh
git clone https://github.com/gaffar273/runix.git && cd runix
docker compose up -d --build
docker compose logs init          # the dashboard URL and the setup key
```

The first start generates the secrets (kept in the `secrets` volume) and prints the setup key. `docker compose exec api setup-key` prints it again. Open the dashboard and create the admin account with it (see Accounts). The stack is Postgres, Redis, the API, the worker, the proxy and Caddy; every app you deploy runs as a container on the same Docker engine. Runix mounts the Docker socket to do that, which is root-equivalent on the machine: deploy repositories you trust.

Settings go in a `.env` file next to `compose.yaml`; apply changes with `docker compose up -d`:

```dotenv
RUNIX_MODE=lan                          # lan, public or tunnel
RUNIX_BASE_DOMAIN=192-168-1-20.sslip.io # see LAN mode below; default: localhost
# RUNIX_HTTP_PORT=80                    # host ports, if 80/443 are taken
# RUNIX_HTTPS_PORT=443
```

Update with `git pull && docker compose up -d --build`. Once the images are published (CI pushes them on every commit to `main`), `docker compose pull && docker compose up -d` updates without building. Back up the database with `docker compose exec postgres pg_dump -U runix runix | gzip > runix-$(date +%F).sql.gz`.

With `RUNIX_BASE_DOMAIN=localhost` the dashboard is `http://localhost` and apps are `http://<slug>.localhost`, on that machine only.

### LAN mode

Devices on the same network reach the dashboard at `http://<machine IP>` and apps at `http://<slug>.<base domain>`. A name for every app without setting up DNS: use `<your IP with dashes>.sslip.io` as the base domain, for example `192-168-1-20.sslip.io`. The public sslip.io DNS answers `anything.192-168-1-20.sslip.io` with `192.168.1.20`, so phones and other computers find the apps. The installer picks this domain itself with `--mode lan`:

```sh
curl -fsSL https://raw.githubusercontent.com/gaffar273/runix/main/infra/install.sh | sudo bash -s -- --mode lan
```

Give the machine a fixed address in your router (a DHCP reservation), since the domain contains it. Some routers block DNS answers with private addresses ("DNS rebinding protection"); allow `sslip.io` there, or use a domain from your own local DNS (for example `runix.home` with a wildcard entry). Apps are plain HTTP: browsers treat them as insecure origins (no service workers, no secure cookies).

### Cloudflare Tunnel

For a machine with no public IP, or a network where you cannot open ports. Traffic comes in through Cloudflare, which also handles HTTPS. You need a domain on Cloudflare.

1. Install with `RUNIX_MODE=tunnel` (Compose) or `--mode tunnel --domain runix.example.com` (installer).
2. In Cloudflare, open Zero Trust → Networks → Tunnels, create a tunnel of type cloudflared and copy the token from the install command it shows.
3. Until the tunnel runs, open the dashboard by the machine's IP address from the same network (`http://192.168.1.20`) or on the machine itself (`http://localhost`); a bare IP address always opens the dashboard. Create the admin account, go to Settings → Cloudflare Tunnel and paste the token. Runix starts the connector and shows whether it is connected.
4. In the tunnel's Public hostnames, add the base domain and `*.` the base domain, with the service the dashboard shows (`http://localhost:8081`, or `http://caddy:8081` with Compose). Cloudflare creates the DNS records.

Cloudflare's free certificate covers the zone and one level of subdomains (`example.com`, `*.example.com`). With a base domain such as `runix.example.com`, app hosts like `app.runix.example.com` are two levels deep and need Advanced Certificate Manager. On the free plan, use the zone itself as the base domain, or use custom domains for apps.

Custom domains work through the tunnel when they are on Cloudflare in the same account: add each as a public hostname of the tunnel (or create a proxied `CNAME` to `<tunnel id>.cfargotunnel.com`, as the Domains page shows). Runix checks that the domain reaches it by asking the domain itself, since DNS shows Cloudflare's addresses. A tunnel can also be added to a server in public mode; its URLs keep using the server's own certificates.

### Tailscale Funnel

Another way to publish apps from a machine with no public IP, through your Tailscale tailnet instead of a domain on Cloudflare. Funnel gives each device exactly one public name, `https://<device>.<tailnet>.ts.net`, with no wildcard subdomains and no custom domains. So Runix runs one small Tailscale node (a `tailscale/tailscale` container) for each app you publish, and one for the dashboard if you want it public too. Each node counts as a device in your tailnet. Funnel works in every mode and next to a Cloudflare Tunnel; the app keeps its usual address as well.

1. In the Tailscale admin console, under DNS, turn on MagicDNS and HTTPS certificates.
2. In Access controls, allow Funnel for Runix's nodes and let admins own their tag:

   ```json
   "nodeAttrs": [
     { "target": ["autogroup:member", "tag:runix"], "attr": ["funnel"] }
   ],
   "tagOwners": { "tag:runix": ["autogroup:admin"] }
   ```

3. Under Settings → Keys, generate an auth key that is reusable, tagged `tag:runix` and not ephemeral.
4. In Runix, open Settings → Tailscale Funnel, paste the key, then choose an app (or the dashboard) and publish it. The machine name defaults to the app's slug; Tailscale adds a suffix if the name is taken. Runix shows the node's address once it has joined, and why it has not if something is wrong (a bad key, Funnel not allowed by the policy, HTTPS certificates off).

Each node forwards to Caddy: apps to the same origin as the Cloudflare connector (`http://localhost:8081`, `http://caddy:8081` with Compose), where the proxy finds the app by the node's name; the dashboard to a dashboard-only origin on port 8082. Neither port is published outside the machine. A node keeps its identity in a Docker volume, so the key is only used when it first joins; removing a publication (or its project) logs the node out of the tailnet and deletes the volume. Funnel traffic is subject to Tailscale's bandwidth limits.

### ARM64

The Compose images and the installer support `arm64` (Raspberry Pi 4 and 5 with a 64-bit OS, Apple Silicon, Ampere and Graviton servers). Apps are built for the machine's own architecture, so a base image in an app's own Dockerfile must exist for arm64 (official images do). A Raspberry Pi needs 4 GB of memory or more for builds, and an SSD instead of an SD card is strongly recommended.

## Custom domains

A project can also be served at your own domains. In the dashboard, open the project's Configuration → Domains, add the hostname (for example `app.example.com`), then create the DNS record the page shows: an `A` (and `AAAA` if you use IPv6) record with the server's address, or, for a subdomain, a `CNAME` to `<slug>.<base-domain>`. The page shows whether the domain's DNS reaches the server yet. Caddy obtains the certificate on the first HTTPS visit, after the API confirms the domain belongs to a project. Ports 80 and 443 must be open. With Cloudflare, use "DNS only" until the certificate is issued. A hostname can belong to one project only; removing it stops serving it within a minute. Domains added by an account that is not an admin are not served until their owner proves control of the domain: the page shows a `TXT` record (`_runix.<domain>` with a `runix-verification=...` value) to create, and the domain goes live once Runix sees it. Several projects can wait on the same domain; the first to publish its record gets it. Domains added by an admin go live straight away, as do domains added before verification existed. Tick **Redirect www… here** on a domain to also answer on its `www` counterpart (or, for a `www.` domain, the bare domain) and send visitors to the domain itself with a permanent redirect that keeps the path. Create the same DNS record for that name too. The counterpart is covered by the domain's own ownership proof, and it gets its certificate once the domain is live. If the counterpart is added as a domain of its own, that domain is served instead of the redirect.

## Accounts

The first visit to the dashboard asks for the admin account and the setup key (`RUNIX_API_KEY` from `/srv/runix/.env`, also in `/root/runix-credentials.txt`), so nobody else can claim a fresh server. Projects, API keys and GitHub connections made before accounts existed move to that admin.

Projects start personal unless you choose a team. API keys belong to your account and follow your current permissions. Server admins also see Settings → Users, where they make other accounts admins and turn sign-ups on or off. Sign-ups are off by default: with them on, anyone with the link can create an account and run code on the server. Accounts that are not admins get at most 10 projects with up to 1 GB of memory and 1 CPU each (`RUNIX_USER_MAX_PROJECTS`, `RUNIX_USER_MAX_MEMORY_MB`, `RUNIX_USER_MAX_CPU`). Apps run in Docker containers with those limits, but containers share the server's kernel: give accounts only to people you would let run programs on it.

`RUNIX_API_KEY` stays a root key: it sees every project, and Caddy uses it for its certificate check. Keep it secret.

### Teams and roles

Open **Teams** to create a team and add existing Runix accounts by email. Membership takes effect immediately. Runix sends no email. Open the workspace switcher next to Runix to view all accessible projects, only personal projects or a specific team. **Ctrl+K** or **⌘K** finds a page or project.

| Role | Access |
| --- | --- |
| Viewer | View project URLs, deployment status, commit IDs and metrics. Configuration, error details and logs stay private. |
| Developer | Also deploy, upload, roll back, cancel builds and read build and runtime logs. |
| Admin | Also create, configure and delete projects, manage domains and previews, and manage developers and viewers. |
| Owner | Also appoint and remove admins, rename the team and delete an empty team. The account that creates a team is its owner. |

Team roles apply only to that team. A team admin has no extra server privileges. Server admins need membership to access team projects through their accounts. The server root key retains full access.

Choose the team in **New project** or use **Teams → Projects → Move to team** for a personal project. Its PR previews follow it. Only the original creator who owns the team can move a project back to personal. The original account still carries the project quota. Removing that account from the team ends its project access. Runix uses the creator's GitHub App installation for private clones only while they manage the project.

Treat developers and admins as trusted operators. Code they deploy can read app secrets, including linked database credentials. Admins can also read configuration directly. Databases, backups and GitHub connections remain account resources. Review credentials before sharing a project and rotate them when necessary after removing a member.

## Deploying from a computer (CLI)

Anyone with an account can deploy a folder without Git:

```sh
npm install -g https://<base-domain>/runix-cli.tgz   # needs Node.js 20+
runix login --url https://<base-domain>              # asks for email and password
cd my-project
runix deploy
```

The first `runix deploy` creates the project (named after the folder; static for a front-end build or plain HTML, server otherwise, including any folder with a Python, Go, PHP, Ruby or Java project file; `--mode`, `--name`, `--slug` and `--port` override that) and writes `.runix/project.json`, so later runs update the same project. In a Git checkout it uploads what Git would track, following `.gitignore`; otherwise it skips `node_modules`, `.git` and `.env*.local`. Uploads are limited to 100 MB compressed (`RUNIX_UPLOAD_MAX_MB`). The dashboard's Deploy button rebuilds the last upload. `runix --help` lists the other commands (`projects`, `logs`, `redeploy`, `rollback`, `metrics`, `link`). Custom domains work from the CLI too: `runix domains add <slug> app.example.com` (add `--www` to redirect the www address as well) prints the DNS records to create, including the `TXT` record when the domain needs ownership proof; `runix domains list <slug>` shows whether each domain is live and checks pending ones again; `runix domains remove <slug> <hostname>` removes one, and `runix domains www <slug> <hostname> on|off` turns the www redirect on or off. Reinstall the CLI from the same URL to get commands added in a newer Runix.

## Cloud VMs (AWS, GCP, Azure, DigitalOcean, Hetzner, ...)

- **Size.** 2 vCPU / 2 GB RAM runs a handful of small apps. Builds are the memory peak: on 1-2 GB VMs add swap (`sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile`, plus an `/etc/fstab` entry). Give the disk at least 30 GB: images and build cache are the main users.
- **Firewall.** Open TCP 22, 80 and 443 in the provider's firewall, not only on the VM: an AWS security group, a GCP VPC firewall rule (or the "Allow HTTP/HTTPS traffic" boxes), an Azure network security group. Keep 4000, 8080, 5432 and 6379 closed: Runix binds them to loopback. A database you make public (see [Databases and backups](#databases-and-backups)) needs its port opened too, ideally only for your own address.
- **Static IP.** Reserve one (AWS Elastic IP, GCP static external IP) before creating DNS records, or the address changes when the VM restarts.
- **Backups.** Everything Runix knows is in Postgres. Back it up on a schedule, for example `docker exec runix-postgres pg_dump -U runix runix | gzip > runix-$(date +%F).sql.gz`, and copy the file off the VM. Images are rebuilt from Git; static sites live in `data/static`. Databases created in the dashboard have their own scheduled backups; with a local folder as destination, copy `data/backups` off the VM too.

## Docker Compose projects and one-click apps

To install **WordPress**, **n8n**, **Plausible Analytics** or **Uptime Kuma**, open **New project → One-click apps**,
choose the app, review the slug and server, and click **Deploy**. Open the app as soon as it goes live and
claim the first administrator account. Until setup is complete, anyone who can reach the URL may be able to
claim it. Use a trusted network for initial setup. Uptime Kuma asks you to choose a database on first use.

Runix creates stable credentials per project and persistent Docker volumes. WordPress includes MariaDB.
Plausible includes PostgreSQL and ClickHouse and requests 3072 MB and two CPU cores, above the default
non-admin account limits. n8n and Plausible use the project's default URL for links.

### Deploy your own stack

Choose **Docker Compose** as the deployment mode for a Git project. Put `compose.yaml`, `compose.yml`,
`docker-compose.yaml` or `docker-compose.yml` at the repository root. Runix uses the first match in that order.
For a local folder, use `runix deploy --mode compose` on the first upload. A project with a Dockerfile
for its web server and a private Redis service can use this file.

```yaml
services:
  web:
    build: .
    ports: ["8080:3000"]
    environment:
      REDIS_URL: redis://cache:6379
    depends_on: [cache]
  cache:
    image: redis:7-alpine
    volumes: [cache-data:/data]
volumes:
  cache-data:
```

The proxy serves one service at the project URL. Runix looks for a single service named `web`, `app`,
`frontend`, `proxy` or `nginx`, then a single service with TCP ports, then a single-service stack.
It uses the first TCP target in `ports` or `expose`. In the example, the web server should listen on
`0.0.0.0:3000`. Runix ignores the requested host port 8080 and chooses a loopback port. To override
detection, set **Public service** and **Container port** in **Configuration → General**, or use
`runix deploy --mode compose --service web --port 3000`. Other services are reachable by name within
the stack. Select a service in **Runtime Logs** to see its output. Metrics cover the public container.

Runix supports up to 16 long-running services and splits the project's CPU, memory and process limits
evenly. Use images or local Dockerfile builds (`build` with a directory or `context` and `dockerfile`),
`command`, `entrypoint`, `environment`, `depends_on`, `healthcheck`, `working_dir`, `user`, `init`, `read_only`
and short named-volume mounts. Runix sets the restart policy to `unless-stopped`. Host bind mounts,
external volumes, custom networks, privileged options, includes and `env_file` are unsupported.
Set variables in the dashboard. The public service receives project variables and linked database URLs.
Service `environment` entries take precedence. Use `${NAME}` or `${NAME:-default}` in environment values
and commands to pass project variables to other services. Runix does not load a repository's `.env`.

Runix builds and pulls images before starting the replacement. When the new stack uses named volumes,
Runix stops the previous stack first to avoid concurrent writes. The local proxy holds new requests
for up to 120 seconds while the new services start. On SSH servers, Caddy retries connections to a
stable Docker alias for stateful releases using the same public port. The replacement gets that
alias after passing its readiness check. This can add latency. Clients with shorter timeouts may
disconnect, and existing connections, including WebSockets, can close during the switch.

A failed startup restarts the previous containers, but cannot undo data changes or database migrations. To go back to
older code, redeploy that source. The single-image rollback action is unavailable for Compose.
Back up your data separately. **Deleting the project permanently removes its named volumes.**

## How deployments behave

The following defaults apply to single-app projects. Compose projects follow the lifecycle described above.

- **Zero downtime.** A new version starts next to the running one and only receives traffic once it is ready: its container port accepts connections or, when a *health check path* is set (Configuration → General), that path answers 2xx/3xx. If it crashes or never becomes ready, the deployment fails, its last output is added to the build log, and the old version keeps serving. The old container then gets 10 seconds to finish in-flight requests.
- **Builds.** A repository with a `Dockerfile` is built with it. Otherwise, with a `package.json`, Runix generates one for Node.js and Bun apps: it picks the Node version from `.nvmrc`, `.node-version` or `engines.node`, installs with the lockfile's package manager (`npm ci`, pnpm, Yarn, Bun) using a persistent download cache, runs the `build` script, and runs the app as an unprivileged user with `NODE_ENV=production`. A folder of plain HTML with none of these is served as a static site. Apps receive `PORT` set to the container port. Variables with public framework prefixes (`NEXT_PUBLIC_`, `VITE_`, `REACT_APP_`, ...) are also available at build time; all other variables only at runtime, so secrets are not stored in image layers.
- **Other languages.** A repository with no `Dockerfile` and no `package.json` is built with [Railpack](https://railpack.com): Python (`requirements.txt`, `pyproject.toml`), Go (`go.mod`), PHP (`composer.json` or `index.php`), Ruby (`Gemfile`) and Java (`pom.xml`, Gradle). Railpack also recognises Rust, Elixir, Deno, .NET and a plain `start.sh` script; those are not part of Runix's own tests. The build log names what was found and what will run:

  ```text
  Detected: Python (python 3.13.18; pip, flask)
    Install  pip install -r requirements.txt   [detected]
    Build    (none)
    Start    gunicorn --bind 0.0.0.0:${PORT:-8000} app:app   [detected]
  ```

  The app must listen on `0.0.0.0` and the port in `$PORT`. Project variables are available to install and build steps as build secrets, never as image layers. Ruby apps need a committed `Gemfile.lock`. PHP apps are served by FrankenPHP on the project's container port. A repository that also has an `index.html` (a PHP site, say) is still built as an app, not served as static files. If nothing is recognised, the deployment fails and says what to add: the language's project file, a `start.sh`, or a `Dockerfile`. If the language is recognised but no way to start the app is, it asks for a start command.

  Railpack needs BuildKit features that Docker's built-in builder offers only with the containerd image store (the default from Docker 29 and in Docker Desktop). On an engine that still uses the classic store, such as Docker 28 or an engine upgraded from an older version, Runix builds these apps on a BuildKit builder of its own (`runix-railpack`, a container started from `moby/buildkit`) and loads the image into Docker. The build log says when it does. The janitor prunes that builder's cache along with Docker's.
- **Build and start commands.** Configuration → General has an install, a build and a start command per project. Each one is independent: an empty field keeps what Runix detected (shown in the field as its placeholder after the first deployment), and a filled one replaces just that step and is marked `[project setting]` in the build log. They apply to Node.js and Railpack builds, and the install and build commands to static builds; a repository's own `Dockerfile` ignores them, and the log says so. A command is one shell line; project variables are available to it. For Railpack builds the install command runs after the language's own setup (a Python virtualenv is already active, so `pip install -r requirements-prod.txt` is enough); languages that build in one step (Java, plain PHP) run it just before the build. Changes apply on the next deployment.
- **Limits.** A build is stopped after 20 minutes (`RUNIX_BUILD_TIMEOUT_SEC`). Builds can be cancelled from the deployment page. When several deployments of one project are queued, only the newest is built.
- **Failures.** If the worker crashes, a build it was running is marked failed within about two minutes, and queued deployments are picked up again. On a normal restart (`systemctl restart runix@worker`) an interrupted build goes back to the queue and starts again.
- **Disk.** The last 5 inactive successful deployments per project keep their images for instant rollback (`RUNIX_KEEP_DEPLOYMENTS`). Older ones, dangling images, build cache unused for three days, leftover checkouts and orphaned containers are removed every 6 hours. Container logs rotate at 3 × 10 MB per app.
- **Traffic.** WebSockets and server-sent events work. Apps see the original `Host` and the visitor's address in `X-Forwarded-For` / `X-Real-IP`.
- **Health.** `GET /api/health` returns 200 when Postgres and Redis are reachable and 503 otherwise. Point an uptime monitor at it.

## Deploying to several servers over SSH

An admin can manage several Linux Docker hosts from **Servers**. Only the main machine runs the
dashboard, API, worker, Postgres and Redis. Each remote host runs its own apps and Caddy proxy.
Apps keep serving if the dashboard or the SSH connection goes down.

1. Install Docker Engine and its CLI on the remote machine. Choose a trusted SSH account that can
   run `docker version` without sudo. Docker access gives the account control of the host.
   From a trusted console on that machine, run `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`
   and copy the field beginning with `SHA256:`.
2. In **Servers → Add server**, enter the SSH address, user, port, fingerprint and an app domain
   such as `east.example.com`. For public HTTPS, point `*.east.example.com` to this machine
   and make TCP ports 80 and 443 available to Caddy. For a private LAN, choose HTTP, select a
   free port and configure local DNS. Both the API and worker need SSH access.
3. Click **Generate SSH key**. Append the public key as one line in that account's
   `~/.ssh/authorized_keys`. The private key stays in Runix's database. Protect that database and
   its backups like the SSH credentials themselves. **Check server** verifies the SSH host key,
   checks Docker, creates the app network and starts Caddy. After a successful check, Runix
   refreshes health, root disk usage and routes every minute.
4. Choose **New project → Deployment server**. The API accepts the same selection as `serverId`
   in `POST /projects`. A project named `shop` with slug `shop` will use `shop.east.example.com`.
   Point any custom domains to that same host. **Check server** applies domain changes immediately.

The worker prepares the checkout locally and sends the build context to Docker over SSH.
Remote static sites use a small Caddy container. Traffic goes directly to the remote proxy.
Container metrics and live logs are available from the dashboard. Request counters and latencies
come from the local proxy and are unavailable for remote sites.

Placement is fixed at creation so that rollback images stay with the project. Existing projects,
serverless apps, managed databases, private links and tunnel integrations stay local.
To remove a connected server, delete its projects first, then click **Remove**. This removes
the managed proxy, retaining its certificate and configuration volumes. Revoke the public key
in `authorized_keys` on the host.

For an end-to-end check on an HTTP-only LAN test server, set `RUNIX_TEST_API` to the API base
(for example `http://127.0.0.1:4000`), set `RUNIX_API_KEY` to an admin key and run
`node .github/e2e/servers.mjs SERVER_NAME`. The check uses tar and curl, creates a temporary
project, tests deployment failure and rollback, and deletes the project afterwards.

## Databases and backups

**Databases** in the top navigation creates PostgreSQL (16, 17, 18), MySQL 8.4, MariaDB (10.11, 11.4), Redis (7, 8) and MongoDB (7.0, 8.0) servers with one click. Each is a container from the official image with a random password, a memory limit (512 MB unless you choose otherwise) and its data in a Docker volume named after it (`runix-db-<install>-<id>-data`). Containers and volumes carry the install's ID label like everything else Runix creates, so two installs on one Docker engine keep their databases apart, and the cleanup job leaves them alone. Containers restart with Docker after a reboot. **Restart** recreates the container on the same volume: the data stays. **Delete** removes the container, the volume and the links; backup files stay where they are. An account sees and changes only its own databases; accounts that are not admins get up to 5 (`RUNIX_USER_MAX_DATABASES`) within their memory limit.

**Linking.** On a database's page, pick one of your projects and **Link**. From its next deployment the app gets the database's connection URL in an environment variable: `DATABASE_URL` for PostgreSQL, MySQL and MariaDB, `REDIS_URL` for Redis, `MONGODB_URL` for MongoDB, or a name you type (needed when a project links two databases). The project's Environment variables page lists the linked variables by name; the URL itself is never written to build logs or stored in the image. A project variable cannot use a linked name. Redeploy after linking or unlinking. Rollbacks and serverless wake-ups get the linked variables too.

**Private by default.** A database has no host port: it is reachable only on Runix's app network (`runix-apps`), under its container name, by apps on the same server. All apps share that network, so the password is what keeps another account's app out. **Make public** on the database's page publishes a host port (a free one, or one you choose from 1024 up) by recreating the container on its volume, and shows a second connection URL for use from outside; **Make private** removes it again. If the port is taken, the change is refused and the database keeps running as it was. A public port is open to anyone who can reach the machine: open it in the firewall only for the addresses that need it, and note that traffic to it is not encrypted by Runix. It needs a routable address, so it does not work through a Cloudflare Tunnel or Tailscale Funnel.

**Backups.** Add a destination at the bottom of the Databases page: a folder on the server (`data/backups` in the Runix folder, which is the `data` volume in Docker Compose; an admin can give another absolute path) or S3-compatible storage (AWS S3, Cloudflare R2, Backblaze B2, MinIO, ...: endpoint, region, bucket, optional folder, access key). **Test** writes, reads back and deletes a small file. On a database's page choose the destination, then **Back up now**, or a schedule (hourly to weekly) and how many scheduled backups to keep; older ones are deleted with their files, manual ones stay until you delete them. Backups are logical dumps taken from the running database (`pg_dump` custom format, `mysqldump`/`mariadb-dump`, `mongodump` archive, a Redis RDB snapshot), compressed, and written by the worker. The page lists every backup with its size, status and, when one fails, the reason (a rejected storage key, for example). A backup that runs longer than 6 hours is stopped (`RUNIX_BACKUP_TIMEOUT_SEC`). S3 credentials are stored in Runix's own database like other project secrets and are never shown again.

**Restore.** **Restore…** next to a backup opens a dialog that names the backup, where it is stored and the database it will overwrite: by default the one it came from, or any other database of the same engine that you own (to check a backup without touching production, create an empty database and restore into that). You type the target's name to confirm. The backup is downloaded and checked before anything is replaced, so a missing or damaged file fails without changing data; then the target's contents are replaced by the backup's. Linked apps stay linked; expect errors in them while a restore runs. Redis is restarted briefly to load the snapshot.

These backups cover the databases you create here. Runix's own database (projects, accounts, settings) is separate: see Backups under [Cloud VMs](#cloud-vms-aws-gcp-azure-digitalocean-hetzner-).

## GitHub: private repositories and push deployments

An admin opens Settings → GitHub and clicks **Create GitHub App** (optionally for an organization). GitHub shows the app it is about to create; confirm it, and Runix stores its credentials. Then each account clicks **Add GitHub account or organization**, picks the repositories Runix may read, and comes back signed in. From then on New project lists those repositories, private ones included, and every push to a project's branch deploys it: the app delivers pushes itself, so no webhook is set up per repository. Runix clones with a one-hour installation token sent as an HTTP header; it is never stored in a URL or on disk.

GitHub must reach `https://<base-domain>/webhooks/github` for pushes to arrive. An account can only use installations it proved access to by signing in with GitHub. To add or remove repositories later, use **Choose repositories** next to the account. If you installed the app on GitHub directly, **Sync from GitHub** links it.

### Pull request previews

In **Configuration → Webhooks**, turn on **Deploy pull requests** for a GitHub project. This is off by default. The API also accepts `PATCH /projects/<id>/config` with `{"previewsEnabled":true}`.

New Runix GitHub Apps request **Pull requests → Read and write** and subscribe to **Pull request** events. For an existing app, edit its **Permissions & events** on GitHub, select the same permission and event, save, and approve the permission change for the installation. The project owner needs to link that installation in Settings → GitHub. A manual repository webhook can also subscribe to **Pull requests** alongside pushes. Only GitHub App deliveries enable PR comments.

Open a PR from the same repository into the project's configured branch, or push a new commit to an open PR. Runix checks out the exact head commit and gives the PR a project such as `pr-12-weather.<base-domain>`. Long or occupied names get a hash suffix. Check the preview URL and deployment logs under Webhooks. The GitHub App posts a link once the preview is live. A failed update leaves the last successful version serving. A failed comment retries after five minutes.

Only enable this for repositories with trusted contributors. Anyone who can push a branch there can run code on this server. Runix skips forks. Preview URLs have the same visibility as regular app URLs, including for private repositories. Use wildcard DNS and keep production cookies scoped to the production host. Previews share the host and app network. Each gets separate deployment history and Compose volumes, and counts toward the account's project limit. It starts with the parent's server, mode, port, Compose service, health check and resource limits. Runix omits production variables, linked databases, custom commands and custom domains. Keep build instructions in the repository.

Closing or merging the PR, changing its target away from the tracked branch, turning previews off or deleting the parent schedules cleanup of the preview, including its volumes. Reopening the PR builds it again. Runix checks for cleanup every five seconds and retries if the server is unavailable.

### Without the GitHub App

Public repositories deploy from their URL with no setup. For push deployments without the app, in each repository's Settings → Webhooks, add `https://<base-domain>/webhooks/github`. Choose `application/json`, enter the same `GITHUB_WEBHOOK_SECRET`, enable SSL verification, and select push events. Restart the API after changing its secret. Use this instance-wide secret only with repositories administered by the trusted platform operator.

Push a commit to the configured branch. The dashboard shows the commit ID and build logs. Multiple projects can track the same repo and branch. Redelivering a GitHub delivery reuses its existing deployment per project. For a failed delivery (for example while Redis was unavailable), use GitHub's Redeliver action. Manual Deploy builds the current branch head.

To verify the VM, open the project link after a successful build, check the certificate in the browser, and check GitHub's recent deliveries for HTTP 202 on a matching push. Service logs are available with `journalctl -u runix@api -u runix@worker -u runix@proxy -u caddy`.

# Running Runix

## Local development

Use Node 24.12+ or 26, npm, Git and Docker with Compose. Run `npm ci` in the repo root, copy `.env.example` to `.env`, and set these local connection strings:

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

Use any Linux VM with systemd, the same Node/npm and Git prerequisites, Docker Engine from Docker's own repository (`curl -fsSL https://get.docker.com | sh`; it includes the BuildKit/buildx plugin that builds need, which distribution `docker.io` packages may lack), and stock Caddy 2.8+ installed as a system service. Use a stable public IP. Set A records for your base domain and its wildcard to that IP, for example `runix.example.com` and `*.runix.example.com`. Publish AAAA records only if IPv6 reaches the same VM. Allow inbound TCP 80 and 443, plus administrative SSH access. The API, proxy, database and Redis use loopback.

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

## Custom domains

A project can also be served at your own domains. In the dashboard, open the project's Configuration → Domains, add the hostname (for example `app.example.com`), then create the DNS record the page shows: an `A` (and `AAAA` if you use IPv6) record with the server's address, or, for a subdomain, a `CNAME` to `<slug>.<base-domain>`. The page shows whether the domain's DNS reaches the server yet. Caddy obtains the certificate on the first HTTPS visit, after the API confirms the domain belongs to a project. Ports 80 and 443 must be open. With Cloudflare, use "DNS only" until the certificate is issued. A hostname can belong to one project only; removing it stops serving it within a minute. Domains added by an account that is not an admin are not served until their owner proves control of the domain: the page shows a `TXT` record (`_runix.<domain>` with a `runix-verification=...` value) to create, and the domain goes live once Runix sees it. Several projects can wait on the same domain; the first to publish its record gets it. Domains added by an admin go live straight away, as do domains added before verification existed. Tick **Redirect www… here** on a domain to also answer on its `www` counterpart (or, for a `www.` domain, the bare domain) and send visitors to the domain itself with a permanent redirect that keeps the path. Create the same DNS record for that name too. The counterpart is covered by the domain's own ownership proof, and it gets its certificate once the domain is live. If the counterpart is added as a domain of its own, that domain is served instead of the redirect.

## Accounts

The first visit to the dashboard asks for the admin account and the setup key (`RUNIX_API_KEY` from `/srv/runix/.env`, also in `/root/runix-credentials.txt`), so nobody else can claim a fresh server. Projects, API keys and GitHub connections made before accounts existed move to that admin.

Each account sees and changes only its own projects, deployments, logs, domains and API keys. Admins also see Settings → Users, where they make other accounts admins and turn sign-ups on or off. Sign-ups are off by default: with them on, anyone with the link can create an account and run code on the server. Accounts that are not admins get at most 10 projects with up to 1 GB of memory and 1 CPU each (`RUNIX_USER_MAX_PROJECTS`, `RUNIX_USER_MAX_MEMORY_MB`, `RUNIX_USER_MAX_CPU`). Apps run in Docker containers with those limits, but containers share the server's kernel: give accounts only to people you would let run programs on it.

`RUNIX_API_KEY` stays a root key: it sees every project, and Caddy uses it for its certificate check. Keep it secret.

## Deploying from a computer (CLI)

Anyone with an account can deploy a folder without Git:

```sh
npm install -g https://<base-domain>/runix-cli.tgz   # needs Node.js 20+
runix login --url https://<base-domain>              # asks for email and password
cd my-project
runix deploy
```

The first `runix deploy` creates the project (named after the folder; static for a front-end build or plain HTML, server otherwise; `--mode`, `--name`, `--slug` and `--port` override that) and writes `.runix/project.json`, so later runs update the same project. In a Git checkout it uploads what Git would track, following `.gitignore`; otherwise it skips `node_modules`, `.git` and `.env*.local`. Uploads are limited to 100 MB compressed (`RUNIX_UPLOAD_MAX_MB`). The dashboard's Deploy button rebuilds the last upload. `runix --help` lists the other commands (`projects`, `logs`, `redeploy`, `rollback`, `metrics`, `link`). Custom domains work from the CLI too: `runix domains add <slug> app.example.com` (add `--www` to redirect the www address as well) prints the DNS records to create, including the `TXT` record when the domain needs ownership proof; `runix domains list <slug>` shows whether each domain is live and checks pending ones again; `runix domains remove <slug> <hostname>` removes one, and `runix domains www <slug> <hostname> on|off` turns the www redirect on or off. Reinstall the CLI from the same URL to get commands added in a newer Runix.

## Cloud VMs (AWS, GCP, Azure, DigitalOcean, Hetzner, ...)

- **Size.** 2 vCPU / 2 GB RAM runs a handful of small apps. Builds are the memory peak: on 1-2 GB VMs add swap (`sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile`, plus an `/etc/fstab` entry). Give the disk at least 30 GB: images and build cache are the main users.
- **Firewall.** Open TCP 22, 80 and 443 in the provider's firewall, not only on the VM: an AWS security group, a GCP VPC firewall rule (or the "Allow HTTP/HTTPS traffic" boxes), an Azure network security group. Keep 4000, 8080, 5432 and 6379 closed: Runix binds them to loopback.
- **Static IP.** Reserve one (AWS Elastic IP, GCP static external IP) before creating DNS records, or the address changes when the VM restarts.
- **Backups.** Everything Runix knows is in Postgres. Back it up on a schedule, for example `docker exec runix-postgres pg_dump -U runix runix | gzip > runix-$(date +%F).sql.gz`, and copy the file off the VM. Images are rebuilt from Git; static sites live in `data/static`.

## How deployments behave

- **Zero downtime.** A new version starts next to the running one and only receives traffic once it is ready: its container port accepts connections or, when a *health check path* is set (Configuration → General), that path answers 2xx/3xx. If it crashes or never becomes ready, the deployment fails, its last output is added to the build log, and the old version keeps serving. The old container then gets 10 seconds to finish in-flight requests.
- **Builds.** A repository with a `Dockerfile` is built with it. Otherwise Runix generates one for Node.js and Bun apps: it picks the Node version from `.nvmrc`, `.node-version` or `engines.node`, installs with the lockfile's package manager (`npm ci`, pnpm, Yarn, Bun) using a persistent download cache, runs the `build` script, and runs the app as an unprivileged user with `NODE_ENV=production`. Apps receive `PORT` set to the container port. Variables with public framework prefixes (`NEXT_PUBLIC_`, `VITE_`, `REACT_APP_`, ...) are also available at build time; all other variables only at runtime, so secrets are not stored in image layers.
- **Limits.** A build is stopped after 20 minutes (`RUNIX_BUILD_TIMEOUT_SEC`). Builds can be cancelled from the deployment page. When several deployments of one project are queued, only the newest is built.
- **Failures.** If the worker crashes, a build it was running is marked failed within about two minutes, and queued deployments are picked up again. On a normal restart (`systemctl restart runix@worker`) an interrupted build goes back to the queue and starts again.
- **Disk.** The last 5 inactive successful deployments per project keep their images for instant rollback (`RUNIX_KEEP_DEPLOYMENTS`). Older ones, dangling images, build cache unused for three days, leftover checkouts and orphaned containers are removed every 6 hours. Container logs rotate at 3 × 10 MB per app.
- **Traffic.** WebSockets and server-sent events work. Apps see the original `Host` and the visitor's address in `X-Forwarded-For` / `X-Real-IP`.
- **Health.** `GET /api/health` returns 200 when Postgres and Redis are reachable and 503 otherwise. Point an uptime monitor at it.

## GitHub: private repositories and push deployments

An admin opens Settings → GitHub and clicks **Create GitHub App** (optionally for an organization). GitHub shows the app it is about to create; confirm it, and Runix stores its credentials. Then each account clicks **Add GitHub account or organization**, picks the repositories Runix may read, and comes back signed in. From then on New project lists those repositories, private ones included, and every push to a project's branch deploys it: the app delivers pushes itself, so no webhook is set up per repository. Runix clones with a one-hour installation token sent as an HTTP header; it is never stored in a URL or on disk.

GitHub must reach `https://<base-domain>/webhooks/github` for pushes to arrive. An account can only use installations it proved access to by signing in with GitHub. To add or remove repositories later, use **Choose repositories** next to the account. If you installed the app on GitHub directly, **Sync from GitHub** links it.

### Without the GitHub App

Public repositories deploy from their URL with no setup. For push deployments without the app, in each repository's Settings → Webhooks, add `https://<base-domain>/webhooks/github`. Choose `application/json`, enter the same `GITHUB_WEBHOOK_SECRET`, enable SSL verification, and select push events. Restart the API after changing its secret. Use this instance-wide secret only with repositories administered by the trusted platform operator.

Push a commit to the configured branch. The dashboard shows the commit ID and build logs. Multiple projects can track the same repo and branch. Redelivering a GitHub delivery reuses its existing deployment per project. For a failed delivery (for example while Redis was unavailable), use GitHub's Redeliver action. Manual Deploy builds the current branch head.

To verify the VM, open the project link after a successful build, check the certificate in the browser, and check GitHub's recent deliveries for HTTP 202 on a matching push. Service logs are available with `journalctl -u runix@api -u runix@worker -u runix@proxy -u caddy`.

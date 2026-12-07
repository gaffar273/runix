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

## Linux VM: one-command install

On a fresh Ubuntu (22.04+) or Debian (12+) VM, point DNS at it first (see below), then run:

```sh
curl -fsSL https://raw.githubusercontent.com/gaffar273/runix/main/infra/install.sh | sudo bash -s -- --domain runix.example.com
```

The installer sets up Docker, Node.js, Caddy, Postgres and Redis, a `runix` service user, the systemd services, HTTPS, generated secrets (`/srv/runix/.env`) and a dashboard password. On VMs with less than 2.5 GB of memory it adds a 2 GB swap file (`--no-swap` skips that). At the end it prints the dashboard URL, the admin password and the API key, and saves them to `/root/runix-credentials.txt`. Run the same command again to update Runix: secrets, data and the password are kept. `--help` lists the options, such as `--branch` and `--admin-password`.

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

5. Generate the dashboard password hash interactively with `caddy hash-password`. Put `RUNIX_ADMIN_HASH` (the full hash), `RUNIX_BASE_DOMAIN` and `RUNIX_API_KEY` in a root-owned mode-600 file at `/etc/caddy/runix.env`. Set the same bootstrap key in `/srv/runix/.env`. Caddy uses the key for its loopback TLS approval check. Give the Caddy service access via `sudo systemctl edit caddy`:

```ini
[Service]
EnvironmentFile=/etc/caddy/runix.env
```

6. Allow the Caddy service to traverse the checkout path and read `apps/web/dist`. Run `sudo systemctl restart caddy`, then open the HTTPS base domain and sign in as `admin`. Caddy obtains the base certificate automatically. For project hosts, Caddy checks the slug against the API before obtaining a certificate on first access. Wildcard DNS covers newly created projects with no DNS changes per project. Certificates are issued per hostname.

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

## GitHub push deployments

In each repository's Settings → Webhooks, add `https://<base-domain>/webhooks/github`. Choose `application/json`, enter the same `GITHUB_WEBHOOK_SECRET`, enable SSL verification, and select push events. Restart the API after changing its secret. Use this instance-wide secret only with repositories administered by the trusted platform operator.

Push a commit to the configured branch. The dashboard shows the commit ID and build logs. Multiple projects can track the same repo and branch. Redelivering a GitHub delivery reuses its existing deployment per project. For a failed delivery (for example while Redis was unavailable), use GitHub's Redeliver action. Manual Deploy builds the current branch head.

To verify the VM, open the project link after a successful build, check the certificate in the browser, and check GitHub's recent deliveries for HTTP 202 on a matching push. Service logs are available with `journalctl -u runix@api -u runix@worker -u runix@proxy -u caddy`.

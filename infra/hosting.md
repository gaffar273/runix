# Running Runix

## Local development

Use Node 24.12+ or 26, npm, Git and Docker with Compose. Run `npm ci` in the repo root, copy `.env.example` to `.env`, and set these local connection strings:

```dotenv
DATABASE_URL=postgresql://runix:runix_password@127.0.0.1:5432/runix
REDIS_URL=redis://127.0.0.1:6379
RUNIX_BASE_DOMAIN=localhost
```

Generate a bootstrap key with `openssl rand -hex 32` and set `RUNIX_API_KEY` in the API environment. Use that key to sign in to the dashboard. Settings lets you create and revoke additional keys.

Run `npm run dev:infra`. On a fresh database, apply `packages/db/sql/001_init.sql`, then each SQL file in `packages/db/migrations` in filename order. For an existing install through migration 005, apply both 006 files and migrations 007 and 008. Example from PowerShell:

```powershell
Get-Content -Raw packages/db/migrations/006_github_push.sql | docker exec -i runix-postgres psql -v ON_ERROR_STOP=1 -U runix -d runix
Get-Content -Raw packages/db/migrations/006_serverless.sql | docker exec -i runix-postgres psql -v ON_ERROR_STOP=1 -U runix -d runix
Get-Content -Raw packages/db/migrations/007_api_keys.sql | docker exec -i runix-postgres psql -v ON_ERROR_STOP=1 -U runix -d runix
Get-Content -Raw packages/db/migrations/008_resource_limits.sql | docker exec -i runix-postgres psql -v ON_ERROR_STOP=1 -U runix -d runix
```

Run `npm run dev:api`, `npm run dev:worker`, `npm run dev:proxy`, and `npm run dev:web` in separate terminals. Open the URL Vite prints. Create a project with a cloneable Git URL, branch, and mode. Use Configuration to save environment variables and the server's listening port. Deploy queues a build. Select a deployment to view its logs. The live app opens at `http://<slug>.localhost:8080`.

## Linux VM

Use any Linux VM with systemd, the same Node/npm, Git and Docker prerequisites, and stock Caddy 2.8+ installed as a system service. Use a stable public IP. Set A records for your base domain and its wildcard to that IP, for example `runix.example.com` and `*.runix.example.com`. Publish AAAA records only if IPv6 reaches the same VM. Allow inbound TCP 80 and 443, plus administrative SSH access. The API, proxy, database and Redis use loopback.

1. Put the checkout at `/srv/runix`. Create a dedicated `runix` Linux user that owns the checkout and can run Docker. Install Node on its system PATH. Docker access is privileged. Use this single-operator installation for repositories you trust.
2. Create `/srv/runix/.env` owned by `runix` with mode 600. Set `RUNIX_BASE_DOMAIN` to the base hostname without a scheme or port. Set a random hexadecimal `POSTGRES_PASSWORD` before the first database startup and use it in `DATABASE_URL`. Set `REDIS_URL` as above. Generate a webhook secret with `openssl rand -hex 32` and set `GITHUB_WEBHOOK_SECRET`.
3. From the root of the checkout, run the following as `runix`. Apply the SQL commands below only for a fresh installation.

```sh
npm ci
npm run build:web
docker compose --env-file .env -f infra/docker-compose.yml up -d
until docker exec runix-postgres pg_isready -U runix; do sleep 1; done
for file in packages/db/sql/*.sql packages/db/migrations/*.sql; do
  docker exec -i runix-postgres psql -v ON_ERROR_STOP=1 -U runix -d runix < "$file" || exit 1
done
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

## GitHub push deployments

In each repository's Settings → Webhooks, add `https://<base-domain>/webhooks/github`. Choose `application/json`, enter the same `GITHUB_WEBHOOK_SECRET`, enable SSL verification, and select push events. Restart the API after changing its secret. Use this instance-wide secret only with repositories administered by the trusted platform operator.

Push a commit to the configured branch. The dashboard shows the commit ID and build logs. Multiple projects can track the same repo and branch. Redelivering a GitHub delivery reuses its existing deployment per project. For a failed delivery (for example while Redis was unavailable), use GitHub's Redeliver action. Manual Deploy builds the current branch head.

To verify the VM, open the project link after a successful build, check the certificate in the browser, and check GitHub's recent deliveries for HTTP 202 on a matching push. Service logs are available with `journalctl -u runix@api -u runix@worker -u runix@proxy -u caddy`.

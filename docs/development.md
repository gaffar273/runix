# Local development

Use Node 24.12+ or 26, npm, Git and Docker with Compose. To build repositories in languages other than Node.js (see [Builds](deploy/builds.md)), also put [Railpack](https://github.com/railwayapp/railpack/releases) 0.46.1 on the `PATH`, or point `RUNIX_RAILPACK_BIN` at the binary; without it those builds fail with a message saying so. Run `npm ci` in the repo root, copy `.env.example` to `.env`, and set these local connection strings:

```dotenv
DATABASE_URL=postgresql://runix:runix_password@127.0.0.1:5432/runix
REDIS_URL=redis://127.0.0.1:6379
RUNIX_BASE_DOMAIN=localhost
```

Generate a bootstrap key with `openssl rand -hex 32` and set `RUNIX_API_KEY` in the API environment. Create the first admin account with that key. Settings lets you create and revoke additional keys.

Run `npm run dev:infra`. The API and the worker apply database migrations themselves when they start, so a fresh or older database is brought up to date automatically. To run them by hand, use `npm run migrate`. Applied migrations are recorded in the `schema_migrations` table. Installs that applied the SQL files manually before this table existed are safe: every migration is idempotent, so the first run only adds what is missing.

Run `npm run dev:api`, `npm run dev:worker`, `npm run dev:proxy`, and `npm run dev:web` in separate terminals. Open the URL Vite prints. Create a project with a cloneable Git URL, branch, and mode. Use Configuration to save environment variables and the server's listening port. Deploy queues a build. Select a deployment to view its logs. The live app opens at `http://<slug>.localhost:8080`.

## Check the Compose launchers

With the Compose images cached locally, run `node .github/e2e/start.mjs` from the checkout. Pass an image tag as the first argument to test a version other than `latest`. Windows uses PowerShell and Git for Windows. Linux uses `sh` and PowerShell Core (`pwsh`). Use `--shell-only` where PowerShell is unavailable.

The test creates a separate Compose project with loopback ports 18981–18983. Current images exercise local signup, remote key enforcement, network reload, rollback after a Caddy outage, workload selection, restart and settings migration. It removes the test stack and its volumes on exit.

With `source` or `--current`, the test also checks cancellation and duplicate countdowns, then waits the full two minutes for an automatic pause. Run `pwsh -NoProfile -File .github/e2e/desktop.ps1` (or `powershell.exe` on Windows) to test Docker Desktop alerts with simulated status changes.

### Docker Desktop on macOS and Raspberry Pi

Run these commands from the checkout on each device, with a local Docker context and Node 24.12+ or 26. Use Docker Desktop on the Mac and a 64-bit OS with Docker Engine and Compose on the Pi. Docker Engine 28+ lets the test exercise keyless signup.

```sh
npm ci --no-audit --no-fund
npm run build --workspace @runix/cli
docker compose --env-file infra/docker/runix.env.example pull postgres redis
RUNIX_VERSION=source docker compose --env-file infra/docker/runix.env.example build api caddy
node .github/e2e/start.mjs source --shell-only --cli
```

The first line of the test reports the host platform and architecture, Pi model when available, and Docker platform and version. Keep that line and the passing results together. The `source` tag (or `--current` for a different local build tag) checks the Caddy origins with simulated provider headers. With `--cli`, the test uses a temporary CLI home to deploy a static app and reads it through Caddy before and after restart and a domain change. The Linux arm64 CI runner also exercises this path. Record Mac and Pi results only after running on those devices.

## Run the unit tests

```sh
node --import tsx --test packages/*/test/*.test.ts apps/*/test/*.test.ts
```

Set `DATABASE_URL` to a PostgreSQL server where the user may create databases. Each file creates a database of its own and drops it afterwards. Without it the tests that need PostgreSQL are skipped, and so are the network tests when Docker is not running. Your `.env` is not read.

## Check v5 project features

Run `npm run build`, then `node .github/e2e/previews.mjs`. The test starts isolated PostgreSQL, Redis, API, worker and proxy processes. It checks signed GitHub pushes, subfolder deployments, CLI profiles, variable import, team permissions and quick-link restarts. Network-disabled containers simulate Cloudflare and Tailscale. The tests cover named tunnel token replacement, Funnel routing and cleanup without publishing an app.

## Verify public hostnames

Use a test app with distinctive public text in the HTML at `/`. Configure the [named tunnel](start/cloudflare.md) or [Funnel](start/funnel.md) through the dashboard. Use the updated Caddy configuration and CLI. With the intended admin [profile](deploy/cli.md) selected, run the matching check from another network, outside the tailnet.

```sh
runix verify cloudflare store "Store test page"
runix verify funnel store "Store test page"
```

The CLI checks for a deployed local project and a connected named tunnel or matching Funnel node. It derives the hostnames from Runix and compares public responses against the selected API process. It sends the profile key only to the configured API. It never creates a publication or changes provider settings.

If the dashboard is private, run the CLI on the host and check the public side separately from another network with Node 24.12+ or 26 and this checkout. Substitute the actual addresses and public text. These probes need no login.

```sh
node .github/e2e/reachability.mjs cloudflare https://store.example.com "Store test page" https://example.com
node .github/e2e/reachability.mjs funnel https://store.example.ts.net "Store test page"
```

Both checks require valid HTTPS, a direct HTTP 200 response containing the expected text and a Runix instance response from the tunnel origin on 8081. Caddy marks that response with `X-Runix-Ingress` when it sees Cloudflare's `Cf-Ray` or [Tailscale's public Funnel header](https://github.com/tailscale/tailscale/blob/v1.90.9/ipn/ipnlocal/serve.go#L825-L839). A private tailnet response alone fails this check. For Cloudflare both hostnames must reach the same Runix process and the dashboard health check must pass. Headers are diagnostic hints only. Confirm the named connector or device in the provider console as well.

[Runix guides](../README.md)

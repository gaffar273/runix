# Runix v5 features

Goal: make Runix **easy**. v4 proved that everything works: a laptop hosted a real Next.js site
(websiteM), reachable over HTTPS from a phone on another network. Getting there took too many
manual steps: shell environment variables, `docker compose exec` for the setup key, a second CLI
home folder, a hand-run `cloudflared` container. v5 removes those steps and documents the system.

Status: ⬜ not started · 🟨 in progress · ✅ done

| # | Feature | Status |
|---|---------|--------|
| 1 | Documentation and architecture | ✅ |
| 2 | One-command start on a laptop or VPS | ✅ |
| 3 | First-run setup in the browser (no setup key hunting) | ✅ |
| 4 | Public link without a domain (built-in quick tunnel) | ✅ |
| 5 | CLI profiles for several servers | ✅ |
| 6 | Environment variables from `.env` files | ✅ |
| 7 | Root directory: deploy services from a monorepo subfolder | ✅ |
| 8 | Smaller images (Next.js standalone and others) | ✅ |
| 9 | Finish v4's untested paths | 🟨 |
| 10 | Laptop hosting quality of life | ✅ Automatic countdown through Runix and Windows alerts for direct pauses |
| 11 | Hardening: fairer builds, isolated owners, encrypted secrets, account recovery | 🟨 |

---

## Verification on 2026-12-12

- Both [launchers](docs/compose.md) passed isolated Docker Desktop checks for setup, migration, restart,
  network reload, rollback and reset. Stop and start preserved an inactive app and left another
  installation's test container running. Chrome passed keyless local signup, the wizard, network edits
  and loss of connectivity followed by recovery. A forged local header and cross-origin signup were rejected.
- The [project tests](docs/development.md) cover Git and upload roots, profile migration, variable
  imports, team permissions and network-disabled fixtures for quick links, named tunnel rotation and Funnel routing. The new quick-link controls
  still need a live Cloudflare smoke test. No user project was published during these checks.
- The bitAi backend built in Docker with its tsx start dependency intact. The CA-Portal frontend
  compiled with warnings locally and produced `build/index.html` in Docker after an npm connection
  reset and a retry using `--prefer-offline` in the test copy. Neither sample used production credentials.
  The websiteM standalone image served the home page and a CSS asset on a custom port.
- Windows monitoring and keep-awake modes ran with a test status receiver. No physical sleep,
  Docker Desktop restart, live named tunnel, tailnet, Mac or Raspberry Pi test was performed.
- The isolated Windows Docker Desktop test deployed a static app with the CLI and checked it through
  Caddy after a restart and domain change. It checked both tunnel origins using simulated headers.
  The network-disabled Funnel fixture also covered missing HTTPS or Funnel permissions and recovery.
- Edge showed the two-minute pause countdown across dashboard pages and cleared it on cancellation.
  API checks covered automatic expiry, access by signed-in users and admin-only controls.
- The Compose pause test cancelled one countdown, rejected a duplicate and waited the full two minutes
  before stopping an isolated installation. Its app came back on start. The Windows watcher detected
  a real container pause and recovery. Whole-Desktop pause and recovery used simulated status responses.
- The GCP VPS at `runix.agslabs.tech` was running commit `73ffa35` in public mode. Its public
  API and local API returned the same instance ID. Both `website` and `weather` returned HTTP 200
  over public HTTPS with identical page content to their internal Caddy routes on 8081.
  Dashboard health passed on both 8081 and 8082. Neither tunnel provider was configured.
  This check made no deployment or routing changes.

## What happened on 2026-12-12 (the starting point for v5)

- The Compose stack ran from the published images (`runix` 754 MB, `runix-caddy` 92.5 MB) on Docker
  Desktop, Windows 11, in LAN mode with `192-168-170-71.sslip.io`.
- `runix deploy` in `C:\app\websiteM` (Next.js 16, no Dockerfile) detected Node 24/npm and
  built the app in about 3 minutes. It was live at `http://websitem.192-168-170-71.sslip.io`.
- A real Cloudflare named tunnel token was saved through `PUT /admin/tunnel`, and Runix reported
  `connected`. Public hostnames were not added because there was no domain.
- A quick tunnel (`cloudflared --url http://caddy:8081 --http-host-header websitem.<base>`) gave
  `https://….trycloudflare.com`. It opened on a phone on another network.

Friction seen, which the items below fix:
1. The repo's `.env` belongs to the dev setup, so Compose mode and domain had to be passed as shell
   variables on every `docker compose up`.
2. The setup key came from `docker compose exec api setup-key`.
3. The CLI keeps one login in `~/.runix/config.json`. Logging in to the laptop would have replaced
   the VPS login.
4. `.env.local` is (rightly) not uploaded, so the contact form had no mail settings, and there is no quick way to
   import them.
5. Without a domain, a public HTTPS link needed a hand-run `cloudflared` container.
6. The websiteM image is 993 MB.
7. Repos with several services in subfolders (`CA-Portal`, `bitAi`) cannot be deployed from Git.
8. The tunnel token was pasted into a chat. Docs and UI should steer secrets to the dashboard only.

## 1. Documentation and architecture

- [x] [Architecture](docs/architecture.md) covers the components (API, worker, proxy, Caddy, Postgres, Redis,
      cloudflared/Tailscale nodes), how a request reaches an app, and how a deployment flows from
      upload or push to build, start, health check and traffic switch. Diagrams included.
- [x] Getting started by scenario, each a short page with copy-paste steps:
      laptop (LAN), laptop with a public link (no domain), laptop with own domain (Cloudflare),
      VPS with a domain, VPS plus extra servers over SSH.
- [x] Deployment guides for Node/Next.js, static sites, Python and Docker Compose stacks.
- [x] [Monorepo guide](docs/deploy/monorepo.md).
- [x] [Concepts](docs/concepts.md) covers modes, base and custom domains, projects and servers.
- [x] [Troubleshooting](docs/troubleshooting.md) covers build failures, DNS, tunnels and ports 80/443.
- [x] Split `infra/hosting.md` into these pages. Keep a short [README](README.md) that links to them.

## 2. One-command start

- [x] [Compose settings](docs/compose.md) in `runix.env` survive restarts independently of the dev `.env`.
- [x] One command per OS that starts or updates Runix and prints the dashboard URL
      (`install.ps1` / `install.sh` for Compose, not only for the WSL host install).
- [x] Change mode and base domain from the dashboard (Settings → Network) instead of env variables.
- [x] `stop` / `start` / `status` commands that cover the stack, app containers and tunnels together.

## 3. First-run setup in the browser

- [x] On a fresh Compose install, localhost opens the [host-only dashboard](docs/compose.md#first-admin)
      for first signup without a key on Docker Engine 28+. Remote devices and older engines need the key.
- [x] The setup key printed with a clear "copy this" line by the start command.
- [x] After setup, a short wizard: how visitors reach this machine (LAN / public link / domain).

## 4. Public link without a domain

- [x] "Get a public link" button per project. Runix runs a Cloudflare quick tunnel to Caddy with
      the project's host header, and shows the `trycloudflare.com` URL and its status.
- [x] The link survives redeploys. After a restart the new URL appears in the dashboard and CLI.
- [x] `runix share <slug>` in the CLI.
- [x] Clear labels: temporary URL, not for production, use Tailscale Funnel or a domain for a
      stable one.

## 5. CLI profiles

- [x] `runix login` stores several servers (`--profile laptop`, `--profile vps`); `runix use <profile>`.
- [x] `.runix/project.json` remembers its server, so `runix deploy` in a folder goes to the right one.
- [x] Add `.runix/` to `.gitignore` automatically on the first deploy (asks first).

## 6. Environment variables from `.env` files

- [x] `runix env push [file]`: upload variables from `.env.local` / `.env.production` after showing
      the names (never the values) and asking.
- [x] `runix env list/set/unset`.
- [x] Dashboard: paste a whole `.env` block into Configuration → Variables.
- [x] Warn after a deploy when the project has a `.env.example` with names that are not set.

## 7. Root directory (monorepos)

- [x] Per-project root directory (`apps/api`, `backend`, ...) for Git and upload builds.
- [x] Push deploys rebuild only the projects whose root directory changed (optional watch paths).
- [x] `runix deploy` from a subfolder of a Git repo sets the root directory itself.
- [x] Test with `C:\app\CA-Portal` and `C:\app\bitAi`.

## 8. Smaller images

- [x] Next.js: use `output: "standalone"` when the app allows it, or copy only what `next start` needs.
- [x] Prune dev dependencies in generated Node images.
- [x] Show image size in the deployment log and dashboard.
- [x] Target: websiteM under 300 MB (267 MB, down from 993 MB).

## 9. Finish v4's untested paths

- [x] Offline connector tests and [public HTTPS checks](docs/development.md#verify-public-hostnames).
      `runix verify cloudflare` and `runix verify funnel` check the connector, ingress, server and app.
- [x] [Mac and Pi test procedure](docs/development.md#docker-desktop-on-macos-and-raspberry-pi)
      with host identification, CLI deployment, Caddy routing and restart checks in arm64 CI.
- [x] Direct public HTTPS and both internal Caddy origins on the GCP VPS (2026-12-12).
- [ ] Cloudflare named tunnel with a real domain and public hostnames (token flow already works).
- [ ] Tailscale Funnel with a real tailnet and auth key.
- [ ] Docker Desktop on macOS; a real Raspberry Pi.
- [x] A device on another network reaching a laptop-hosted app over HTTPS (quick tunnel, 2026-12-12).

## 10. Laptop hosting quality of life

- [x] Windows idle sleep warning and keep-awake option with [the PowerShell launcher](docs/compose.md).
- [x] Warn on a lost dashboard connection, retry and recover automatically. The Windows power helper
      continues monitoring across a temporary Docker outage.
- [x] **Settings → Hosting status → Warn before pause** announces a planned Docker Desktop
      pause to signed-in users for two minutes. Admins can cancel it. It never pauses Docker itself.
- [x] [Automatic pause warnings](docs/compose.md#automatic-pause-warnings). `runix pause` warns users
      for two minutes before stopping local hosting. An admin can cancel the pause in Hosting status.
- [x] Windows sends a notification when it detects a Docker Desktop pause or recovery. A direct
      click in Docker Desktop has no advance signal. Use `runix pause` for advance notice.
- [x] Start the stack and tunnels when Docker Desktop starts (and document Docker's autostart).
- [x] Rotate a tunnel token from the dashboard, with a note to refresh it in Cloudflare if exposed.
- [x] Simple status page: which apps are up, which public links and tunnels are active.

## 11. Hardening

- [x] The proxy ends a request when an app dies while answering, instead of leaving it open.
- [x] Sign-in limits count per visitor and account, so nobody can lock the owner out. Answers take the
      same time whether or not the email has an account.
- [x] Warm serverless requests skip Docker and Postgres.
- [x] Static files are streamed, with range requests (video seeking) and more file types.
- [x] [Output folder](docs/deploy/static.md) setting for static sites.
- [x] Delete a project or [SSH server](docs/start/ssh.md) when the server is gone.
- [x] [Several builds at once](docs/deploy/builds.md), with CPU and memory limits for all of them together.
- [x] [Secrets encrypted](docs/architecture.md#secrets) in the database, with the key kept outside it.
- [x] [Reset codes, account deletion with transfer, expiring CLI logins](docs/accounts.md).
- [x] [A network per team or account](docs/architecture.md#networks), so apps of others are out of reach.
- [ ] Run the changed [e2e workflow](.github/workflows/e2e.yml) on GitHub (VM installer, arm64, SSH server).

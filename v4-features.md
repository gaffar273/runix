# Runix v4 features

Goal: a self-hosted platform like Coolify. Users install Runix on any machine they own (a VPS,
a home server, a laptop, Linux or Windows) and deploy their apps there, with no cloud service in between.

Status: ⬜ not started · 🟨 in progress · ✅ done

| # | Feature | Status |
|---|---------|--------|
| 0 | Auto-detect plain static sites | ✅ |
| 1 | Custom domains | ✅ |
| 2 | Windows support | ✅ |
| 3 | Run on any device: Docker Compose install, LAN mode, tunnels | 🟨 |
| 4 | Auto-detect other languages (Python, Go, PHP, ...) | ✅ |
| 5 | One-click databases and backups | ✅ |
| 6 | Several servers from one dashboard (SSH) | ✅ |
| 7 | Docker Compose apps and one-click apps | ✅ |
| 8 | Preview deployments for pull requests | ✅ |
| 9 | Teams and roles | ✅ |

---

## 0. Auto-detect plain static sites ✅

A repository with no Dockerfile and no package.json, but with an `index.html` at the root or in
`dist`, `build`, `out` or `public`, is switched to static mode and published without a build.

- [x] `isPlainStaticSite()` in `apps/worker/src/static.ts`
- [x] Worker switches the project to static mode and says so in the build log
- [x] Commit, and update the VPS (commit `f184dab`; deployed)

## 1. Custom domains ✅

Serve a project at the user's own domain (`weather.example.com`), not only at `<slug>.<base domain>`.

- [x] `domains` table: hostname (unique) → project (`packages/db/migrations/013_custom_domains.sql`)
- [x] API: add, list, remove domains for a project (`apps/api/src/domains.ts`)
- [x] Proxy: route hostnames outside the base domain through the `domains` table (cached 60 s in Redis)
- [x] `/internal/tls`: approve registered domains, so Caddy gets their certificates
- [x] Caddy: HTTP → HTTPS redirect for custom domains too
- [x] Dashboard Domains page: add and remove domains, the DNS records to create (A/AAAA to the server,
      or CNAME to the app URL), and whether DNS points to the server yet
- [x] Docs in `infra/hosting.md`
- [x] Tested locally: API validation, TLS approval, proxy routing, removal, DNS status
- [x] Test on the VPS with a real domain (2026-12-09, runix.agslabs.tech): `runix-demo.agslabs.tech`
      added to `weather` from the CLI as an admin went live at once; Let's Encrypt issued certificates
      for it and for `www.runix-demo.agslabs.tech`; HTTP → HTTPS and www → domain both answer 308
      with path and query kept; the page matches `weather.runix.agslabs.tech`. The dashboard showed
      "points here" for both names.
- [x] Tested TXT ownership on the VPS on 2026-12-09. A non-admin account added
      `runix-verify.agslabs.tech` to its `v4-domain-check` project. The domain stayed pending
      with an incorrect TXT value. After the corrected record propagated, Runix marked it verified.
      The custom HTTPS URL and the project's default URL both returned HTTP 200 with identical test pages.
- [x] Prove domain ownership (TXT record) before a domain goes live: with accounts, one user could
      otherwise claim a domain that another user owns. Accounts that are not admins publish
      `_runix.<domain>` TXT `runix-verification=<token>`; admins' domains go live straight away.
      Several projects can wait on one hostname and the first to verify gets it
      (`015_domain_verification.sql`). Tested locally against a scratch database and on the VPS.
- [x] Redirect `www.` to the main domain (optional per domain): a checkbox per domain makes Runix
      also answer on its www/apex counterpart (`www.example.com` ↔ `example.com`) with a 308 to the
      domain, keeping path, query and scheme. The proxy does the redirect, so it also works behind a
      tunnel (item 3). The counterpart gets a certificate only once the main domain is verified, and a
      counterpart served as a domain of its own wins (`016_domain_www_redirect.sql`). Tested locally
      against a scratch database: TLS approval, redirects, toggling, conflicts, pending domains and
      other accounts being refused. Rechecked the live www hostname on 2026-12-09: HTTP redirected to
      HTTPS, then HTTPS redirected to the main domain. Both responses were 308 and preserved the path and query.
- [x] Domains in the CLI: `runix domains list/add/remove <slug> ...`, plus `runix domains www <slug>
      <hostname> on|off` for the redirect. `add` and `list` print the TXT record a pending domain needs and
      the A/AAAA/CNAME records for the server. Tested against a scratch API, including another account
      being refused and error messages.

## 2. Windows support ✅

Run Runix on a Windows 10/11 machine, both for development and as the host for the user's apps.

- [x] Use WSL2 with systemd and Docker Engine inside Ubuntu or Debian
- [x] PowerShell installer (`infra/install.ps1`): checks the distribution and invokes `install.sh`
      to configure secrets, start Runix, and print the dashboard URL and account setup key
- [x] Add Windows boot task registration (`infra/enable-startup.ps1`)
- [x] Verify a cold start of the WSL2 host: the API, HTTPS dashboard and deployed app recover.
      The Windows boot task was dry-run only; a full PC reboot was excluded from the test.
- [x] Check command and path handling, including a Git checkout with spaces, upload archives,
      Docker build directories and static files served by the proxy
- [x] Verify Linux container image builds using the WSL2 Docker Engine
- [x] Docs: Windows section in `infra/hosting.md`
- [x] Test the full flow on Windows: install on Debian WSL2, create a project, deploy two releases,
      stream logs, roll back and verify the live response. Also tested with Windows-native dev services.

## 3. Run on any device 🟨

Make Runix work on a laptop, home server or Raspberry Pi, not only on a VPS with a public IP.
`RUNIX_MODE` (installer `--mode`) picks how visitors reach the machine: `public` (HTTPS
certificates), `lan` (plain HTTP) or `tunnel` (Cloudflare Tunnel). Docs: "Run anywhere" in
`infra/hosting.md`.

- [x] Docker Compose package (`compose.yaml`, `Dockerfile`): init (generates secrets, prints the
      setup key), Postgres, Redis, API, worker, proxy and Caddy in one `docker compose up -d --build`.
      Runix in Docker reaches app containers by name on `runix-apps` (`RUNIX_APP_NETWORK=direct`)
      instead of their loopback ports. Tested on Docker Engine in WSL2: static site from Git, Node
      server uploaded with the CLI, WebSockets, serverless wake-up, rollback, changing mode and domain.
      Docker Desktop on Windows 11 (engine 29.10, amd64), 2026-12-09: the same checks pass in LAN mode
      (`<ip-with-dashes>.sslip.io` and the bare IP, port 80); a sleeping app woke in about 2 s.
      Opened from the same Windows machine only, not yet from a second device on the network.
      Not yet tried on Docker Desktop for macOS.
- [x] Several Runix installs on one Docker engine (a dev setup plus the Compose stack, say): each
      install has a permanent ID (`settings.instance`, migration-free via `loadInstanceId`); every
      container and image it creates carries `runix.instance=<id>`, and the janitor removes orphans
      and prunes images only with its own label. Build cache prune stays engine-wide (no labels).
      Containers from before the label are never treated as orphans. Tested on Docker Desktop with
      the Compose stack next to a dev setup: the dev app containers survived the janitor.
      Still shared: the `runix-cloudflared` name, so only one install can run a Cloudflare Tunnel.
- [x] LAN mode: plain HTTP (`infra/Caddyfile.http`); a bare IP opens the dashboard; apps at
      `http://<slug>.<ip-with-dashes>.sslip.io`, which every device resolves without DNS setup
      (instead of `<slug>.local`: mDNS names per app need host networking and do not work from
      Docker). Installer `--mode lan` picks the domain itself. Tested from Windows against the WSL host.
- [x] Tunnel mode, Cloudflare: the admin pastes a tunnel token in Settings → Cloudflare Tunnel;
      Runix runs `cloudflared` (`runix-cloudflared`), shows its status and the public hostnames to
      add, and restarts it with the API. Caddy serves every mode's tunnel origin on port 8081 and
      trusts `X-Forwarded-Proto` only there. Tested with Cloudflare quick tunnels (Compose and host
      install): apps answer through Cloudflare with `https`; the token API with real-format tokens.
- [ ] Test the dashboard flow with a real named tunnel and token. The VPS reported no configured
      Cloudflare tunnel on 2026-12-09.
- [x] Tailscale Funnel as a second tunnel option (2026-12-09). Funnel serves one name per device
      (`<device>.<tailnet>.ts.net`, no wildcards, no custom domains), so Runix runs one
      `tailscale/tailscale` node per published app, plus one for the dashboard if wanted. Admin pastes a
      reusable tagged auth key in Settings → Tailscale Funnel and picks what to publish (`funnels`
      table, `apps/api/src/funnel.ts`). Nodes forward to Caddy: apps to 8081 (the proxy maps the
      node's DNS name, read from `tailscale status`, to the project), the dashboard to a new
      dashboard-only origin on 8082. Reconciled every minute; deleting a project logs its node out.
      Tested on Docker Desktop with fake keys: node start, serve config, status message from
      Tailscale ("invalid key"), key replacement, removal, project delete, routing by `.ts.net` Host.
- [ ] Test Funnel with a real tailnet and auth key (needs a Tailscale account): joining, the
      reported DNS name, the funnel/https capability checks, and a public request end to end.
      The VPS reported no configured Tailscale key and zero Funnel nodes on 2026-12-09.
- [x] Custom domains through the tunnel (with item 1): the Domains page shows the proxied CNAME to
      `<tunnel id>.cfargotunnel.com`; the domain check asks the domain itself
      (`/.well-known/runix-instance`) because DNS gives Cloudflare's addresses. Tested end to end
      through a quick tunnel.
- [x] ARM64 support: CI builds and publishes `ghcr.io/gaffar273/runix` and `runix-caddy` for
      linux/amd64 and linux/arm64 on every push to `main`; the installer already accepted aarch64.
      arm64 images built and started under QEMU. Not yet run on a real Raspberry Pi.

## 4. Auto-detect other languages ✅

Deploy Python, Go, PHP, Ruby, Java, ... repositories with no Dockerfile.

- [x] Choose the builder: **Railpack** (0.46.1, pinned in `Dockerfile` and `infra/install.sh`), not
      Nixpacks. Railpack is the maintained one (released 2026-12-09; Nixpacks' last release is
      v1.41.0 from 2025-10-24 and it is in maintenance mode). It fits the worker as it is: `railpack
      prepare` writes a build plan and the worker's existing `docker build` runs it through Railpack's
      BuildKit frontend image, so there is no second build daemon, only one static binary (amd64 and
      arm64). It covers Python, Go, PHP, Ruby and Java, and takes project variables as BuildKit
      secrets, which matches Runix's rule that secrets stay out of image layers.
- [x] Use it when there is no Dockerfile and no package.json (`apps/worker/src/railpack.ts`,
      `buildImage()` in `apps/worker/src/docker.ts`). The Dockerfile, Node.js and plain-static paths
      are unchanged; a plain-static check now also steps aside when a language's project file is
      present, and the CLI picks server mode for those folders.
- [x] Show the detected language, versions and the install, build and start commands in the build
      log, each marked `[detected]` or `[project setting]`. When nothing is recognised, or no start
      command is found, the deployment fails with what to add or configure.
- [x] Per-project overrides: install, build and start commands (Configuration → General;
      `projects.install_command/build_command/start_command`, migration `018`). Each applies on its
      own. Runix applies them to Railpack's plan itself rather than through Railpack's flags: its
      install override dropped the language's setup (an overridden `pip install` built an image
      without the virtualenv on `PATH`), and patching the plan keeps the detected defaults visible
      as placeholders in the dashboard. A repository's own Dockerfile ignores them and says so.
- [x] Docs: Builds, Other languages and Build and start commands in `infra/hosting.md`
- [x] Tested locally (2026-12-11, amd64, `runix deploy` against a local stack): minimal Python
      (Flask), Go, PHP, Ruby (Rack) and Java (Maven) apps build and answer through the proxy;
      Node.js, a repository Dockerfile, plain static files and a Node static build still work; a PHP
      folder with an `index.html` stays an app. Overrides: start only, install only, build only, all
      three, and cleared again on Python; install on Go, Ruby, Java and PHP; start and install on
      Node.js; build on a static build; a start command set in the dashboard and deployed from
      there. An unrecognised folder and a Python folder with no start command fail with the hint.
- [x] `infra/install.sh` on fresh VMs, amd64 and arm64 (2026-12-11, `.github/workflows/e2e.yml` on
      GitHub-hosted Ubuntu 24.04 runners, LAN mode): Node.js, Railpack and Caddy installed, then a
      Python app deployed with the CLI was built by Railpack and answered through the proxy with
      the machine's own architecture. Found and fixed two bugs on the way:
      - The installer ran `git clone` as the `runix` user in the caller's folder, which that user
        may not enter (`/root`, or a home folder with mode 750 as on Ubuntu 24.04): it now runs from `/`.
      - Railpack's frontend needs BuildKit merge operations, which Docker's own builder allows only
        with the containerd image store (default from Docker 29 and in Docker Desktop, where it was
        tested). On Docker 28, or an engine upgraded from an older one, every Railpack build failed.
        The worker now builds on a `docker-container` builder (`runix-railpack`) there and loads the
        image; the janitor prunes its cache.
- [x] arm64 under Docker Compose (same workflow, `ubuntu-24.04-arm`): the Runix image built for
      arm64 builds and serves the Python app.
- [x] Reran the workflow against the published images once the fixes were on `main` (2026-12-11,
      run 48812311564, `image_tag=latest`): the published arm64 and amd64 images built the Python
      app on Docker 28 through the `runix-railpack` builder, and the databases checks passed again.

## 5. One-click databases and backups ✅

- [x] Create PostgreSQL, MySQL, MariaDB, Redis and MongoDB as managed containers with persistent
      volumes (Databases in the sidebar; `packages/db/src/databases.ts`, `apps/api/src/databases.ts`,
      migration `019`). Containers and volumes carry the install label and `runix.system=database`;
      each account sees only its own, with a limit for accounts that are not admins.
- [x] Link a database to a project: the connection URL goes into the project's environment under
      `DATABASE_URL` / `REDIS_URL` / `MONGODB_URL` or a chosen name, for deployments, rollbacks and
      serverless wake-ups. The dashboard shows which variable the app reads. The URL is never
      logged; only your own projects can be linked.
- [x] Private by default (no host port). The owner turns a public port on and off; the container is
      recreated on its volume, and a port that is taken leaves the database running as before.
- [x] Backups to a local folder or S3-compatible storage (`apps/worker/src/backups.ts`,
      `packages/db/src/backup-storage.ts`, own SigV4 client in `packages/shared/src/s3.ts`): manual
      and scheduled, with a number of scheduled backups to keep. Status, size and failure reasons
      are on the database's page.
- [x] Restore from either destination, into the database a backup came from or another of the same
      engine. The dialog names the target, and the target's name must be typed to confirm.
- [x] Docs: Databases and backups in `infra/hosting.md`
- [x] Tested locally (2026-12-11): for each of the five engines, an app linked to the database wrote
      two records, the container was recreated on its volume and the records were still there; a
      backup to a local folder and one to S3 storage (Versity Gateway, which checks SigV4
      signatures) were each restored after adding a record, and the data matched the backup; a
      backup restored into a second database of the same engine; a truncated backup file failed
      without changing data; deleting a database removed its container, volume and links. The
      other selectable versions (PostgreSQL 16 and 18, MariaDB 10.11, Redis 8, MongoDB 7.0) kept
      data across recreation. Also: a second account gets 404 on another account's databases,
      projects and backups; passwords appear in no build log, image or service log; a failed S3
      upload shows its reason; retention kept the newest two of three scheduled backups; the public
      port (automatic, chosen, taken, off again); create, link, public port, backup and restore
      through the dashboard.
- [x] Local S3 simulation accepted for provider coverage. Rechecked on 2026-12-12 with a fresh
      SeaweedFS bucket and PostgreSQL 16. Backed up 42 rows, deleted 41 and restored all 42,
      then repeated with a local folder. Deleted both backups. AWS S3, R2 and B2 remain untested.
- [x] Databases under the Docker Compose stack, amd64 and arm64 (2026-12-11, `.github/workflows/e2e.yml`):
      for each of the five engines, rows survived the container being recreated; a backup to a local
      folder and one to SeaweedFS S3 were each restored and the data matched; PostgreSQL linked to a
      Python app as `DATABASE_URL`, and the app's writes were in the database.
- [x] A schedule fired on its own clock (same workflow, amd64 and arm64): an hourly PostgreSQL
      schedule set at 13:35 UTC queued its backup at 14:35, within 5 seconds of being due; it
      succeeded and the next one was set an hour later.

## 6. Several servers from one dashboard ✅

- [x] Admins add a Linux server in Servers. Runix generates an Ed25519 key, verifies the pinned
      SSH host fingerprint and checks Docker access (migration 020).
- [x] Choose the deployment server when creating a project. Existing projects stay local.
- [x] Docker over SSH for builds, server apps, static sites, readiness checks, runtime logs,
      container metrics, rollback and cleanup. Serverless, private database links and tunnels
      still use the local server.
- [x] Per-server Caddy with automatic HTTPS, persistent certificate storage, verified custom
      domains and www redirects. HTTP-only LAN mode supports a chosen port.
- [x] Server health, Docker version, free and total root disk space, and last check in the dashboard.
- [x] Tested locally on 2026-12-12 against a separate WSL2 Linux Docker engine over SSH. Checked
      fingerprint rejection, admin restrictions, dashboard project creation, two releases and
      rollback for both a Node app and a static site, a crashing release, logs and stats.
      Verified HTTPS with Caddy's local CA and a www redirect. Public ACME issuance on a remote
      host was not tested. Repeatable LAN check in `.github/e2e/servers.mjs`.

## 7. Docker Compose apps and one-click apps ✅

- [x] Deploy a Git repository or CLI upload as one Docker Compose project (migration 021).
      Choose a public service and port or let Runix detect them. Other services stay on the
      project's private network. Runtime Logs has a service picker.
- [x] One-click WordPress with MariaDB, n8n, Plausible Analytics with PostgreSQL and ClickHouse,
      and Uptime Kuma. Each project keeps its own credentials and named volumes across deployments.
- [x] Stateful redeploys stop the old stack before starting the next one. The local proxy holds
      requests during the switch. On SSH servers Caddy retries the stable network alias. Failed
      starts and interrupted workers restore the previous containers. Deleting a project removes its volumes.
      Supported Compose options and limitations are in `infra/hosting.md`.
- [x] Tested on Docker Desktop (Linux amd64, 2026-12-12) with native Windows services and the
      packaged Runix image. All four setup pages returned HTTP 200 through the proxy. Checked
      local Git, CLI upload, dashboard WordPress deployment and private Redis logs, persistence,
      startup failure, worker interruption and cleanup. Repeatable checks in `.github/e2e/compose.mjs`
      and `apps/worker/test/compose.test.ts`.
- [x] Tested a two-service stack during a successful stateful redeploy and a crashing release
      on 2026-12-12. A separate WSL2 Docker engine over SSH with Caddy on HTTP served 145 checks
      without errors. Emulated ARM64 Runix API, proxy, worker and both app services on Docker Desktop
      served 233 checks without errors. The slowest requests took 8.5 s and 48.6 s respectively.
      The source-image CI job includes this test on amd64 and ARM64 runners. Physical ARM64 hardware
      and public SSH hosts were not used for these local tests.

## 8. Preview deployments for pull requests ✅

- [x] Enable previews in Configuration → Webhooks. Same-repository PRs targeting the tracked
      branch deploy the exact head commit to `pr-12-<slug>.<base domain>`. New commits update
      the same preview. Production variables, database links and command overrides stay separate.
- [x] The GitHub App comments with the live URL. Closing, merging, retargeting away from the
      branch, disabling previews or deleting the parent removes the preview and its volumes.
      Existing GitHub Apps need the Pull request event and write permission for PRs.
      Setup and limitations are in `infra/hosting.md` (migration 022).
- [x] Tested locally on 2026-12-12 with signed webhooks, local Git, a static site, Postgres,
      Redis, API, worker and proxy. Verified duplicate and delayed events, fork and branch
      filtering, a failed update, isolation, close, reopen, collisions and cleanup.
      `.github/e2e/previews.mjs` simulates GitHub tokens and comments. No live PR was used.

## 9. Teams and roles ✅

- [x] User accounts instead of one admin password and API keys (commit `1bcfa23`)
- [x] Team owners manage admins and team settings. Admins manage projects, developers and
      viewers. Developers can deploy, roll back, cancel builds and read logs. Viewers see
      deployment status and metrics. Membership applies to sessions and API keys (migration 023).
- [x] Create personal or team projects and move existing projects with their PR previews.
      Existing projects stay personal until shared. Team roles are separate from server privileges.
      See the team permissions table in `infra/hosting.md`.
- [x] Dashboard with workspace switcher, project search, grid and list layouts, deployment history,
      team membership and project controls, dark and light themes and mobile navigation.
- [x] Tested locally on 2026-12-12 using five accounts, including a server admin outside the team.
      Checked membership changes, role limits, project moves and PR preview access in
      `.github/e2e/teams.mjs` and `.github/e2e/previews.mjs`. Checked Chrome desktop and mobile
      layouts, adding a member, changing roles, workspace switching and the viewer experience.

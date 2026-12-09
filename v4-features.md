# Runix v4 features

Goal: a self-hosted platform like Coolify. Users install Runix on any machine they own (a VPS,
a home server, a laptop, Linux or Windows) and deploy their apps there, with no cloud service in between.

Status: ⬜ not started · 🟨 in progress · ✅ done

| # | Feature | Status |
|---|---------|--------|
| 0 | Auto-detect plain static sites | ✅ |
| 1 | Custom domains | 🟨 |
| 2 | Windows support | ✅ |
| 3 | Run on any device: Docker Compose install, LAN mode, tunnels | 🟨 |
| 4 | Auto-detect other languages (Python, Go, PHP, ...) | ⬜ |
| 5 | One-click databases and backups | ⬜ |
| 6 | Several servers from one dashboard (SSH) | ⬜ |
| 7 | Docker Compose apps and one-click apps | ⬜ |
| 8 | Preview deployments for pull requests | ⬜ |
| 9 | Teams and roles | ⬜ |

---

## 0. Auto-detect plain static sites ✅

A repository with no Dockerfile and no package.json, but with an `index.html` at the root or in
`dist`, `build`, `out` or `public`, is switched to static mode and published without a build.

- [x] `isPlainStaticSite()` in `apps/worker/src/static.ts`
- [x] Worker switches the project to static mode and says so in the build log
- [x] Commit, and update the VPS (commit `f184dab`; deployed)

## 1. Custom domains 🟨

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
- [ ] TXT ownership check with a real domain: needs a non-admin account on the VPS (admins skip
      the check). Record: `runix-verify.agslabs.tech` A → the VPS is in place for it.
- [x] Prove domain ownership (TXT record) before a domain goes live: with accounts, one user could
      otherwise claim a domain that another user owns. Accounts that are not admins publish
      `_runix.<domain>` TXT `runix-verification=<token>`; admins' domains go live straight away.
      Several projects can wait on one hostname and the first to verify gets it
      (`015_domain_verification.sql`). Tested locally against a scratch database. The TXT lookup
      itself still needs a test with a real domain.
- [x] Redirect `www.` to the main domain (optional per domain): a checkbox per domain makes Runix
      also answer on its www/apex counterpart (`www.example.com` ↔ `example.com`) with a 308 to the
      domain, keeping path, query and scheme. The proxy does the redirect, so it also works behind a
      tunnel (item 3). The counterpart gets a certificate only once the main domain is verified, and a
      counterpart served as a domain of its own wins (`016_domain_www_redirect.sql`). Tested locally
      against a scratch database: TLS approval, redirects, toggling, conflicts, pending domains and
      other accounts being refused. A real certificate for the www name still needs the VPS test above.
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
- [ ] Test the dashboard flow with a real named tunnel and token (needs a Cloudflare account)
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
      reported DNS name, the funnel/https capability checks, and a public request end to end
- [x] Custom domains through the tunnel (with item 1): the Domains page shows the proxied CNAME to
      `<tunnel id>.cfargotunnel.com`; the domain check asks the domain itself
      (`/.well-known/runix-instance`) because DNS gives Cloudflare's addresses. Tested end to end
      through a quick tunnel.
- [x] ARM64 support: CI builds and publishes `ghcr.io/gaffar273/runix` and `runix-caddy` for
      linux/amd64 and linux/arm64 on every push to `main`; the installer already accepted aarch64.
      arm64 images built and started under QEMU. Not yet run on a real Raspberry Pi.

## 4. Auto-detect other languages

Deploy Python, Go, PHP, Ruby, Java, ... repositories with no Dockerfile.

- [ ] Choose the builder: Nixpacks or Railpack
- [ ] Use it when there is no Dockerfile and no package.json; keep the current Node path or replace it
- [ ] Show the detected language and start command in the build log
- [ ] Per-project overrides: install, build and start commands

## 5. One-click databases and backups

- [ ] Create Postgres, MySQL/MariaDB, Redis, MongoDB as managed containers with persistent volumes
- [ ] Link a database to a project: put the connection URL in its environment automatically
- [ ] Scheduled backups to a local folder or S3-compatible storage; restore from a backup
- [ ] Optional public port for connecting from outside

## 6. Several servers from one dashboard

- [ ] Add a server over SSH (key generated by Runix); check Docker on it
- [ ] Choose the server per project
- [ ] Worker builds and runs containers on the remote server (Docker over SSH)
- [ ] Proxy and certificates on each server
- [ ] Server health and disk usage in the dashboard

## 7. Docker Compose apps and one-click apps

- [ ] Deploy a repository's `docker-compose.yml` as one project with several containers
- [ ] Templates for common apps (WordPress, n8n, Plausible, Uptime Kuma, ...)

## 8. Preview deployments for pull requests

- [ ] Deploy each pull request to its own URL (`pr-12-<slug>.<base domain>`)
- [ ] Comment the URL on the pull request; remove the deployment when the PR closes

## 9. Teams and roles

- [x] User accounts instead of one admin password and API keys (commit `1bcfa23`)
- [ ] Roles: owner, admin, developer, viewer
- [ ] Projects per team

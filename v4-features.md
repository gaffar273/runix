# Runix v4 features

Goal: a self-hosted platform like Coolify. Users install Runix on any machine they own (a VPS,
a home server, a laptop, Linux or Windows) and deploy their apps there, with no cloud service in between.

Status: ⬜ not started · 🟨 in progress · ✅ done

| # | Feature | Status |
|---|---------|--------|
| 0 | Auto-detect plain static sites | ✅ |
| 1 | Custom domains | 🟨 |
| 2 | Windows support | ✅ |
| 3 | Run on any device: Docker Compose install, LAN mode, tunnels | ⬜ |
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
- [ ] Test on the VPS with a real domain (certificate issued, site loads over HTTPS)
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

## 3. Run on any device

Make Runix work on a laptop, home server or Raspberry Pi, not only on a VPS with a public IP.

- [ ] Docker Compose package: API, worker, proxy, dashboard, Caddy, Postgres, Redis in one `docker compose up`
      (Linux, Windows, Mac)
- [ ] LAN mode with no domain: apps at `http://<device-ip>:8080` or `http://<slug>.local`,
      reachable from other devices on the same network
- [ ] Tunnel mode: public HTTPS URLs from a machine with no public IP (Cloudflare Tunnel first,
      Tailscale Funnel later), set up from the dashboard
- [ ] Custom domains through the tunnel (with item 1)
- [ ] ARM64 support (Raspberry Pi, Apple Silicon)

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

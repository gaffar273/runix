# Native host installation

For Docker Desktop or a fully containerized server, see [Compose](compose.md).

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

The installer sets up Docker, Node.js, Caddy, Postgres and Redis, a `runix` service user, the systemd services, HTTPS, and generated secrets (`/srv/runix/.env`). On VMs with less than 2.5 GB of memory it adds a 2 GB swap file (`--no-swap` skips that). At the end it prints the dashboard URL and the setup key, and saves them to `/root/runix-credentials.txt`. Open the dashboard and create the admin account with that key (see [Accounts](accounts.md)). Run the same command again to update Runix: secrets, data and accounts are kept. `--help` lists the options, such as `--branch`.

The rest of this section describes the same setup by hand.

## Linux VM: manual install

Use any Linux VM with systemd, the same Node/npm and Git prerequisites, Docker Engine from Docker's own repository (`curl -fsSL https://get.docker.com | sh`; it includes the BuildKit/buildx plugin that builds need, which distribution `docker.io` packages may lack), the `railpack` binary (0.46.1, from [its releases](https://github.com/railwayapp/railpack/releases)) in `/usr/local/bin`, and stock Caddy 2.8+ installed as a system service. Use a stable public IP. Set A records for your base domain and its wildcard to that IP, for example `runix.example.com` and `*.runix.example.com`. Publish AAAA records only if IPv6 reaches the same VM. Allow inbound TCP 80 and 443, plus administrative SSH access. The API, proxy, database and Redis use loopback.

1. Put the checkout at `/srv/runix`. Create a dedicated `runix` Linux user that owns the checkout and can run Docker. Install Node on its system PATH. Docker access is privileged. Use this single-operator installation for repositories you trust.
2. Create `/srv/runix/.env` owned by `runix` with mode 600. Set `RUNIX_BASE_DOMAIN` to the base hostname without a scheme or port. Generate a 64-character hexadecimal `RUNIX_API_KEY` with `openssl rand -hex 32`. Set a random hexadecimal `POSTGRES_PASSWORD` before the first database startup and use it in `DATABASE_URL`. Set `REDIS_URL=redis://127.0.0.1:6379`. Generate a webhook secret with `openssl rand -hex 32` and set `GITHUB_WEBHOOK_SECRET`. Set `RUNIX_SECRET_KEY` to another one: it [encrypts the secrets](architecture.md#secrets) in the database. Back it up.
3. From the root of the checkout, run the following as `runix`.

```sh
npm ci
npm run build:web
docker compose --env-file .env -f infra/docker-compose.yml up -d --wait
npm run migrate
```

4. Install the services and Caddyfile as an administrator:

```sh
sudo install -m 644 infra/runix@.service /etc/systemd/system/
sudo install -m 644 infra/Caddyfile infra/runix-common.caddy /etc/caddy/
sudo systemctl daemon-reload
sudo systemctl enable --now runix@api runix@worker runix@proxy
```

5. Put `RUNIX_BASE_DOMAIN` and `RUNIX_API_KEY` in a root-owned mode-600 file at `/etc/caddy/runix.env`. Set the same bootstrap key in `/srv/runix/.env`. Caddy uses the key for its loopback TLS approval check. Give the Caddy service access via `sudo systemctl edit caddy`:

```ini
[Service]
EnvironmentFile=/etc/caddy/runix.env
```

6. Allow the Caddy service to traverse the checkout path and read `apps/web/dist`. Run `sudo systemctl restart caddy`, then open the HTTPS base domain and create the admin account with the setup key (`RUNIX_API_KEY`). Caddy obtains the base certificate automatically. For project hosts, Caddy checks the slug against the API before obtaining a certificate on first access. Wildcard DNS covers newly created projects with no DNS changes per project. Certificates are issued per hostname.

## LAN on a Linux host

Devices on the same network reach the dashboard at `http://<machine IP>` and apps at `http://<slug>.<base domain>`. A name for every app without setting up DNS: use `<your IP with dashes>.sslip.io` as the base domain, for example `192-168-1-20.sslip.io`. The public sslip.io DNS answers `anything.192-168-1-20.sslip.io` with `192.168.1.20`, so phones and other computers find the apps. The host installer picks this domain itself with `--mode lan`:

```sh
curl -fsSL https://raw.githubusercontent.com/gaffar273/runix/main/infra/install.sh | sudo bash -s -- --mode lan
```

Give the machine a fixed address in your router (a DHCP reservation), since the domain contains it. Some routers block DNS answers with private addresses ("DNS rebinding protection"); allow `sslip.io` there, or use a domain from your own local DNS (for example `runix.home` with a wildcard entry). Apps are plain HTTP: browsers treat them as insecure origins (no service workers, no secure cookies).

[Runix guides](../README.md)

<p align="center">
  <a href="https://agslabs.tech/product/runix">
    <img src=".github/assets/banner.webp" alt="Runix. Your apps, on your own server." width="100%">
  </a>
</p>

<p align="center">
  <a href="https://agslabs.tech/product/runix"><img src="https://img.shields.io/badge/Website-agslabs.tech-ff781f?style=flat-square&labelColor=141415" alt="Website"></a>
  <a href="https://agslabs.tech/product/runix/docs"><img src="https://img.shields.io/badge/Docs-read-ff781f?style=flat-square&labelColor=141415" alt="Documentation"></a>
  <a href="https://agslabs.tech/product/runix/docs/architecture"><img src="https://img.shields.io/badge/Architecture-how_it_works-ff781f?style=flat-square&labelColor=141415" alt="Architecture"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-source--available-ff781f?style=flat-square&labelColor=141415" alt="License: source-available"></a>
</p>

<p align="center">
  <a href="#requirements">Requirements</a> ·
  <a href="#install">Install</a> ·
  <a href="#deploy-your-first-app">Deploy an app</a> ·
  <a href="#open-it-to-visitors">Go public</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#documentation">Documentation</a>
</p>

Runix is a self-hosted deployment platform. Give it a Git repository or a folder, and it builds the project, checks that it starts, and serves it at its own URL. It runs on a Windows, Linux or macOS computer, or on a VPS.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/dashboard-dark.webp">
    <img src=".github/assets/dashboard-light.webp" alt="Runix dashboard with a deployment chart, project status and six sample projects" width="100%">
  </picture>
  <br>
  <sub>The Runix dashboard, shown with sample projects.</sub>
</p>

## What you get

| Feature | What it does |
| --- | --- |
| **Deploy your way** | Push to GitHub, upload a folder with the CLI, or start WordPress, n8n, Plausible or Uptime Kuma from a template. |
| **Automatic builds** | Node.js, Bun, Python, Go, PHP, Ruby, Java and static sites work without a Dockerfile. Dockerfiles and Compose stacks work too. |
| **Safe releases** | A new version of an app gets traffic only once it responds. If it fails, the old one keeps serving. Roll back to a recent release at any time. [Compose stacks](docs/deploy/compose.md) work differently. |
| **Pull request previews** | Each pull request can get its own URL, removed when the request closes. |
| **Databases** | PostgreSQL, MySQL, MariaDB, Redis and MongoDB, with scheduled backups to disk or S3. |
| **Domains and HTTPS** | Custom domains with automatic certificates on a public server. |
| **No public IP needed** | Share an app from your laptop through Cloudflare Tunnel or Tailscale Funnel. |
| **Logs, metrics and teams** | Live logs, CPU and memory charts, and four team roles from viewer to owner. |

## Requirements

| For | You need |
| --- | --- |
| **Windows or macOS** | [Docker Desktop](https://docs.docker.com/get-started/get-docker/), running in Linux container mode |
| **Linux** | [Docker Engine](https://docs.docker.com/engine/install/) with the Compose plugin. Version 28 or newer lets you create the first admin without a setup key. |
| **Everywhere** | Git, and free ports 80, 443 and 4080 ([change them](docs/compose.md#network-settings) if they are taken) |
| **Processor** | 64-bit Intel/AMD or ARM |
| **Small VPS** | 2 vCPUs, 2 GB RAM and 30 GB disk to start with. Builds may need more memory or swap. |
| **Raspberry Pi** | A 64-bit OS, at least 4 GB RAM and an SSD |
| **CLI (optional)** | Node.js 20 or newer |

Runix is tested on Linux and on Windows with Docker Desktop. The same images support macOS and Raspberry Pi, but those have not been tested on real devices yet.

## Install

**1. Start Docker and get Runix**

```sh
git clone https://github.com/gaffar273/runix.git
cd runix
```

**2. Run the installer**

Windows PowerShell:

```powershell
.\install.ps1
```

Linux or macOS:

```sh
sh install.sh
```

It downloads the images, starts everything, and prints the dashboard address when Runix is ready.

> [!TIP]
> If Windows says that running scripts is disabled, use `powershell -ExecutionPolicy Bypass -File .\install.ps1`.

**3. Create your admin account**

On the same computer, open <http://127.0.0.1:4080> and sign up. Do this right away, because the first account becomes the admin. If Runix asks for a setup key, copy it from the installer's output and keep it private.

**4. Choose how people reach your apps**

The welcome screen offers your local network, a temporary public link or your own domain. You can change this later in **Settings → Network**.

> [!WARNING]
> Runix controls Docker on the machine it runs on, and so can the code you deploy. Only deploy projects you trust, and only give accounts to people you trust.

Setting up a VPS? Follow the [VPS guide](docs/start/vps.md). To run Runix with systemd instead of Compose, see [host installs](docs/host-install.md).

## Deploy your first app

**From the dashboard:** choose **New project**, enter a Git URL and select **Create project**. On the project page, select **Deploy**. Connect [GitHub](docs/deploy/github.md) to use private repositories and deploy on every push.

**From a folder on your computer:** install the CLI from your own Runix server, sign in and deploy.

```sh
npm install -g http://127.0.0.1/runix-cli.tgz
runix login --url http://127.0.0.1

cd my-app
runix deploy
```

On a default install, a project with the slug `my-app` opens at `http://my-app.localhost`. Run `runix deploy` again to ship changes. The [CLI guide](docs/deploy/cli.md) covers environment variables, domains and rollbacks.

## Open it to visitors

| You have | Use | Address |
| --- | --- | --- |
| Devices on the same Wi-Fi | [Local network](docs/start/lan.md) | `http://my-app.192-168-1-20.sslip.io` |
| No domain, just a quick demo | [Temporary public link](docs/start/share.md) | A random `trycloudflare.com` URL |
| A domain on Cloudflare, no public IP | [Cloudflare Tunnel](docs/start/cloudflare.md) | `https://my-app.example.com` |
| A Tailscale account | [Tailscale Funnel](docs/start/funnel.md) | `https://my-app.your-tailnet.ts.net` |
| A VPS and a domain | [Public server](docs/start/vps.md) | `https://my-app.runix.example.com` |

Cloudflare Tunnel with your own domain and Tailscale Funnel pass automated tests with simulated connections. They have not been tested end to end with a real domain or tailnet yet.

You can also [connect more servers over SSH](docs/start/ssh.md) and manage them from one dashboard.

## How it works

```mermaid
flowchart LR
  Dev([You]) -->|Git push or runix deploy| API
  API -->|Queue| Worker
  Worker -->|Build and health check| App[Your app in Docker]
  Visitor([Visitor]) --> Caddy --> Proxy --> App
```

1. The **API** records the deployment and puts it in a queue.
2. The **worker** builds an image, starts the new version and checks that it responds.
3. Once it is healthy, the **proxy** sends visitors to it and the old version stops.
4. **Caddy** receives every request and handles HTTPS on a public server.

PostgreSQL stores projects and settings. Redis holds the queue and the route cache. For the full request path, networks and release sequence, read the **[architecture guide](https://agslabs.tech/product/runix/docs/architecture)** ([in this repository](docs/architecture.md)).

## Everyday commands

Run these from the `runix` folder.

| Task | Windows PowerShell | Linux or macOS |
| --- | --- | --- |
| Update | `git pull; .\install.ps1` | `git pull && sh install.sh` |
| Status | `.\install.ps1 -Action status` | `sh install.sh status` |
| Stop | `.\install.ps1 -Action stop` | `sh install.sh stop` |
| Start again | `.\install.ps1 -Action start` | `sh install.sh start` |
| Build from source | `.\install.ps1 -Build` | `sh install.sh --build` |

Back up [the database and secrets](docs/compose.md#backups) before you update.

## Documentation

Read the docs at **[agslabs.tech/product/runix/docs](https://agslabs.tech/product/runix/docs)** or in this repository.

| Topic | Guides |
| --- | --- |
| **Deploy** | [CLI](docs/deploy/cli.md) · [GitHub and previews](docs/deploy/github.md) · [Node and Next.js](docs/deploy/node.md) · [Python](docs/deploy/python.md) · [Static sites](docs/deploy/static.md) · [Compose stacks](docs/deploy/compose.md) · [Monorepos](docs/deploy/monorepo.md) · [Builds and rollbacks](docs/deploy/builds.md) |
| **Manage** | [Settings and updates](docs/compose.md) · [Custom domains](docs/domains.md) · [Databases and backups](docs/databases.md) · [Accounts and teams](docs/accounts.md) · [Logs and hardware usage](docs/logs.md) |
| **Understand** | [Concepts](docs/concepts.md) · [Architecture](docs/architecture.md) · [Troubleshooting](docs/troubleshooting.md) |
| **Develop** | [Local development](docs/development.md) · [CI/CD](infra/cicd.md) · [Roadmap](docs/roadmap/README.md) |

## License

Runix is source-available under the [Runix Source-Available Educational License](LICENSE). You may read, study and run unmodified copies for education. You may not modify, sell or use it commercially without written permission from the author. Portions adapted from Coolify stay under the Apache License 2.0.

<p align="center">
  <sub>Made by <a href="https://agslabs.tech/product/runix">AGS Labs</a></sub>
</p>

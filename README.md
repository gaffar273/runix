# Runix

Deploy a Git repository or local folder to your own laptop or server. Runix builds the project, checks that it starts, and routes traffic to its URL.

With Docker running in Linux container mode and Compose installed, run **one** command from this checkout.

| Platform | Start or update |
| --- | --- |
| Windows PowerShell | `.\install.ps1` |
| Linux or macOS | `sh install.sh` |

For the changes in this checkout, add `-Build` on Windows or `--build` on Linux and macOS. Open `http://localhost` on the host to create the first admin and choose how visitors reach your apps. Current Compose builds support keyless local setup on Docker Engine 28+. On other devices use the private setup key printed by the launcher over HTTPS. Runix has access to the Docker socket, so deploy only trusted code.

## Choose how visitors reach you

[Laptop on Wi-Fi](docs/start/lan.md) · [Temporary public link](docs/start/share.md) · [Cloudflare domain](docs/start/cloudflare.md) · [VPS with HTTPS](docs/start/vps.md) · [Additional SSH servers](docs/start/ssh.md) · [Tailscale Funnel](docs/start/funnel.md)

## Deploy a project

[CLI](docs/deploy/cli.md) · [GitHub and previews](docs/deploy/github.md) · [Monorepos](docs/deploy/monorepo.md) · [Node and Next.js](docs/deploy/node.md) · [Static sites](docs/deploy/static.md) · [Python](docs/deploy/python.md) · [Compose stacks](docs/deploy/compose.md) · [Builds and rollbacks](docs/deploy/builds.md)

## Run and maintain a server

[Logs and hardware usage](docs/logs.md)

[Compose settings and updates](docs/compose.md) · [Concepts](docs/concepts.md) · [Architecture](docs/architecture.md) · [Troubleshooting](docs/troubleshooting.md) · [Custom domains](docs/domains.md) · [Accounts and teams](docs/accounts.md) · [Databases and backups](docs/databases.md)

[Local development](docs/development.md) · [Linux and WSL host installs](docs/host-install.md) · [CI/CD](infra/cicd.md)

## License

Runix is source-available under the [Runix Source-Available Educational License](LICENSE). You may read, study and run unmodified copies for education. You may not modify, sell or use it commercially without written permission from the author. Portions adapted from Coolify stay under the Apache License 2.0.

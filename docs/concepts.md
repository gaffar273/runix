# Network modes, domains and projects

| Mode | How visitors connect | What you need |
| --- | --- | --- |
| [LAN](start/lan.md) | Plain HTTP to Caddy | A reachable LAN port and DNS for app hosts. Compose defaults to `localhost`. |
| [Public](start/vps.md) | HTTPS to Caddy | A public IP, DNS for the base domain and wildcard, TCP 80 and 443. The native Linux installer defaults to this mode. |
| [Tunnel](start/cloudflare.md) | HTTPS to Cloudflare, then HTTP from the connector to Caddy | A Cloudflare domain and configured public hostnames. No inbound forwarding required. |

The mode sets the URLs Runix generates. [Funnel](start/funnel.md) and [temporary links](start/share.md) provide additional addresses. Change mode and base domain through [Compose settings](compose.md#network-settings).

## What gets a URL

- The **base domain** hosts the dashboard. With `runix.example.com` as the base, an app with slug `shop` lives at `shop.runix.example.com`.
- A [custom domain](domains.md) such as `store.example.org` routes an additional hostname to one project. Configure DNS and complete any requested ownership check.
- A **project** holds a source, slug, deployment mode, variables, limits and release history. A **deployment** is one build attempt. The active deployment serves visitors until a replacement is ready.
- A **server** runs a project's workloads. The main server also hosts the dashboard and worker. An [SSH server](start/ssh.md) has its own app domain and Caddy. Choose placement at creation. CLI login selects the Runix dashboard that manages the projects.

## Sharing a Docker engine

Runix labels managed resources by installation. The named Cloudflare connector has a fixed name, so only one install per engine can use it. The Compose stack also uses fixed network names, and all installations share one build container. Docker build cache cleanup is engine-wide.

Images target amd64 and arm64. On a 64-bit Raspberry Pi, plan for at least 4 GB RAM and an SSD. Check that the project's base images support the target architecture.

[Runix guides](../README.md)

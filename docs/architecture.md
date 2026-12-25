# Runix architecture

The main server runs the dashboard, API, worker and proxy alongside PostgreSQL and Redis. Caddy is the front door. In [Compose](compose.md), Caddy publishes HTTP and HTTPS. A second Caddy listener publishes a private dashboard on loopback. Only this listener adds the local signup proof. The API checks that proof, host and browser origin before granting keyless first signup. The API, proxy and worker watch the shared network settings volume for administrator changes. The API, proxy and worker use the host Docker engine to manage workloads.

## How a request reaches an app

```mermaid
flowchart LR
  Browser -->|LAN HTTP or public HTTPS| Caddy
  Browser -->|HTTPS| Cloudflare --> cloudflared
  cloudflared -->|8081| Caddy
  Browser -->|HTTPS| Funnel[Tailscale node per app or dashboard]
  Funnel -->|8081 app, 8082 dashboard| Caddy
  Caddy -->|base domain| Web[Dashboard files]
  Caddy -->|API and GitHub webhook| API[Fastify API]
  Caddy -->|app host| Proxy[Runix proxy]
  Proxy -->|route cache| Redis
  Proxy -->|cache miss| PG[(PostgreSQL)]
  Proxy -->|active target| App[App container or public stack service]
  Proxy --> Files[Static files]
```

1. In public mode Caddy terminates TLS. Its on-demand certificate check asks the API to approve app and custom hostnames. Cloudflare and Funnel terminate HTTPS upstream and forward HTTP on private origins.
2. The dashboard host serves the web build. Caddy removes `/api` from API requests and passes `/webhooks/github` through unchanged. In LAN and tunnel modes an IPv4 address also opens the dashboard.
3. For app hosts the proxy extracts a slug or looks up a verified domain, redirect or Funnel hostname. It checks Redis for the active route and falls back to the project's active deployment in PostgreSQL.
4. The proxy forwards HTTP and WebSockets to the selected container, serves local static files directly, or wakes a sleeping serverless app. In Compose, the proxy reaches app containers by name on their owner's [network](#networks). The tunnel connectors reach Caddy on `runix-edge`.

For a [temporary public link](start/share.md), the API records the project in PostgreSQL and runs one quick tunnel per shared project. The connector sends the app's host header to Caddy on port 8081. Redeploys change the target behind the proxy. Runix reads the public URL from the current connector's startup logs and reconciles connectors after restarts and deletions.

An [SSH server](start/ssh.md) runs its own Caddy and app containers. Its DNS points there. The main worker sends builds over SSH and updates the remote routes. Requests continue to reach the remote host independently of the main proxy.

## Networks

Containers on one Docker network can reach each other on every port. Runix therefore gives each owner a network of its own, named `runix-apps-<install>-<owner>`. The owner is the project's team, else its account, else the server itself for projects of the root key. Apps of one owner can use each other by container name. Apps of other owners cannot connect to them.

- Only the proxy joins every app network (on an SSH server, its Caddy). The API and worker join none. In Compose they check a new version from inside the proxy container.
- On a host install the proxy runs outside Docker, so each app publishes its web port on loopback. Docker still lets other containers reach a published port by IP address. That is the port the app serves to visitors anyway. All its other ports stay closed.
- A container joins its network when it starts. Apps from before this change share `runix-apps` until their next deployment, and databases until **Restart database**.
- The worker removes networks of owners who have nothing left. Docker's default address ranges allow about 30 networks, and each running Compose stack uses one as well. If you need more, add [`default-address-pools`](https://docs.docker.com/engine/network/#automatic-subnet-allocation) to Docker's `daemon.json`.

## Secrets

PostgreSQL holds environment variables, database passwords, SSH keys, S3 keys, the GitHub App's credentials and tunnel tokens. Runix encrypts them with AES-256-GCM. The key, `RUNIX_SECRET_KEY`, stays outside the database: in the `secrets` volume with Compose, in `/srv/runix/.env` on a host install. A copy of the database alone does not reveal them. Someone with access to the server can read both.

- [Back up the key](compose.md#backups) along with the database. Without it the encrypted values are lost, and Runix refuses to start with a missing or different key.
- An update creates the key, and the worker encrypts existing values a minute after it starts. Older versions cannot read them, so restore a database dump from before the update if you need to go back.
- Credentials written into a repository URL are not encrypted. Use the [GitHub App](deploy/github.md) for private repositories.
- Without a key, as in local development, values are stored as plain text and the worker says so in its log.

## How a release goes live

```mermaid
sequenceDiagram
  participant Source as CLI or GitHub
  participant API
  participant PG as PostgreSQL
  participant R as Redis
  participant W as Worker
  participant D as Docker
  Source->>API: Upload archive or deliver signed push
  API->>PG: Record queued deployment
  API->>R: Enqueue deployment ID
  R->>W: Deliver stream job
  W->>PG: Claim build and read project settings
  W->>W: Extract upload or clone selected commit
  W->>D: Build image and start candidate
  W->>D: Check port or HTTP health path
  alt Ready
    W->>PG: Lock project and set active deployment
    W->>R: Publish local route
    W->>PG: Commit activation
    W->>D: Retire previous container
  else Build or readiness failed
    W->>PG: Record failure and logs
  end
```

The diagram follows a local server project. The worker chooses a repository Dockerfile, a generated Node/Bun image or Railpack. It combines project variables and linked database URLs. A readiness check requires a TCP connection or HTTP 2xx/3xx at the configured path. Activation rechecks cancellation and removes a newly published cache entry if the transaction fails.

Local static deployments publish a directory containing `index.html`. A [Compose stack](deploy/compose.md) exposes one service and may need to stop the old stack before mounting shared volumes. The worker tries to restart that stack if startup fails. Data migrations can outlive a failed deployment.

See [build behavior](deploy/builds.md) for timeouts, cancellation, image retention and recovery.

[Runix guides](../README.md)

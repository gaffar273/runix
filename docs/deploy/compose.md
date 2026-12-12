# Docker Compose projects and one-click apps

To install **WordPress**, **n8n**, **Plausible Analytics** or **Uptime Kuma**, open **New project → One-click apps**,
choose the app, review the slug and server, and click **Deploy**. Open the app as soon as it goes live and
claim the first administrator account. Until setup is complete, anyone who can reach the URL may be able to
claim it. Use a trusted network for initial setup. Uptime Kuma asks you to choose a database on first use.

Runix creates stable credentials per project and persistent Docker volumes. WordPress includes MariaDB.
Plausible includes PostgreSQL and ClickHouse and requests 3072 MB and two CPU cores, above the default
non-admin account limits. n8n and Plausible use the project's default URL for links.

## Deploy your own stack

Choose **Docker Compose** as the deployment mode for a Git project. Put `compose.yaml`, `compose.yml`,
`docker-compose.yaml` or `docker-compose.yml` at the repository root. Runix uses the first match in that order.
For a local folder, [sign in to the CLI](cli.md) and use `runix deploy --mode compose` on the first upload. A project with a Dockerfile
for its web server and a private Redis service can use this file.

```yaml
services:
  web:
    build: .
    ports: ["8080:3000"]
    environment:
      REDIS_URL: redis://cache:6379
    depends_on: [cache]
  cache:
    image: redis:7-alpine
    volumes: [cache-data:/data]
volumes:
  cache-data:
```

The proxy serves one service at the project URL. Runix looks for a single service named `web`, `app`,
`frontend`, `proxy` or `nginx`, then a single service with TCP ports, then a single-service stack.
It uses the first TCP target in `ports` or `expose`. In the example, the web server should listen on
`0.0.0.0:3000`. Runix ignores the requested host port 8080 and manages routing to the container. To override
detection, set **Public service** and **Container port** in **Configuration → General**, or use
`runix deploy --mode compose --service web --port 3000`. Other services are reachable by name within
the stack. Select a service in **Runtime Logs** to see its output. Metrics cover the public container.

Runix supports up to 16 long-running services and splits the project's CPU, memory and process limits
evenly. Use images or local Dockerfile builds (`build` with a directory or `context` and `dockerfile`),
`command`, `entrypoint`, `environment`, `depends_on`, `healthcheck`, `working_dir`, `user`, `init`, `read_only`
and short named-volume mounts. Runix sets the restart policy to `unless-stopped`. Host bind mounts,
external volumes, custom networks, privileged options, includes and `env_file` are unsupported.
Set variables in the dashboard. The public service receives project variables and linked database URLs.
Service `environment` entries take precedence. Use `${NAME}` or `${NAME:-default}` in environment values
and commands to pass project variables to other services. Runix does not load a repository's `.env`.

Runix builds and pulls images before starting the replacement. When the new stack uses named volumes,
Runix stops the previous stack first to avoid concurrent writes. The local proxy holds new requests
for up to 120 seconds while the new services start. On SSH servers, Caddy retries connections to a
stable Docker alias for stateful releases using the same public port. The replacement gets that
alias after passing its readiness check. This can add latency. Clients with shorter timeouts may
disconnect, and existing connections, including WebSockets, can close during the switch.

A failed startup restarts the previous containers, but cannot undo data changes or database migrations. To go back to
older code, redeploy that source. The single-image rollback action is unavailable for Compose.
Back up your data separately. **Deleting the project permanently removes its named volumes.**

[Runix guides](../../README.md)

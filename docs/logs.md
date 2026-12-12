# Logs and hardware usage

Open a project and choose **Logs**. Developers, project admins and owners can read project logs. Viewers can see metrics and deployment status. Server logs and hardware readings require a Runix server administrator account.

| Tab | What you can inspect |
| --- | --- |
| Build | Choose a release or follow the newest one. Installation and compilation appear when Runix runs those steps. A prebuilt upload shows unpacking and publication. A tilde marks the estimated time for older entries that only have a build start time. |
| Runtime | Follow stdout and stderr from the active Docker container. Choose a service for a Compose app. Static sites have no application process. |
| Access | See request method, path, HTTP status and elapsed milliseconds for resolved project routes. A disconnected client is shown as 499. |
| Server | Administrators can read selected events from the local Runix services, Caddy and Docker on a native VPS. Compose installations read the platform containers, including Postgres and Redis. |
| Proxy | See project routing decisions and TLS approvals. Administrators also see host-wide Caddy certificate and proxy events. An approval is separate from successful certificate issuance. |

Use the arrow keys, Home and End to move between tabs, then Enter or Space to activate one. Ctrl+F or Cmd+F focuses the search field. Pause disconnects the stream. Resume reloads the recent buffer. Follow keeps the newest line visible. You can hide timestamps, wrap long lines, expand to fullscreen and filter by severity, source or status. Copy and download include all matching entries in memory with UTC timestamps, even when the visible line count is smaller.

## Storage and access

Access and routing events are scoped to the project ID. Redis keeps about 500 recent events per stream and expires each stream after 24 hours without writes. Collection starts when the updated proxy runs. The viewer keeps up to 2,000 recent runtime or request entries while connected. Runtime resumes with up to 500 lines from Docker. Traffic routed directly by an SSH deployment server bypasses the main Runix proxy.

Runix excludes query strings, request headers and client addresses from Access. Avoid putting secrets in URL paths, build output or app logs. Treat downloads as sensitive. Server events are filtered before they appear in the dashboard. To inspect full service diagnostics, use the host journal over SSH.

## Native VPS

The Linux installer enables `runix-journal.service` alongside the API. It reads only the selected units, converts recognized events into summaries, and writes a rolling snapshot under `/run/runix-journal`. The API user does not need journal access. For a manual installation with Node 24 and the standard runix group, run these commands as root from the checkout.

```sh
install -d -m 755 /usr/local/lib/runix-journal
install -m 644 infra/journal.mjs apps/api/src/service-events.ts /usr/local/lib/runix-journal/
install -m 644 infra/runix-journal.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now runix-journal
systemctl status runix-journal --no-pager
```

## Metrics

Open **Servers** or a local project's **Metrics** page to see host CPU usage, per-core readings, RAM, swap, disk, load averages and uptime. Runix samples about every five seconds and plots the last five minutes while the page stays open. Compose reports the environment visible to the API, which can be the Docker VM. Disk usage is for the filesystem holding the Runix installation.

Project container measurements come from Docker. CPU can exceed 100% when an app uses several logical CPUs. The process and thread count includes every task inside the measured container. It does not identify individual PM2 workers. A static site uses the shared proxy and has separate request metrics.

[Runix guides](../README.md)

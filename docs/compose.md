# Install and update with Docker Compose

Use Docker Engine with Compose on Linux or Docker Desktop with Linux containers on Windows or macOS. Start Docker, then get the checkout.

```sh
git clone https://github.com/gaffar273/runix.git
cd runix
```

| Action | PowerShell | Linux or macOS |
| --- | --- | --- |
| Start or update from published images | `.\install.ps1` | `sh install.sh` |
| Build from this checkout | `.\install.ps1 -Build` | `sh install.sh --build` |
| Use only cached images | `.\install.ps1 -Offline` | `sh install.sh --offline` |
| Show local services and workloads | `.\install.ps1 -Action status` | `sh install.sh status` |
| Warn users for two minutes, then stop local hosting | `.\install.ps1 -Action pause` | `sh install.sh pause` |
| Stop this installation immediately | `.\install.ps1 -Action stop` | `sh install.sh stop` |
| Resume from cached images | `.\install.ps1 -Action start` | `sh install.sh start` |

Use the build option to include unreleased changes. Stop records which local apps, databases and tunnel connectors were running for this instance. Start resumes those workloads and brings the stack back up. Remote SSH servers and other installations are outside this command's scope.

The launcher waits for the stack, prints the dashboard URL and shows a setup key while the first admin account is pending. Enter it only in your dashboard. It remains a root credential after setup. Keep terminal output private. Runix mounts the host Docker socket and can control the machine. Restrict deployment access to trusted users and repositories.

## First admin

Open `http://127.0.0.1:4080` on the Docker host. On [Docker Engine 28 or newer](https://docs.docker.com/engine/network/port-publishing/) the private dashboard can create the first admin without the key. Anyone with local access can claim a fresh install. Set it up promptly and never forward this port. Older engines and remote browsers require the setup key. Use HTTPS for remote setup.

The welcome screen offers LAN, a temporary link for one app, or a domain. Choosing a link explains where to enable sharing after deployment. You confirm publication separately.

## Network settings

On a new install the default is LAN mode at `http://localhost`. Apps use `http://<slug>.localhost` on this computer. Docker publishes the HTTP and HTTPS ports on all interfaces, so other devices may still reach the dashboard by IP. Use a trusted network and restrict inbound access as needed.

To choose a different initial address, follow the [LAN](start/lan.md), [VPS](start/vps.md) or [Cloudflare](start/cloudflare.md) guide. On upgrade the launcher reads the existing Compose Caddy container's mode, base domain and ports, even if stopped. If the container is gone, supply the desired settings before starting.

The launcher creates `runix.env` beside `compose.yaml`. To customize ports before the first start, copy [runix.env.example](../infra/docker/runix.env.example) to `runix.env` first. Use one unquoted assignment per line.

```dotenv
RUNIX_MODE=lan
RUNIX_BASE_DOMAIN=192-168-1-20.sslip.io
RUNIX_HTTP_PORT=80
RUNIX_HTTPS_PORT=443
RUNIX_LOCAL_PORT=4080
```

To change the mode or base domain, use **Settings → Network** as an admin. Caddy reloads without restarting apps. If reload fails, Runix restores the previous settings. This does not configure DNS, certificates at Cloudflare or tunnel hostnames. Keep the local dashboard available until the new address works. A change of address requires signing in again and can change quick links.

Dashboard changes persist in the `network_settings` volume and take precedence over `runix.env`. Use **Restore runix.env** to clear them. Edit the file and rerun the launcher to apply port or default changes. A conflicting mode or domain flag stops with a message so an old command cannot overwrite saved settings. For a public VPS, keep external TCP 80 and 443 routed to Caddy. A tunnel uses internal port 8081 regardless of the published ports.

The launchers ignore the development `.env` and matching shell overrides. To pin a published image, set `RUNIX_VERSION` to its tag in `runix.env`. Set any previous custom image or janitor settings there before updating. Keep tokens and app credentials out of this file.

`RUNIX_BUILD_CONCURRENCY`, `RUNIX_BUILD_CPUS` and `RUNIX_BUILD_MEMORY_MB` in the same file set [how much of the machine builds may use](deploy/builds.md).

For direct Docker commands include the file explicitly. Shell variables still take precedence with raw Compose commands.

```sh
docker compose --env-file runix.env ps
docker compose --env-file runix.env logs --tail 50 api worker caddy
```

## Laptop hosting

Enable Docker Desktop's option to start when you sign in. After an initial launch, the services, app containers and tunnel connectors use Docker's `unless-stopped` policy. Manually stopped containers stay stopped. Run the launcher again to start the platform. A quick tunnel gets a new URL when its connector restarts.

On Windows, run `.\install.ps1 -Offline -MonitorSleep` to report the active power plan's estimated idle timeout. **Settings → Hosting status** warns in the last two minutes. Use `.\install.ps1 -Offline -KeepAwake` instead to prevent automatic idle sleep. Keep that terminal open. Ctrl+C releases the request without changing your power plan. Closing the lid, choosing Sleep, battery protection and Docker Desktop suspension can still interrupt hosting. The estimate uses last keyboard or mouse activity. It cannot predict every sleep or Docker shutdown.

### Automatic pause warnings

From the Runix checkout, use `runix pause` or the **pause** command above. The launcher automatically starts a two-minute countdown on signed-in dashboards, then stops this installation's services, apps, databases and connectors. The dashboard checks for notices every 15 seconds. An admin can choose **Settings → Hosting status → Cancel pause** during the countdown to keep hosting online. Use `runix start` to bring the installation back. Other Docker projects keep running.

The launcher needs the updated API and dashboard. If it cannot confirm the warning or another countdown is active, it leaves hosting running. The immediate **stop** command still skips the countdown. Pausing Runix uses the normal stop and start process, so temporary links can change.

On Windows the PowerShell launcher automatically starts a small background watcher when using the local `desktop-linux` context and a Docker Desktop version with the [status command](https://docs.docker.com/reference/cli/docker/desktop/status/). It checks every ten seconds and sends a Windows notification when it detects a pause or recovery, even with the dashboard closed. Windows notification settings can silence these alerts. The watcher exits when it sees the API container stop or disappear. It does not install a startup task. Use `-NoDesktopAlerts` to skip launching it.

If you plan to pause **all** of Docker Desktop yourself, **Settings → Hosting status → Warn before pause** still sends a two-minute notice without stopping anything.

[Docker Desktop Resource Saver](https://docs.docker.com/desktop/use-desktop/resource-saver/) requires all containers to stop before it activates. Clicking Pause directly in Docker Desktop interrupts hosting immediately. Runix can detect the interruption only after it starts. The dashboard warns when it loses contact and retries automatically.

**Hosting status** also shows local app containers, static directories, last remote deployment states, shared URLs and configured connectors. These are process and deployment checks. Test the public address separately from another network.

## Backups

Compose keeps generated credentials in the `secrets` volume and Runix metadata in PostgreSQL. Before updating, save a database dump from a POSIX shell and keep it private.

```sh
docker compose --env-file runix.env exec -T postgres pg_dump -U runix -Fc runix > "runix-$(date +%F).dump"
docker compose --env-file runix.env exec -T api cat /secrets/secret-key > runix-secret-key
```

The second file is the key that [encrypts the secrets](architecture.md#secrets) in the dump. You need both to restore. Store them apart from each other: together they reveal every credential. To put the key back, write it to `/secrets/secret-key` in the `secrets` volume. On a host install the key is `RUNIX_SECRET_KEY` in `/srv/runix/.env`.

Keep an off-machine copy along with `runix.env` and backups of the secrets, network_settings, data (uploads, static sites, local backups), app volumes and any [managed databases](databases.md). Deleting Compose volumes destroys persistent state.

[Runix guides](../README.md)

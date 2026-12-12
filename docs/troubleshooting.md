# Troubleshooting Runix

## Does the platform respond?

Run these from the Compose checkout. Replace the last URL with the printed dashboard address followed by `/api/health` for a VPS or a different port.

```sh
docker compose --env-file runix.env ps -a
docker compose --env-file runix.env logs --tail 50 api worker proxy caddy
curl -fsS http://127.0.0.1/api/health
```

In Windows PowerShell use `curl.exe`. HTTP 503 means PostgreSQL or Redis is unavailable. Check their container status and logs first. A 200 verifies those dependencies. Check the app separately. Redact credentials before sharing diagnostics. Older init logs can contain the root key.

## Ports 80 or 443 are taken

Check Docker port mappings with `docker ps`. For host processes use PowerShell or Linux.

```powershell
Get-NetTCPConnection -State Listen -LocalPort 80,443
```

```sh
sudo ss -ltnp 'sport = :80 or sport = :443'
```

If the dashboard address stops working after a network change, sign in on the host at `http://127.0.0.1:4080` and use **Settings → Network → Restore runix.env**. If that port is busy, choose a free `RUNIX_LOCAL_PORT` in `runix.env` and rerun the launcher.

For LAN or tunnel mode set `RUNIX_HTTP_PORT=8088` and `RUNIX_HTTPS_PORT=8443` in [runix.env](compose.md) and rerun the launcher. The LAN dashboard and app URLs now include `:8088`. Public HTTPS still needs the standard external ports routed to Caddy.

## The dashboard opens but the app does not

- **LAN DNS**. Run `nslookup hello.192-168-1-20.sslip.io` with your slug and IP. It should return the laptop's LAN address. Check for address changes, Wi-Fi client isolation, firewall restrictions and router filtering of private DNS answers. Local wildcard DNS is an alternative.
- **Public DNS**. Check both the base domain and an actual app hostname. Remove stale AAAA records if IPv6 goes elsewhere. Check the wildcard record, inbound TCP 80/443 and Caddy logs. For [custom domains](domains.md), complete the requested TXT verification.
- **Routing**. Confirm a deployment is live and use its exact hostname. For an SSH project check DNS against the remote server and run **Servers → Check server**.

## The build fails or the container never becomes ready

Open the failed deployment's build log. For a package install error, match the lockfile to the manifest and verify the language version. For missing start commands, check the project root, [framework files](deploy/builds.md) and **Configuration → General**. An existing Dockerfile controls its own build.

Check **Runtime Logs** for crashes. Bind the app to `0.0.0.0` on the configured container port. A health path must return 2xx or 3xx without a login. For static projects check the [output directory](deploy/static.md). Save missing environment variables and redeploy.

## The tunnel is connected but the URL fails

Check the local app first. For [Cloudflare](start/cloudflare.md) confirm both public hostnames, certificate coverage and the dashboard's origin address. Inside Compose the service is `http://caddy:8081`. If the token was exposed, rotate it at Cloudflare and paste the replacement only into the dashboard.

For a [quick tunnel](start/share.md) check that its terminal is running, the URL is current and the Host override matches the app. For [Funnel](start/funnel.md), check the node's status, policy and HTTPS settings. Keep Docker running and the laptop awake.

[Runix guides](../README.md)

# Tailscale Funnel

Another way to publish apps from a machine with no public IP, through your Tailscale tailnet instead of a domain on Cloudflare. Funnel gives each device exactly one public name, `https://<device>.<tailnet>.ts.net`, with no wildcard subdomains and no custom domains. So Runix runs one small Tailscale node (a `tailscale/tailscale` container) for each app you publish, and one for the dashboard if you want it public too. Each node counts as a device in your tailnet. Funnel works in every mode and next to a Cloudflare Tunnel; the app keeps its usual address as well.

1. In the Tailscale admin console, under DNS, turn on MagicDNS and HTTPS certificates.
2. In Access controls, allow Funnel for Runix's nodes and let admins own their tag:

   ```json
   "nodeAttrs": [
     { "target": ["autogroup:member", "tag:runix"], "attr": ["funnel"] }
   ],
   "tagOwners": { "tag:runix": ["autogroup:admin"] }
   ```

3. Under Settings → Keys, generate an auth key that is reusable, tagged `tag:runix` and not ephemeral.
4. In Runix, open Settings → Tailscale Funnel, paste the key only there, then choose an app (or the dashboard) and publish it. The machine name defaults to the app's slug; Tailscale adds a suffix if the name is taken. Runix shows the node's address once it has joined, and why it has not if something is wrong (a bad key, Funnel not allowed by the policy, HTTPS certificates off).

Each node forwards to Caddy: apps to the same origin as the Cloudflare connector (`http://localhost:8081`, `http://caddy:8081` with Compose), where the proxy finds the app by the node's name; the dashboard to a dashboard-only origin on port 8082. Neither port is published outside the machine. A node keeps its identity in a Docker volume, so the key is only used when it first joins; removing a publication (or its project) logs the node out of the tailnet and deletes the volume. Funnel traffic is subject to Tailscale's bandwidth limits.

To check public access, open the app URL from a device outside your tailnet. With the [CLI](../development.md#verify-public-hostnames), sign in as an admin and run `runix verify funnel shop "Shop home"`. Replace `shop` with your app's slug and `Shop home` with text from its public home page HTML.

[Runix guides](../../README.md)

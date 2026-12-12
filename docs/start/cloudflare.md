# Laptop with a Cloudflare domain

Use a domain on Cloudflare when your laptop has no public IP. Choose a base domain with certificate coverage for the dashboard and its app hosts. For example, `example.com` and `*.example.com` cover `shop.example.com`. A deeper hostname like `shop.runix.example.com` needs additional certificate coverage.

From the [checkout](../compose.md), replace `example.com` with your domain.

**Windows PowerShell**

```powershell
.\install.ps1 -Mode tunnel -Domain example.com
```

**Linux or macOS**

```sh
sh install.sh --mode tunnel --domain example.com
```

1. Open the [local dashboard](../compose.md#first-admin) on the laptop. Choose **Your domain** during setup or open **Settings → Network**. Select Cloudflare Tunnel and enter your base domain.
2. In Cloudflare Zero Trust, create a cloudflared tunnel under **Networks → Tunnels**. Copy its token directly into **Settings → Cloudflare Tunnel** in Runix. Never send it in chat. If it was exposed, rotate it in Cloudflare and replace it in Runix.
3. Wait for **Connected**. Configure public hostnames for `example.com` and `*.example.com` in Cloudflare. Use the origin Runix shows for both, normally `http://caddy:8081` in Compose or `http://localhost:8081` on a native host. Leave the original Host header intact.
4. From another network, check `https://example.com/api/health` and a deployed app. A connected tunnel still needs the public hostnames and DNS records.

To check the whole route with the [CLI](../development.md#verify-public-hostnames), sign in as an admin and run `runix verify cloudflare shop "Shop home"`. Replace `shop` with your app's slug and `Shop home` with text from its public home page HTML.

For a [custom domain](../domains.md), add its hostname to the tunnel as well. Runix checks reachability through the tunnel because proxied DNS points to Cloudflare.

[Runix guides](../../README.md)

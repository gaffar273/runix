# A temporary public link without a domain

Use a Cloudflare quick tunnel for short demos. Anyone with the URL can visit the app. Keep sensitive data and production traffic off this link.

1. [Start Runix](../compose.md) and [deploy an app](../deploy/static.md) on the local server. Check its local address.
2. As a server admin who manages the project, open **Configuration → General** and choose **Get a public link**. Confirm you want to make the app public. This requires no Cloudflare account or token.
3. Once connected, copy the HTTPS link and test it on another network. Leave Docker running and the machine awake. Redeploying the app keeps the same link. Restarting the connector changes the URL.
4. Choose **Stop sharing** when the demo ends. **Settings → Hosting status** lists active links.

With the [CLI](../deploy/cli.md), select the server and replace `hello` with your project slug. Repeat the first command to retrieve the current link.

```sh
runix share hello
runix share hello --stop
```

The connector sends the project's hostname to Caddy on its internal port 8081. A native installation needs that origin configured. SSH projects and preview deployments do not support quick links. For a stable name use [Tailscale Funnel](funnel.md) or [your own domain](cloudflare.md).

[Runix guides](../../README.md)

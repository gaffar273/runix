# Laptop on your local network

Start Docker and open the [Runix checkout](../compose.md). Use `ipconfig` on Windows, `ip -4 addr` on Linux or `ipconfig getifaddr en0` on macOS to find the laptop's LAN IPv4 address. For `192.168.1.20` use `192-168-1-20.sslip.io`. Substitute your address below.

**Windows PowerShell**

```powershell
.\install.ps1 -Mode lan -Domain 192-168-1-20.sslip.io
```

**Linux or macOS**

```sh
sh install.sh --mode lan --domain 192-168-1-20.sslip.io
```

Open the [local dashboard](../compose.md#first-admin) on the laptop. Choose **Local network** during setup or change the base domain in **Settings → Network**.

[Deploy a static site](../deploy/static.md) with slug `hello`. On a phone connected to the same Wi-Fi, open `http://hello.192-168-1-20.sslip.io`. A DHCP reservation keeps that address stable. If the IP works but names fail, check [local DNS](../troubleshooting.md).

LAN mode serves plain HTTP. Keep it on a trusted network. For a visitor outside your network, try a [temporary public link](share.md).

[Runix guides](../../README.md)

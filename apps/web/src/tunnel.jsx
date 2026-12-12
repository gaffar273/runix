import React, { useEffect, useState } from "react";
import { api, useMe } from "./auth.jsx";

const statusLabels = {
  connected: "Connected",
  connecting: "Connecting…",
  error: "Not connected",
  stopped: "Not running",
};

/** Settings → Cloudflare Tunnel: public HTTPS for a machine with no public IP. Admins only. */
export function TunnelSettings() {
  const user = useMe();
  const [data, setData] = useState(null);
  const [token, setToken] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const isAdmin = user?.admin;

  async function load() {
    try { setData(await api("/admin/tunnel")); }
    catch (err) { setError(err.message); }
  }
  useEffect(() => { if (isAdmin) load(); }, [isAdmin]);
  // While the connector starts, check again every few seconds.
  useEffect(() => {
    if (data?.tunnel?.status !== "connecting") return;
    const timer = setTimeout(load, 3000);
    return () => clearTimeout(timer);
  }, [data]);
  if (!isAdmin) return null;

  async function run(action) {
    setBusy(true);
    setError("");
    try { await action(); await load(); }
    catch (err) { setError(err.message); }
    finally { setBusy(false); }
  }

  const save = event => {
    event.preventDefault();
    run(async () => { await api("/admin/tunnel", "PUT", { token }); setToken(""); });
  };
  const remove = () => {
    if (!confirm("Remove the tunnel? Sites reached through it stop answering.")) return;
    run(() => api("/admin/tunnel", "DELETE"));
  };

  const tunnel = data?.tunnel;
  return <section className="card editor">
    <h2>Cloudflare Tunnel</h2>
    <p className="empty">Public HTTPS URLs for a machine with no public IP address, such as a laptop or a home server
      behind a router. No ports need to be opened. Traffic goes through Cloudflare, which also handles HTTPS.</p>
    {error && <p role="alert">{error}</p>}
    {data && data.mode !== "tunnel" && <p className="empty">This server runs in <strong>{data.mode}</strong> mode,
      so app links still use {data.mode === "lan" ? "plain HTTP" : "this server's own certificates"}. If the tunnel is how
      visitors reach it, choose Cloudflare Tunnel in <a href="#settings/network">Settings → Network</a>.</p>}

    {tunnel && <>
      <dl className="details">
        <div><dt>Status</dt><dd><span className={"dns dns-" + (tunnel.status === "connected" ? "ok" : tunnel.status === "connecting" ? "unknown" : "elsewhere")}>
          {statusLabels[tunnel.status]}</span> <small className="empty">{tunnel.detail}</small></dd></div>
        <div><dt>Tunnel</dt><dd><code>{tunnel.id}</code></dd></div>
      </dl>
      <div className="actions">
        <button type="button" className="quiet" disabled={busy} onClick={load}>Check again</button>
        <button type="button" className="quiet" disabled={busy} onClick={remove}>Remove tunnel</button>
      </div>
    </>}

    {data && <div className="dnsHelp">
      <h3>{tunnel ? "Public hostnames" : "Set up"}</h3>
      <ol className="steps">
        {!tunnel && <li>In Cloudflare, open Zero Trust → Networks → Tunnels and create a tunnel (type cloudflared).
          Copy the token from the install command it shows.</li>}
        <li>In the tunnel's <em>Public hostnames</em>, add these, each with service <code>{data.origin}</code>:
          {data.hostnames.length
            ? <ul>{data.hostnames.map(name => <li key={name}><code>{name}</code></li>)}</ul>
            : <> the dashboard's domain and a wildcard for apps (this server has no base domain yet).</>}
          Custom domains of projects are added there the same way.</li>
        {data.hostnames.length > 0 && data.hostnames[0].split(".").length > 2 && <li>Cloudflare's free certificate covers
          one level of subdomains. For <code>{data.hostnames[1]}</code> to get HTTPS, use a base domain directly under
          your zone (for example <code>example.com</code> or <code>apps.example.com</code> with Advanced Certificate Manager).</li>}
        <li>Paste the token only in this dashboard. If you shared it in a chat or log, rotate it in Cloudflare
          and enter the new token here.</li>
      </ol>
    </div>}

    {data && <form className="domainAdd" onSubmit={save}>
      <label>{tunnel ? "Rotate token · paste the new token from Cloudflare" : "Tunnel token"}
        <input required type="password" autoComplete="off" placeholder="eyJhIjoi…" value={token} disabled={busy}
          onChange={event => setToken(event.target.value)} /></label>
      <button disabled={busy}>{busy ? "Starting…" : tunnel ? "Replace token" : "Connect"}</button>
    </form>}
  </section>;
}

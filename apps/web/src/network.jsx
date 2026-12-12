import { SettingsSection } from "./coolify/settings.jsx";
import React, { useEffect, useState } from "react";
import { Cloud, Globe, Wifi } from "lucide-react";
import { api } from "./auth.jsx";

const choices = [
  ["lan", Wifi, "Local network", "Use this computer or a trusted Wi-Fi network."],
  ["share", Cloud, "Public link", "Share one app with a temporary HTTPS link."],
  ["domain", Globe, "Your domain", "Use a public server or a Cloudflare Tunnel."],
];

export function NetworkSettings({ wizard = false }) {
  const [data, setData] = useState(null);
  const [mode, setMode] = useState("lan");
  const [domain, setDomain] = useState("");
  const [choice, setChoice] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);

  function populate(result) {
    setData(result);
    setMode(result.mode);
    setDomain(result.baseDomain);
  }
  useEffect(() => {
    let active = true;
    api("/admin/network").then(result => {
      if (!active) return;
      populate(result);
      setChoice(result.mode === "lan" ? "lan" : "domain");
    }, err => { if (active) setError(err.message); });
    return () => { active = false; };
  }, []);

  const sharing = wizard && choice === "share";
  const changed = data && !sharing && (mode !== data.mode || domain.trim().toLowerCase() !== data.baseDomain);
  async function apply(reset) {
    setError("");
    setSaved(false);
    const update = { mode, baseDomain: domain.trim().toLowerCase() };
    if ((reset || changed) && !confirm("Change the dashboard and local app addresses? Existing quick links may get new URLs. Keep the local dashboard open for recovery.")) return;
    setBusy(true);
    try {
      if (reset || changed) populate(await api("/admin/network", reset ? "DELETE" : "PUT", reset ? undefined : update));
      setSaved(true);
    } catch (err) { setError(err.message); }
    finally { setBusy(false); }
  }
  function choose(next) {
    setChoice(next);
    setMode(next === "domain" ? (data.mode === "lan" ? "tunnel" : data.mode) : "lan");
    setDomain(next === "domain" && data.baseDomain === "localhost" ? "" : data.baseDomain);
    setError("");
  }
  return <form onSubmit={event => { event.preventDefault(); apply(false); }}>
    <SettingsSection title={wizard ? "How will visitors reach your apps?" : "Network"}>
    {error && <p role="alert">{error}</p>}
    {!data && !error && <p>Loading network settings…</p>}
    {data && <>
      {wizard && !saved && <div className="networkChoices">
        {choices.map(([value, Icon, title, hint]) => <button key={value} type="button" className="quiet" disabled={busy}
          aria-pressed={choice === value} onClick={() => choose(value)}>
          <Icon aria-hidden="true" /><strong>{title}</strong><small>{hint}</small>
        </button>)}
      </div>}
      {(!wizard || saved) && <dl className="details">
        <div><dt>Dashboard</dt><dd><a target="_blank" rel="noreferrer" href={data.url}>{data.url} ↗</a></dd></div>
        {data.localDashboard && <div><dt>Recovery address on the host</dt><dd><code>{data.localDashboard}</code></dd></div>}
      </dl>}
      {!data.editable && <p className="empty">This host uses service and Caddy configuration files. Live network changes are available with Docker Compose.</p>}
      {sharing && <p>Deploy an app, then choose <strong>General → Get a public link</strong>.
        Anyone with the URL can visit. The address changes when its tunnel restarts. Nothing is published yet.</p>}
      {!sharing && data.editable && !(wizard && saved) && <fieldset disabled={busy} onChange={() => setSaved(false)}>
        {(!wizard || choice === "domain") && <label>Network mode
          <select value={mode} onChange={event => setMode(event.target.value)}>
            {!wizard && <option value="lan">LAN · HTTP</option>}
            <option value="tunnel">Cloudflare Tunnel · HTTPS</option>
            <option value="public">Public server · HTTPS with Caddy</option>
          </select></label>}
        <label>Base domain<input required value={domain} spellCheck="false" maxLength="253"
          placeholder={mode === "lan" ? "localhost" : "example.com"} onChange={event => setDomain(event.target.value)} /></label>
        <small className="empty">{mode === "lan"
          ? "Use localhost on this computer. For Wi-Fi, use a name such as 192-168-1-20.sslip.io with your host’s LAN address. Other devices can still access the published ports by IP."
          : mode === "tunnel" ? "Configure both the base domain and wildcard app hostname in Cloudflare. This changes routing only."
          : "Point the domain and wildcard DNS records at this server. Caddy needs public ports 80 and 443."}</small>
        {!wizard && <small className="empty">Applies to this server and all its local apps. Dashboard settings take precedence over runix.env until reset.</small>}
      </fieldset>}
      {saved && <p role="status">{sharing ? "Ready to deploy your first app." : "Network settings saved. Sign in again if you open the new address."}</p>}
      <div className="actions">
        {wizard && (saved || !data.editable) ? <>
          {!sharing && data.mode === "tunnel" && <a href="#settings/cloudflare">Connect Cloudflare</a>}
          <a href="#new">Create a project</a><a href="#overview">Go to dashboard</a>
        </> : <>
          {data.editable && <button disabled={busy || (!wizard && !changed)}>{busy ? "Applying…" : wizard ? "Continue" : "Apply changes"}</button>}
          {!wizard && data.override && <button type="button" className="quiet" disabled={busy} onClick={() => apply(true)}>Restore runix.env</button>}
          {wizard && <a href="#overview">Skip for now</a>}
        </>}
      </div>
    </>}
  </SettingsSection></form>;
}

// React adaptation of Coolify d79e91c application/domains and domain-row
// (Andras Bacsai, Apache-2.0). Runix supplies routing, DNS and verification.
import React, { useEffect, useState } from "react";
import { ExternalLink, Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";
import { api } from "../auth.jsx";
import { ResourceDialog } from "../resources.jsx";
import { CopyButton, SettingsSection } from "./settings.jsx";

function dnsText(dns) {
  if (dns?.status === "ok") return "DNS points here";
  if (dns?.status === "elsewhere") return "Points elsewhere · " + dns.addresses.join(", ");
  if (dns?.status === "missing") return "No DNS record yet";
  return "DNS unchecked";
}

function Record({ type, name, value }) {
  return <div className="record">
    <strong>{type}</strong><code>{name}</code><code>{value}</code>
    <CopyButton text={value} label={type + " value"} />
  </div>;
}

function DnsSetup({ target }) {
  if (target.mode === "lan") return <SettingsSection title="Local network DNS">
    <p>This server uses HTTP on your local network. Point an A record at its local IP in your router’s DNS or add the hostname to your device’s hosts file.</p>
  </SettingsSection>;
  if (target.mode === "tunnel") return <SettingsSection title="Cloudflare Tunnel">
    <p>Add the domain as a public hostname in the same Cloudflare account and tunnel as your other apps. Use the same service and add any www redirects too.</p>
    {target.cname ? <>
      <p className="empty">If Cloudflare hasn’t added the record automatically, create a proxied CNAME. Cloudflare handles HTTPS.</p>
      <Record type="CNAME" name="app or @" value={target.cname} />
    </> : <p>An administrator can connect the tunnel in <a href="#settings/cloudflare">Settings</a>.</p>}
  </SettingsSection>;
  return <SettingsSection title="DNS records">
    <p>Choose one record at your DNS provider. Use @ for the root or replace app with your subdomain. CNAME is for subdomains only.</p>
    {target.addresses.map(address => <Record key={address} type={address.includes(":") ? "AAAA" : "A"} name="app or @" value={address} />)}
    {target.cname && <Record type="CNAME" name="app" value={target.cname} />}
    <p className="empty">Add a matching record for www if you redirect it. Keep Cloudflare set to DNS only until the check passes. HTTPS starts on the first visit.</p>
  </SettingsSection>;
}

export function Domains({ project }) {
  const endpoint = "/projects/" + project.id + "/domains";
  const [data, setData] = useState(null);
  const [query, setQuery] = useState("");
  const [dialog, setDialog] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function load(signal) {
    setBusy(true);
    setError("");
    try {
      const result = await api(endpoint, "GET", undefined, undefined, signal);
      if (!Array.isArray(result?.domains) || !result.target?.mode || !Array.isArray(result.target.addresses))
        throw new Error("Could not read the domain configuration.");
      setData(result);
    } catch (err) { if (!signal?.aborted) setError(err.message); }
    finally { if (!signal?.aborted) setBusy(false); }
  }
  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal);
    return () => controller.abort();
  }, [endpoint]);

  function open(action, domain) {
    setError("");
    setDialog({ action, hostname: domain?.hostname ?? "", redirectWww: domain?.www?.redirect ?? false });
  }
  function close() { setDialog(null); setError(""); }
  const adding = dialog?.action === "Add";
  const removing = dialog?.action === "Remove";
  async function submit(event) {
    event.preventDefault();
    setBusy(true);
    setError("");
    const { hostname, redirectWww } = dialog;
    try {
      if (adding) await api(endpoint, "POST", { hostname: hostname.trim(), redirectWww });
      else await api(endpoint + "/" + encodeURIComponent(hostname), removing ? "DELETE" : "PATCH", removing ? undefined : { redirectWww });
      close();
      setQuery("");
      await load();
    } catch (err) { setError(err.message); setBusy(false); }
  }
  const target = data?.target;
  const defaultDomain = { hostname: project.url.replace(/^https?:\/\//, "").replace(/\/$/, ""), primary: true };
  const rows = [defaultDomain, ...(data?.domains ?? [])].filter(d =>
    [d.hostname, d.www?.hostname].some(name => name?.toLowerCase().includes(query.trim().toLowerCase())));
  return <>
    <SettingsSection title="Domains" actions={<>
      <button className="quiet" disabled={busy} onClick={() => load()}><RefreshCw />{busy ? "Checking…" : "Check DNS"}</button>
      <button disabled={busy || !target} onClick={() => open("Add")}><Plus />Add domain</button>
    </>}>
      <input type="search" aria-label="Search domains" placeholder="Search domains…" value={query} onChange={e => setQuery(e.target.value)} />
      {!dialog && error && <p role="alert">{error} <button className="quiet" onClick={() => load()}>Retry</button></p>}
      <div className="domainsTable">
        <div className="data-table-header domainGrid"><span>Domain</span><span>Protocol</span><span>DNS status</span><span>Redirect</span><span>Actions</span></div>
        {!rows.length && <p className="empty">No matching domains.</p>}
        {rows.map(domain => {
          const { primary, hostname, verified, dns, www, verification, taken } = domain;
          const url = primary ? project.url : (target.mode === "lan" ? "http://" : "https://") + hostname +
            (project.http_port && project.http_port !== 80 ? ":" + project.http_port : "");
          return <div key={hostname} className="domainEntry">
            <div className="data-table-row domainGrid">
              <div className="domainName"><a href={url} target="_blank" rel="noreferrer">{hostname} <ExternalLink /></a>
                {primary && <span className="total">Default</span>}</div>
              <span>{url.startsWith("https:") ? "HTTPS" : "HTTP"}</span>
              <span className={"dns dns-" + (verified ? dns?.status : primary ? "unknown" : "elsewhere")}>
                {primary ? "Managed by Runix" : taken ? "Claimed by another project" : verified ? dnsText(dns) : "Awaiting verification"}
              </span>
              <span>{www?.redirect ? www.blocked ? "Blocked" : "From " + www.hostname : "No redirect"}</span>
              <div className="rowActions">
                <CopyButton text={url} label={hostname} />
                {!primary && <>
                  {www && !taken && <button className="bare" title="Edit domain" aria-label={"Edit " + hostname} disabled={busy} onClick={() => open("Edit", domain)}><Pencil /></button>}
                  <button className="bare" title="Remove domain" aria-label={"Remove " + hostname} disabled={busy} onClick={() => open("Remove", domain)}><Trash2 /></button>
                </>}
              </div>
            </div>
            {verification && !taken && <div className="verifyHelp">
              <p>Add this record to prove ownership. Then check DNS again.</p>
              <Record {...verification} />
            </div>}
            {www?.redirect && (www.blocked ? <p role="alert">{www.hostname} already serves a separate domain.</p> :
              verified && www.dns && <p className="empty">{www.hostname} · {dnsText(www.dns)}</p>)}
          </div>;
        })}
      </div>
      {project.server_id && <p className="empty">Routes refresh on {project.server_name} every minute. Use Check server for an immediate refresh.</p>}
    </SettingsSection>
    {target && <DnsSetup target={target} />}
    {dialog && <ResourceDialog title={dialog.action + " domain"} busy={busy} onClose={close}>
      <form className="editor" onSubmit={submit}>
        {removing ? <p>Remove <strong>{dialog.hostname}</strong>? It will stop serving {project.name} immediately.</p> : <>
          <label>Domain<input required readOnly={!adding} autoCapitalize="none" spellCheck="false" placeholder="app.example.com" value={dialog.hostname}
            onChange={e => setDialog({ ...dialog, hostname: e.target.value })} /></label>
          <label className="wwwToggle"><input type="checkbox" checked={dialog.redirectWww}
            onChange={e => setDialog({ ...dialog, redirectWww: e.target.checked })} />Redirect the matching www or non-www address here</label>
        </>}
        {error && <p role="alert">{error}</p>}
        <div className="formActions"><button type="button" className="quiet" disabled={busy} onClick={close}>Cancel</button>
          <button className={removing ? "danger" : ""} disabled={busy}>{adding ? "Add domain" : removing ? "Remove domain" : "Save changes"}</button>
        </div>
      </form>
    </ResourceDialog>}
  </>;
}

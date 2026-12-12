import React, { useEffect, useState } from "react";
import { api, useMe } from "./auth.jsx";

const statusLabels = {
  connected: "Public",
  connecting: "Connecting…",
  error: "Not public",
  stopped: "Not running",
};

const policySnippet = `"nodeAttrs": [
  { "target": ["autogroup:member", "tag:runix"], "attr": ["funnel"] }
],
"tagOwners": { "tag:runix": ["autogroup:admin"] }`;

/**
 * Settings → Tailscale Funnel: public HTTPS through the admin's tailnet, for a machine with no
 * public IP. Funnel serves one name per device, so every published app gets a node of its own.
 */
export function FunnelSettings() {
  const user = useMe();
  const [data, setData] = useState(null);
  const [projects, setProjects] = useState([]);
  const [authKey, setAuthKey] = useState("");
  const [target, setTarget] = useState("");
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const isAdmin = user?.admin;

  async function load() {
    try {
      const [funnel, list] = await Promise.all([api("/admin/tailscale"), api("/projects")]);
      setData(funnel);
      setProjects(list.filter(p => !p.server_id && !p.preview_number && ["owner", "admin"].includes(p.role)));
    } catch (err) { setError(err.message); }
  }
  useEffect(() => { if (isAdmin) load(); }, [isAdmin]);
  // While a node joins the tailnet, check again every few seconds.
  useEffect(() => {
    if (!data?.funnels.some(funnel => funnel.status === "connecting" || (funnel.status === "connected" && !funnel.url))) return;
    const timer = setTimeout(load, 4000);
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

  const saveKey = event => {
    event.preventDefault();
    run(async () => { await api("/admin/tailscale", "PUT", { authKey }); setAuthKey(""); });
  };
  const disconnect = () => {
    if (!confirm("Turn off Tailscale Funnel? Every node leaves the tailnet and its URL stops answering.")) return;
    run(() => api("/admin/tailscale", "DELETE"));
  };
  const publish = event => {
    event.preventDefault();
    run(async () => {
      await api("/admin/tailscale/funnels", "POST", { projectId: target === "dashboard" ? null : target, name: name.trim() || undefined });
      setTarget("");
      setName("");
    });
  };
  const unpublish = funnel => {
    if (!confirm(`Stop publishing ${funnel.project ? funnel.project.name : "the dashboard"} through Funnel?`)) return;
    run(() => api("/admin/tailscale/funnels/" + encodeURIComponent(funnel.name), "DELETE"));
  };

  const published = new Set(data?.funnels.map(funnel => funnel.project?.id ?? "dashboard") ?? []);
  const choices = [{ id: "dashboard", label: "The dashboard", slug: "runix" },
    ...projects.map(project => ({ id: project.id, label: project.name, slug: project.slug }))]
    .filter(choice => !published.has(choice.id));
  const suggested = choices.find(choice => choice.id === target)?.slug ?? "";

  return <section className="card editor">
    <h2>Tailscale Funnel</h2>
    <p className="empty">Another way to get public HTTPS URLs without a public IP address. Each published app gets its own
      address, <code>https://&lt;name&gt;.&lt;your-tailnet&gt;.ts.net</code>, because Funnel gives every device a single name.
      Custom domains do not work through Funnel; use Cloudflare Tunnel for those.</p>
    {error && <p role="alert">{error}</p>}

    {data?.configured && <>
      {data.funnels.length > 0 ? <table className="funnels">
        <thead><tr><th>Publishes</th><th>Address</th><th>Status</th><th></th></tr></thead>
        <tbody>{data.funnels.map(funnel => <tr key={funnel.name}>
          <td>{funnel.project ? funnel.project.name : <em>Dashboard</em>}</td>
          <td>{funnel.url ? <a href={funnel.url} target="_blank" rel="noreferrer">{funnel.url.replace("https://", "")}</a>
            : <small className="empty">{funnel.name} (waiting for its name)</small>}</td>
          <td><span className={"dns dns-" + (funnel.status === "connected" ? "ok" : funnel.status === "connecting" ? "unknown" : "elsewhere")}>
            {statusLabels[funnel.status]}</span> <small className="empty">{funnel.detail}</small></td>
          <td><button type="button" className="quiet" disabled={busy} onClick={() => unpublish(funnel)}>Remove</button></td>
        </tr>)}</tbody>
      </table> : <p className="empty">Nothing is published through Funnel yet.</p>}

      {choices.length > 0 && <form className="domainAdd" onSubmit={publish}>
        <label>Publish
          <select required value={target} disabled={busy} onChange={event => setTarget(event.target.value)}>
            <option value="">Choose…</option>
            {choices.map(choice => <option key={choice.id} value={choice.id}>{choice.label}</option>)}
          </select></label>
        <label>Machine name
          <input placeholder={suggested || "name"} value={name} disabled={busy} pattern="[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?"
            onChange={event => setName(event.target.value.toLowerCase())} /></label>
        <button disabled={busy || !target}>{busy ? "Starting…" : "Publish"}</button>
      </form>}
      <div className="actions">
        <button type="button" className="quiet" disabled={busy} onClick={load}>Check again</button>
        <button type="button" className="quiet" disabled={busy} onClick={disconnect}>Turn off Funnel</button>
      </div>
    </>}

    {data && <div className="dnsHelp">
      <h3>{data.configured ? "Tailnet setup" : "Set up"}</h3>
      <ol className="steps">
        <li>In the Tailscale admin console, under <em>DNS</em>, turn on MagicDNS and HTTPS certificates.</li>
        <li>In <em>Access controls</em>, allow Funnel for the devices Runix adds and let admins own their tag:
          <pre className="commands"><code>{policySnippet}</code></pre></li>
        <li>In <em>Settings → Keys</em>, generate an auth key that is <strong>reusable</strong>, tagged <code>tag:runix</code>,
          and (so devices stay) not ephemeral. Each published app joins with it as a separate device.</li>
        {!data.configured && <li>Paste the key here, then choose what to publish.</li>}
      </ol>
    </div>}

    {data && <form className="domainAdd" onSubmit={saveKey}>
      <label>{data.configured ? "Replace the auth key" : "Auth key"}
        <input required type="password" autoComplete="off" placeholder="tskey-auth-…" value={authKey} disabled={busy}
          onChange={event => setAuthKey(event.target.value)} /></label>
      <button disabled={busy}>{busy ? "Saving…" : data.configured ? "Replace" : "Save"}</button>
    </form>}
  </section>;
}

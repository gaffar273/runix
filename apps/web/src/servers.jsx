import { SettingsSection } from "./coolify/settings.jsx";
import { PageHeader, ResourceDialog } from "./resources.jsx";
import { ArrowUpRight, HardDrive, KeyRound, Network, Plus, Server } from "lucide-react";
import React, { useEffect, useState } from "react";
import { api, deleteWithServer, useMe } from "./auth.jsx";
import { copyTextToClipboard } from "./coolify/clipboard.js";
import { HostMetrics } from "./Metrics.jsx";

export function ServerPicker({ mode }) {
  const admin = useMe()?.admin;
  const [servers, setServers] = useState([]);
  const [error, setError] = useState("");
  useEffect(() => {
    if (admin) api("/servers").then(setServers, err => setError(err.message));
  }, [admin]);
  if (!admin) return null;
  if (error) return <p role="alert">{error}</p>;
  if (mode === "serverless") return <p className="empty">Serverless projects use the local proxy.</p>;
  return <label>Deployment server
    <select name="serverId">
      <option value="">Local server</option>
      {servers.map(s => <option key={s.id} value={s.id} disabled={!s.docker_version || !!s.error}>
        {s.name} · {s.domain}{(!s.docker_version || s.error) && " (check required)"}
      </option>)}
    </select>
    <small className="empty">All releases stay on this server. <a href="#servers">Manage servers</a></small>
  </label>;
}

const size = bytes => (Number(bytes) / 2 ** 30).toFixed(1) + " GiB";

export function Servers({ projects }) {
  const [query, setQuery] = useState("");
  const [rows, setRows] = useState(null);
  const local = projects.filter(p => !p.server_id);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [adding, setAdding] = useState(false);
  const [https, setHttps] = useState(true);
  const [selected, setSelected] = useState("");
  async function load() {
    try { setRows(await api("/servers")); }
    catch (err) { setError(err.message); }
  }
  useEffect(() => {
    load();
    const timer = setInterval(load, 30000);
    return () => clearInterval(timer);
  }, []);
  async function run(id, action) {
    setBusy(id);
    setError("");
    try { await action(); }
    catch (err) { setError(err.message); }
    finally { await load(); setBusy(""); }
  }
  function submit(event) {
    event.preventDefault();
    const fields = Object.fromEntries(new FormData(event.currentTarget));
    run("create", async () => {
      const server = await api("/servers", "POST", { ...fields, https, fingerprint: fields.fingerprint.trim() });
      setSelected(server.id);
      setAdding(false);
    });
  }
  function remove(s) {
    if (confirm("Remove " + s.name + " from Runix? Remove its public key from authorized_keys afterwards.")) {
      run(s.id, () => deleteWithServer("/servers/" + s.id));
    }
  }
  const filtered = rows?.filter(s => [s.name, s.host, s.domain].some(value => value.toLowerCase().includes(query.trim().toLowerCase())));
  return <>
    <PageHeader title="Servers" description="Choose where Runix builds and runs your projects.">
      <button disabled={!!busy} onClick={() => { setError(""); setHttps(true); setAdding(true); }}><Plus />Add server</button>
    </PageHeader>
    <SettingsSection title={<><HardDrive /> Local server <span className="total">Default</span></>} actions={<a href="#settings/hosting">Hosting status <ArrowUpRight /></a>}>
      <p className="empty">New projects run here unless you select a remote server.</p>
      <div className="actions">{local.slice(0, 6).map(p => <a className="actionLink" key={p.id} href={"#project/" + p.id}>{p.name}</a>)}
        {local.length > 6 && <a href="#overview">View projects</a>}
        {!local.length && <a href="#new" className="actionLink"><Plus />New project</a>}</div>
    </SettingsSection>
    <HostMetrics />
    <div className="sectionTitle">
      <h2>Remote servers {rows && <span className="total">{rows.length}</span>}</h2>
      {!!rows?.length && <input type="search" aria-label="Search servers" placeholder="Search servers…" value={query} onChange={event => setQuery(event.target.value)} />}
    </div>
    {!rows && !error && <p className="empty">Loading servers…</p>}
    {rows?.length === 0 && <div className="resourceSteps">
      <div><Server /><h3>Prepare a Linux host</h3><p>Install Docker and give your SSH user access to it without sudo.</p></div>
      <div><Network /><h3>Point your domain</h3><p>Set a wildcard DNS record for app subdomains on the server.</p></div>
      <div><KeyRound /><h3>Connect over SSH</h3><p>Add the server, install the generated public key and check the connection.</p></div>
    </div>}
    {error && !adding && <p role="alert">{error}</p>}
    {adding && <ResourceDialog title="Connect over SSH" busy={!!busy} onClose={() => { setError(""); setAdding(false); }}>
      <form className="editor" onSubmit={submit}>
      <div className="pair">
        <label>Server name<input name="name" required maxLength="80" placeholder="Production" /></label>
        <label>Host or IP address<input name="host" required placeholder="203.0.113.10" /></label>
      </div>
      <div className="pair">
        <label>SSH user<input name="username" required placeholder="deploy" /></label>
        <label>SSH port<input name="port" type="number" min="1" max="65535" required defaultValue="22" /></label>
      </div>
      <label>SSH host fingerprint<input name="fingerprint" required placeholder="SHA256:…" />
        <small className="empty">From a trusted server console, copy the SHA256 field from <code>ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub</code>.</small>
      </label>
      <label>App domain<input name="domain" required placeholder="apps.example.com" />
        <small className="empty">Point a wildcard DNS record for this domain at the server.</small>
      </label>
      <label>Web traffic<select value={https ? "https" : "http"} onChange={e => setHttps(e.target.value === "https")}>
        <option value="https">Automatic HTTPS · ports 80 and 443</option>
        <option value="http">HTTP only · private LAN</option>
      </select></label>
      {!https && <label>HTTP port<input type="number" name="httpPort" min="1" max="65535" required defaultValue="80" /></label>}
      {error && <p role="alert">{error}</p>}
      <div className="actions"><button disabled={!!busy}>Generate SSH key</button>
        <button className="quiet" type="button" disabled={!!busy} onClick={() => { setAdding(false); setError(""); }}>Cancel</button></div>
    </form></ResourceDialog>}
    {!!rows?.length && !filtered.length && <p className="empty">No matching servers.</p>}
    {filtered?.map(s => <SettingsSection key={s.id} title={<><Server /> {s.name}</>} actions={<span className={"deploymentStatus " + (s.error ? "failed" : s.checked_at ? "live" : "queued")}>
          <i />{s.error ? "Check failed" : s.checked_at ? "Online" : "Waiting for SSH key"}</span>}>
      <dl className="details">
        <div><dt>SSH</dt><dd>{s.username}@{s.host}:{s.port}</dd></div>
        <div><dt>Projects</dt><dd>{s.projects}</dd></div>
        <div><dt>Apps</dt><dd>{s.https ? "https" : "http"}://*.{s.domain}{s.http_port !== 80 && ":" + s.http_port}</dd></div>
        {s.docker_version && <><div><dt>Docker</dt><dd>{s.docker_version}</dd></div>
          <div><dt>Root disk</dt><dd>{size(s.disk_available)} free of {size(s.disk_total)}</dd></div></>}
      </dl>
      {s.checked_at && <p className="empty">Last checked {new Date(s.checked_at).toLocaleString()}</p>}
      {s.error && <p role="alert">{s.error}</p>}
      <details open={selected === s.id || !s.docker_version}>
        <summary>SSH public key</summary>
        <p>Append this line to <code>~/.ssh/authorized_keys</code> for {s.username}. The account needs Docker access without sudo.</p>
        <pre className="commands">{s.public_key}</pre>
        <button className="quiet" onClick={() => copyTextToClipboard(s.public_key)}>Copy public key</button>
      </details>
      <p className="empty">Checking the server starts Caddy on {s.https ? "ports 80 and 443" : "port " + s.http_port} and refreshes routes.</p>
      <div className="actions">
        <button disabled={!!busy} onClick={() => run(s.id, async () => {
          await api("/servers/" + s.id + "/check", "POST");
          setSelected("");
        })}>{busy === s.id ? "Working…" : "Check server"}</button>
        <button className="quiet" disabled={!!busy || s.projects > 0} onClick={() => remove(s)}
          title={s.projects > 0 ? "Delete its projects first. This also works when the server is gone." : undefined}>Remove</button>
      </div>
    </SettingsSection>)}
  </>;
}

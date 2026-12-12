import { ServerPicker, Servers } from "./servers.jsx";
import React, { useEffect, useRef, useState } from "react";
import { Metrics } from "./Metrics.jsx";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/geist";
import "./coolify/theme.css";
import { copyTextToClipboard } from "./coolify/clipboard.js";
import "./style.css";
import { Account, AdminSettings, api, AuthGate, KeySettings, logout, runtimeLogsUrl, useMe } from "./auth.jsx";
import { GithubReturn, GithubSettings, RepoPicker, slugify } from "./github.jsx";
import { TunnelSettings } from "./tunnel.jsx";
import { FunnelSettings } from "./funnel.jsx";
import { DatabaseDetail, DatabaseList, engineLabels } from "./databases.jsx";

function ResourceLimitFields({ config, onChange, disabled, compose }) {
  return <fieldset disabled={disabled}>
    <legend>{compose ? "Project limits shared across services" : "Container resource limits"}</legend>
    {[
      ["memoryLimitMb", "Memory (MB)", 64, 4096, 1, compose ? 512 : 256],
      ["cpuLimit", "CPU cores", 0.1, 4, 0.01, 0.5],
      ["pidsLimit", "Process limit", 32, 1024, 1, 128],
    ].map(([name, label, min, max, step, initial]) => <label key={name}>{label}
      <input name={name} type="number" min={min} max={max} step={step} required
        {...(config ? { value: config[name], onChange: event => onChange(name, event.target.value) } : { defaultValue: initial })} />
    </label>)}
  </fieldset>;
}

function ComposeFields({ config, onChange }) {
  const bind = key => config ? { value: config[key], onChange: event => onChange(key, event.target.value) } : {};
  return <fieldset>
    <legend>Docker Compose</legend>
    <div className="pair">
      <label>Public service<input name="composeService" placeholder="Auto-detect" maxLength="63" {...bind("service")} /></label>
      <label>Container port<input name="containerPort" type="number" min="1" max="65535" placeholder="Auto-detect" {...bind("port")} /></label>
    </div>
    <small className="empty">Runix routes traffic to one service. Leave these blank to detect it from ports or expose.
      Other services stay private. Use named volumes for persistent data.</small>
  </fieldset>;
}

/** How to deploy a folder from a computer, with commands for this server. */
function CliDeploy() {
  const origin = location.origin;
  const commands = [
    `npm install -g ${origin}/runix-cli.tgz`,
    `runix login --url ${origin}`,
    "cd my-project",
    "runix deploy",
  ].join("\n");
  return <details className="card editor cliDeploy">
    <summary><strong>Deploy a folder from your computer</strong> <small className="empty">· no Git needed</small></summary>
    <p className="empty">Needs Node.js 20 or newer. The first <code>runix deploy</code> creates the project and remembers it in
      a <code>.runix</code> folder; run it again to ship changes. In a Git repository it follows <code>.gitignore</code>.</p>
    <pre className="commands">{commands}</pre>
    <small className="empty">For a Compose project, use <code>runix deploy --mode compose</code> on the first deploy.</small>
    <button type="button" className="quiet" onClick={() => copyTextToClipboard(commands)}>Copy commands</button>
  </details>;
}

// Adapted from Coolify's project/add-empty.blade.php.
function CreateProject({ onCreate, onCancel }) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState("server");
  const [templates, setTemplates] = useState([]);
  const [template, setTemplate] = useState(null);
  useEffect(() => { api("/compose-templates").then(setTemplates, err => setError(err.message)); }, []);
  function choose(app) {
    setTemplate(app);
    setError("");
    setSlugEdited(false);
    setFields({ name: app?.name ?? "", slug: app?.id ?? "", repoUrl: "", branch: "main" });
    setMode(app ? "compose" : "server");
  }
  const [fields, setFields] = useState({ name: "", slug: "", repoUrl: "", branch: "main" });
  const [slugEdited, setSlugEdited] = useState(false);
  const change = name => event => {
    const value = event.target.value;
    if (name === "slug") setSlugEdited(true);
    setFields(previous => ({ ...previous, [name]: value, ...(name === "name" && !slugEdited && { slug: slugify(value) }) }));
  };
  function pick(repo) {
    const name = repo.fullName.split("/")[1];
    setFields({ name, slug: slugify(name), repoUrl: repo.url, branch: repo.defaultBranch });
    setSlugEdited(false);
  }
  async function submit(event) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const data = Object.fromEntries(new FormData(event.currentTarget));
      if (!data.serverId) delete data.serverId;
      if (!data.containerPort) delete data.containerPort;
      if (template) Object.assign(data, { deploymentMode: "compose", composeTemplate: template.id });
      await onCreate(await api("/projects", "POST", data));
    } catch (err) { setError(err.message); }
    finally { setBusy(false); }
  }
  return <><h1>New project</h1>
    {templates.length > 0 && <section className="card editor">
      <h2>One-click apps</h2>
      <div className="resourceActions templateChoices">
        {templates.map(app => <button key={app.id} className={template?.id === app.id ? "" : "quiet"}
          aria-pressed={template?.id === app.id} disabled={busy} onClick={() => choose(app)}>{app.name}</button>)}
      </div>
      {template && <><small className="empty">{template.memory} MB memory · {template.cpu} CPU · persistent storage.
        Open the app after deployment to set up the first admin account.</small>
        <button className="quiet" onClick={() => choose(null)} disabled={busy}>Use Git or a folder instead</button></>}
    </section>}
    {!template && <>
    <section className="card editor">
      <h2>Import Git repository</h2>
      <RepoPicker onPick={pick} />
    </section>
    <CliDeploy />
    <p className="divider-or">or enter the details yourself</p></>}
    <form className="card editor" onSubmit={submit}>
    <h2>Project details</h2>
    <label>Project name<input name="name" required autoFocus placeholder="Storefront" value={fields.name} onChange={change("name")} /></label>
    <label>Subdomain slug<input name="slug" required maxLength="63" pattern="[a-z0-9]([a-z0-9\-]*[a-z0-9])?" placeholder="storefront" value={fields.slug} onChange={change("slug")} /></label>
    {!template && <><label>Git repository<input name="repoUrl" required placeholder="https://github.com/owner/repo" value={fields.repoUrl} onChange={change("repoUrl")} /></label>
    <div className="pair"><label>Branch<input name="branch" required value={fields.branch} onChange={change("branch")} /></label>
    <label>Deployment mode<select name="deploymentMode" value={mode} onChange={event => setMode(event.target.value)}><option value="server">Server</option><option value="serverless">Serverless</option><option value="static">Static site</option><option value="compose">Docker Compose</option></select></label></div>
    {mode === "compose" && <ComposeFields />}</>}
    <ServerPicker mode={mode} />
    {!template && mode !== "static" && <ResourceLimitFields key={mode} compose={mode === "compose"} disabled={busy} />}
    {mode === "serverless" && <label>Idle timeout (seconds)<input name="idleTimeoutSec" type="number" min="1" max="2147483647" defaultValue="300" required /></label>}
    {error && <p role="alert">{error}</p>}
    <div className="actions"><button disabled={busy}>{template ? "Deploy " + template.name : "Create project"}</button><button className="quiet" type="button" onClick={onCancel}>Cancel</button></div>
  </form></>;
}

const builderLabels = { railpack: "Railpack", node: "Runix's Node.js build", dockerfile: "the repository's Dockerfile", static: "static files" };

/**
 * Install, build and start commands. Each one is optional: an empty field keeps what the build
 * detected (shown as the placeholder), so changing one command keeps the defaults for the others.
 */
function BuildCommandFields({ config, mode, onChange, disabled }) {
  const info = config.buildInfo;
  const fields = [["install", "Install command", "pip install -r requirements.txt"], ["build", "Build command", "npm run build"],
    ...(mode === "static" ? [] : [["start", "Start command", "gunicorn app:app"]])];
  return <fieldset disabled={disabled}>
    <legend>Build and start commands</legend>
    <p className="empty">{info ? <>Last build: <strong>{info.language}</strong>, built with {builderLabels[info.builder] ?? info.builder}.</> :
      "Runix detects these on the first deployment."} Leave a field empty to keep the detected command.
      {info?.builder === "dockerfile" && " This repository has a Dockerfile, which defines the build: these commands are ignored."}</p>
    {fields.map(([name, label, example]) => <label key={name}>{label}
      <input spellCheck="false" maxLength="2000" value={config[name]} onChange={event => onChange(name, event.target.value)}
        placeholder={info?.[name] ? "Detected: " + info[name] : info ? "None detected" : "Detected automatically (for example " + example + ")"} />
    </label>)}
    <small className="empty">Changes apply on the next deployment. Apps should listen on <code>0.0.0.0</code> and the port in <code>$PORT</code>.</small>
  </fieldset>;
}

/** The variables linked databases put into this project's environment (names only). */
function LinkedDatabases({ project }) {
  const [links, setLinks] = useState(null);
  useEffect(() => {
    let current = true;
    api("/projects/" + project.id + "/databases").then(rows => { if (current) setLinks(rows); }, () => {});
    return () => { current = false; };
  }, [project.id]);
  if (!links?.length) return null;
  return <div className="linkedVars">
    <h3>From linked databases</h3>
    {links.map(link => <div className="domainRow" key={link.id}>
      <div><code>{link.env_var}</code> <small className="empty">connection URL of <a href={"#database/" + link.id}>{link.name}</a> ({engineLabels[link.engine]})</small></div>
    </div>)}
    <p className="empty">Set when the app starts. Read the variable in your app; redeploy after linking or unlinking.</p>
  </div>;
}

// Adapted from Coolify's shared environment-variable view and general settings.
function Config({ project, variables }) {
  const compose = project.deployment_mode === "compose";
  const [config, setConfig] = useState(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let current = true;
    api("/projects/" + project.id + "/config").then(data => {
      if (!current) return;
      setConfig({
        port: data.compose_auto_port ? "" : data.container_port, service: data.compose_service ?? "",
        healthCheckPath: data.health_check_path ?? "",
        memoryLimitMb: data.memory_limit_mb, cpuLimit: data.cpu_limit, pidsLimit: data.pids_limit,
        timeout: data.idle_timeout_sec,
        install: data.install_command ?? "", build: data.build_command ?? "", start: data.start_command ?? "",
        buildInfo: data.build_info,
        vars: Object.entries(data.env_vars).map(([key, value]) => ({ id: crypto.randomUUID(), key, value }))
      });
    }).catch(err => { if (current) setError(err.message); });
    return () => { current = false; };
  }, [project.id]);

  async function deleteProject() {
    if (prompt(`Type "${project.slug}" to delete this project and everything it runs.` +
      (compose ? " All data in its named volumes will be deleted." : "")) !== project.slug) return;
    setBusy(true);
    setError("");
    try {
      await api("/projects/" + project.id, "DELETE");
      location.hash = "overview";
    } catch (err) { setError(err.message); setBusy(false); }
  }

  function changeVariable(id, changes) {
    setConfig({ ...config, vars: config.vars.map(variable => variable.id === id ? { ...variable, ...changes } : variable) });
  }

  async function save(event) {
    event.preventDefault();
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const envVars = Object.fromEntries(config.vars.map(({ key, value }) => [key, value]));
      if (variables && Object.keys(envVars).length !== config.vars.length) throw new Error("Use a different name for each variable.");
      const commands = { installCommand: config.install.trim(), buildCommand: config.build.trim() };
      const changes = variables ? { envVars } : project.deployment_mode === "static" ? commands : {
        ...(!project.compose_template && { containerPort: config.port === "" ? null : Number(config.port) }),
        memoryLimitMb: Number(config.memoryLimitMb),
        healthCheckPath: config.healthCheckPath.trim(),
        cpuLimit: Number(config.cpuLimit), pidsLimit: Number(config.pidsLimit),
        ...(compose ? (!project.compose_template && { composeService: config.service.trim() }) :
          { ...commands, startCommand: config.start.trim() }),
      };
      if (!variables && project.deployment_mode === "serverless") changes.idleTimeoutSec = Number(config.timeout);
      await api("/projects/" + project.id + "/config", "PATCH", changes);
      setMessage(!variables && project.deployment_mode === "serverless" ? "Saved." : "Saved. Changes apply on the next deployment.");
    } catch (err) { setError(err.message); }
    finally { setBusy(false); }
  }

  return <form className="card editor" onSubmit={save}>
    <div className="sectionTitle">
      <h2>{variables ? "Environment variables" : "General"}</h2>
      {config && <button disabled={busy}>Save</button>}
    </div>
    {variables && <LinkedDatabases project={project} />}
    {variables && config && <>
      <fieldset disabled={busy}>
        {config.vars.length === 0 && <p className="empty">No environment variables configured.</p>}
        {config.vars.map((variable, index) => <div className="variable" key={variable.id}>
          <label>Name<input required pattern="[^=]+" value={variable.key} placeholder="API_URL" onChange={event => changeVariable(variable.id, { key: event.target.value })} /></label>
          <label>Value<textarea rows="1" spellCheck="false" value={variable.value} onChange={event => changeVariable(variable.id, { value: event.target.value })} /></label>
          <button className="quiet" type="button" aria-label={"Remove variable " + (index + 1)} onClick={() => setConfig({ ...config, vars: config.vars.filter(row => row.id !== variable.id) })}>Remove</button>
        </div>)}
        <button className="quiet" type="button" onClick={() => setConfig({ ...config, vars: [...config.vars, { id: crypto.randomUUID(), key: "", value: "" }] })}>＋ Add variable</button>
      </fieldset>
    </>}
    {!variables && <>
      <dl className="details">
        <div><dt>Name</dt><dd>{project.name}</dd></div>
        <div><dt>Deployment server</dt><dd>{project.server_name || "Local server"}</dd></div>
        <div><dt>Deployment mode</dt><dd>{compose ? "Docker Compose" : project.deployment_mode === "static" ? "Static site" : project.deployment_mode === "serverless" ? "Serverless" : "Server"}</dd></div>
        {config && project.compose_template && <div><dt>Public service</dt><dd>{config.service} · port {config.port}</dd></div>}
      </dl>
      {config && project.deployment_mode === "serverless" && <label>Idle timeout (seconds)<input type="number" min="1" max="2147483647" required value={config.timeout} onChange={event => setConfig({ ...config, timeout: event.target.value })} /></label>}
      {config && compose && !project.compose_template && <ComposeFields config={config}
        onChange={(name, value) => setConfig({ ...config, [name]: value })} />}
      {config && !compose && <BuildCommandFields config={config} mode={project.deployment_mode} disabled={busy}
        onChange={(name, value) => setConfig({ ...config, [name]: value })} />}
      {config && project.deployment_mode !== "static" && <ResourceLimitFields compose={compose} config={config} disabled={busy}
        onChange={(name, value) => setConfig({ ...config, [name]: value })} />}
      {config && !compose && project.deployment_mode !== "static" && <label>Container port<input className="port" type="number" min="1" max="65535" required value={config.port} onChange={event => setConfig({ ...config, port: event.target.value })} /></label>}
      {config && project.deployment_mode !== "static" && <label>Health check path
        <input placeholder="/health (optional)" pattern="/\S*" value={config.healthCheckPath} onChange={event => setConfig({ ...config, healthCheckPath: event.target.value })} />
        <small className="empty">A new version only receives traffic once this path answers 2xx/3xx. Leave empty to wait until the port accepts connections.</small>
      </label>}
    </>}
    {!config && !error && <p>Loading configuration…</p>}
    {error && <p role="alert">{error}</p>}
    {message && <span role="status">{message}</span>}
    {!variables && <div className="dangerZone">
      <h3>Delete project</h3>
      <p className="empty">{compose ? "Deletes all services, named volumes, stored data and deployment history." :
        "Stops the app, deletes its images, static files and deployment history."} This cannot be undone.</p>
      <button type="button" className="danger" disabled={busy} onClick={deleteProject}>Delete {project.name}</button>
    </div>}
  </form>;
}

const dnsLabels = {
  ok: "DNS points here",
  elsewhere: "DNS points to another server",
  missing: "No DNS record yet",
  unknown: "DNS not checked (no base domain)",
};

function Domains({ project }) {
  const [data, setData] = useState(null);
  const [hostname, setHostname] = useState("");
  const [redirectWww, setRedirectWww] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function load() {
    try { setData(await api("/projects/" + project.id + "/domains")); }
    catch (err) { setError(err.message); }
  }
  useEffect(() => { setData(null); load(); }, [project.id]);

  async function add(event) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      await api("/projects/" + project.id + "/domains", "POST", { hostname, redirectWww });
      setHostname("");
      await load();
    } catch (err) { setError(err.message); }
    finally { setBusy(false); }
  }

  async function setRedirect(name, enabled) {
    setBusy(true);
    setError("");
    try {
      await api("/projects/" + project.id + "/domains/" + encodeURIComponent(name), "PATCH", { redirectWww: enabled });
      await load();
    } catch (err) { setError(err.message); }
    finally { setBusy(false); }
  }

  async function remove(name) {
    if (!confirm(`Remove ${name}? It stops serving this app straight away.`)) return;
    setBusy(true);
    setError("");
    try {
      await api("/projects/" + project.id + "/domains/" + encodeURIComponent(name), "DELETE");
      await load();
    } catch (err) { setError(err.message); }
    finally { setBusy(false); }
  }

  const target = data?.target;
  return <section className="card editor">
    <h2>Domains</h2>
    <dl className="details"><div><dt>App URL</dt><dd>
      {project.active_deployment_id ? <a href={project.url} target="_blank" rel="noreferrer">{project.url}</a> : <code>{project.url}</code>}
    </dd></div></dl>

    <h3>Custom domains</h3>
    {project.server_id && <p className="empty">Routes refresh on {project.server_name} every minute. Use Check server for an immediate refresh.</p>}
    {!data && !error && <p>Loading domains…</p>}
    {data && data.domains.length === 0 && <p className="empty">No custom domains yet.</p>}
    {data?.domains.map(domain => <div className="domainRow" key={domain.hostname}>
      <div>
        <a href={(data.target.mode === "lan" ? "http://" : "https://") + domain.hostname + (project.http_port && project.http_port !== 80 ? ":" + project.http_port : "")} target="_blank" rel="noreferrer">{domain.hostname}</a>
        {domain.verified
          ? <small className={"dns dns-" + domain.dns.status}>
              {dnsLabels[domain.dns.status]}{domain.dns.status === "elsewhere" && `: ${domain.dns.addresses.join(", ")}`}
            </small>
          : <small className="dns dns-elsewhere">
              {domain.taken ? "Another project proved ownership of this domain first" : "Waiting for ownership proof: not served yet"}
            </small>}
        {domain.verification && !domain.taken && <div className="verifyHelp">
          <p className="empty">Prove you own this domain: create this record, then check again.</p>
          <table>
            <thead><tr><th>Type</th><th>Name</th><th>Value</th></tr></thead>
            <tbody><tr><td>{domain.verification.type}</td><td><code>{domain.verification.name}</code></td>
              <td><code>{domain.verification.value}</code></td></tr></tbody>
          </table>
          <button type="button" className="quiet" disabled={busy} onClick={load}>Check again</button>
        </div>}
        {domain.www && !domain.taken && <label className="logFollow wwwToggle">
          <input type="checkbox" checked={domain.www.redirect} disabled={busy}
            onChange={event => setRedirect(domain.hostname, event.target.checked)} />
          Redirect <code>{domain.www.hostname}</code> here
        </label>}
        {domain.www?.redirect && (domain.www.blocked
          ? <small className="dns dns-elsewhere">{domain.www.hostname} is served as a domain of its own, so it is not redirected</small>
          : domain.verified && domain.www.dns && <small className={"dns dns-" + domain.www.dns.status}>
              {domain.www.hostname}: {dnsLabels[domain.www.dns.status]}
              {domain.www.dns.status === "elsewhere" && `: ${domain.www.dns.addresses.join(", ")}`}
            </small>)}
      </div>
      <button type="button" className="quiet" disabled={busy} onClick={() => remove(domain.hostname)}>Remove</button>
    </div>)}

    <form className="domainAdd" onSubmit={add}>
      <label>Add a domain<input required placeholder="app.example.com" value={hostname} disabled={busy}
        onChange={event => setHostname(event.target.value)} /></label>
      <button disabled={busy}>Add domain</button>
    </form>
    <label className="logFollow wwwToggle"><input type="checkbox" checked={redirectWww} disabled={busy}
      onChange={event => setRedirectWww(event.target.checked)} />Also redirect the www (or non-www) address to it</label>
    {error && <p role="alert">{error}</p>}

    {target?.mode === "tunnel" && <div className="dnsHelp">
      <h3>DNS setup (Cloudflare Tunnel)</h3>
      <p className="empty">This server is reached through a Cloudflare Tunnel, so the domain must be on Cloudflare,
        in the same account as the tunnel. In the tunnel's settings (Zero Trust → Networks → Tunnels → Public hostnames),
        add the domain with the same service as the other hostnames. Cloudflare creates its DNS record; otherwise create it
        yourself, proxied (orange cloud):</p>
      {target.cname
        ? <table>
            <thead><tr><th>Type</th><th>Name</th><th>Value</th><th>Proxy</th></tr></thead>
            <tbody><tr><td>CNAME</td><td><code>app</code> or <code>@</code></td><td><code>{target.cname}</code></td><td>Proxied</td></tr></tbody>
          </table>
        : <p className="empty">The tunnel is not set up yet: an admin adds it under Settings → Cloudflare Tunnel.</p>}
      <p className="empty">Redirecting the www address? Add it as a public hostname of the tunnel too.
        HTTPS is handled by Cloudflare.</p>
    </div>}
    {target?.mode === "lan" && <div className="dnsHelp">
      <h3>DNS setup (local network)</h3>
      <p className="empty">This server runs in LAN mode: it serves plain HTTP to devices on its network. Point the domain
        at this machine's local IP address (an <code>A</code> record, or an entry in your router's DNS or a device's
        hosts file).</p>
    </div>}
    {target && target.mode !== "tunnel" && target.mode !== "lan" && <div className="dnsHelp">
      <h3>DNS setup</h3>
      <p className="empty">At your domain provider, create one of these records, then wait for DNS to update
        (usually a few minutes). HTTPS is set up automatically on the first visit.</p>
      <table>
        <thead><tr><th>Type</th><th>Name</th><th>Value</th><th>Use for</th></tr></thead>
        <tbody>
          {target.addresses.filter(address => !address.includes(":")).map(address =>
            <tr key={address}><td>A</td><td><code>app</code> or <code>@</code></td><td><code>{address}</code></td><td>Any domain</td></tr>)}
          {target.addresses.filter(address => address.includes(":")).map(address =>
            <tr key={address}><td>AAAA</td><td><code>app</code> or <code>@</code></td><td><code>{address}</code></td><td>Any domain (IPv6)</td></tr>)}
          {target.cname && <tr><td>CNAME</td><td><code>app</code></td><td><code>{target.cname}</code></td><td>Subdomains only, not the root domain</td></tr>}
        </tbody>
      </table>
      <p className="empty">Redirecting the www address? Create the same record for it too
        (for example <code>www</code> next to <code>@</code>).</p>
      <p className="empty">Using Cloudflare? Set the record to “DNS only” (grey cloud) until the domain shows “DNS points here”.</p>
    </div>}
  </section>;
}

const configurationSections = [
  ["", "General"],
  ["domains", "Domains"],
  ["environment", "Environment variables"],
  ["source", "Git source"],
  ["webhooks", "Webhooks"]
];

// Adapted from Coolify's application/configuration.blade.php.
function ProjectConfiguration({ project, section }) {
  const settingsLink = "#project/" + project.id + "/settings";
  let content;
  if (section === "domains") {
    content = <Domains project={project} />;
  } else if (section === "source" && project.compose_template) {
    content = <section className="card editor"><h2>One-click app</h2>
      <p>Deploy recreates the <code>{project.compose_template}</code> stack and reuses its named volumes.</p></section>;
  } else if (section === "source") {
    content = <section className="card editor">
      <h2>Git source</h2>
      <dl className="details">
        <div><dt>Repository</dt><dd>{project.repo_url ? <code>{project.repo_url}</code> :
          <>None: this project is deployed by uploading a folder with <code>runix deploy</code>. Deploy rebuilds the last upload.</>}</dd></div>
        <div><dt>Branch</dt><dd><code>{project.branch}</code></dd></div>
      </dl>
    </section>;
  } else if (section === "webhooks") {
    const endpoint = new URL("/webhooks/github", location.origin).href;
    content = <section className="card editor">
      <h2>GitHub webhook</h2>
      <label>Payload URL<input readOnly value={endpoint} onFocus={event => event.currentTarget.select()} /></label>
      <p className="empty">Use JSON and push events. Set the same secret in GitHub and <code>GITHUB_WEBHOOK_SECRET</code> on this Runix instance.</p>
      <p className="empty">Pushes to <code>{project.branch}</code> deploy automatically when GitHub can reach this URL.</p>
    </section>;
  } else {
    content = <Config key={section} project={project} variables={section === "environment"} />;
  }
  return <div className="configurationLayout">
    <nav className="configurationNav" aria-label="Project configuration">
      {configurationSections.filter(([slug]) => !project.compose_template || slug !== "webhooks").map(([slug, label]) =>
        <a className={"nav " + (slug === section ? "active" : "")}
          aria-current={slug === section ? "page" : undefined}
          href={settingsLink + (slug ? "/" + slug : "")} key={slug}>{label}</a>)}
    </nav>
    <div className="configurationContent">{content}</div>
  </div>;
}

// Adapted from Coolify's application/deployment/index.blade.php.
function ProjectDeployments({ project, history, rollback, busy }) {
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("all");
  const query = search.trim().toLowerCase();
  const matches = history?.filter(deployment =>
    (status === "all" || deployment.status === status) &&
    (deployment.id.includes(query) || (deployment.commit_sha ?? "manual").includes(query))
  );
  return <section aria-label="Deployment history">
    <div className="sectionTitle"><h2>Deployments</h2></div>
    <div className="projectToolbar">
      <input type="search" aria-label="Search deployments" placeholder="Search by deployment or commit" value={search} onChange={event => setSearch(event.target.value)} />
      <select aria-label="Deployment status" value={status} onChange={event => setStatus(event.target.value)}>
        <option value="all">All statuses</option>
        <option value="queued">Queued</option>
        <option value="building">Building</option>
        <option value="live">Live</option>
        <option value="sleeping">Sleeping</option>
        <option value="failed">Failed</option>
      </select>
    </div>
    {matches?.length ? <div className="deploymentGroup">
      <div className="eventColumns"><span>Deployment</span><span>Source</span><span>Status</span><span>Created</span></div>
      {matches.map(deployment => <div className="deploymentEvent" key={deployment.id}>
        <strong><a href={deploymentLink({ ...deployment, project_id: project.id })}><code>{deployment.id.slice(0, 8)}</code></a>
          {deployment.active && " (active)"}</strong>
        <small className="eventSource"><code>{deployment.commit_sha?.slice(0, 7) || "Manual"}</code></small>
        <DeploymentStatus status={deployment.status} />
        <div className="deploymentActions"><time dateTime={deployment.created_at}>{new Date(deployment.created_at).toLocaleString()}</time>
          {deployment.can_rollback && <button className="quiet" disabled={busy} onClick={() => rollback(deployment.id)}>Rollback</button>}
        </div>
      </div>)}
    </div> : <p className="card empty">{history === null ? "Loading deployments…" : history.length ? "No deployments match these filters." : "No deployments yet."}</p>}
  </section>;
}

function Project({ project, page, detail, refreshProjects }) {
  const [history, setHistory] = useState(null);
  const [logs, setLogs] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const [runtimeId, setRuntimeId] = useState(null);
  const deploymentsPage = page === "deployments";
  const id = deploymentsPage ? detail : "";
  const logStatus = logs?.id === id ? logs : null;

  useEffect(() => {
    if (!deploymentsPage || id) return;
    let current = true;
    let timer;
    async function poll() {
      try {
        const rows = await api("/projects/" + project.id + "/deployments");
        if (current) setHistory(rows);
      } catch (err) { if (current) setError(err.message); }
      if (current) timer = setTimeout(poll, 3000);
    }
    poll();
    return () => { current = false; clearTimeout(timer); };
  }, [project.id, deploymentsPage, id, revision]);

  useEffect(() => {
    if (!id) return;
    let current = true;
    let timer;
    async function poll() {
      try {
        const data = await api("/deployments/" + id + "/logs");
        if (current) setLogs(data);
      } catch (err) { if (current) setError(err.message); }
      if (current) timer = setTimeout(poll, 3000);
    }
    poll();
    return () => { current = false; clearTimeout(timer); };
  }, [id]);

  async function rollback(deploymentId) {
    setBusy(true);
    setError("");
    try {
      await api("/projects/" + project.id + "/rollback", "POST", { deploymentId });
      setRevision(value => value + 1);
      await refreshProjects();
    } catch (err) { setError(err.message); }
    finally { setBusy(false); }
  }

  async function deploy() {
    setBusy(true);
    setError("");
    try {
      const deployment = await api("/deployments", "POST", { projectId: project.id });
      location.hash = deploymentLink(deployment);
    } catch (err) { setError(err.message); }
    finally { setBusy(false); }
  }

  const projectLink = "#project/" + project.id;
  const isLive = Boolean(project.active_deployment_id) || logStatus?.status === "live" || history?.some(deployment => deployment.status === "live");
  return <>
    <div className="projectTitle resourceTitle">
      <div className="resourceIdentity">
        <h1>{project.name}</h1>
        <DeploymentStatus status={project.active_status ?? (isLive ? "live" : "inactive")} />
      </div>
      <div className="resourceActions">
        {isLive && <a className="quiet actionLink" href={project.url} target="_blank" rel="noreferrer">Open app ↗</a>}
        <button onClick={deploy} disabled={busy}>{busy ? "Queuing…" : "Deploy"}</button>
      </div>
    </div>
    <p className="resourceSource">{project.compose_template ? "One-click app · " + project.compose_template : project.repo_url ? <>{project.repo_url.replace(/^https:\/\/github\.com\//, "")} <span aria-hidden="true">·</span> <code>{project.branch}</code></> :
      <>Uploaded folder <span aria-hidden="true">·</span> <code>runix deploy</code></>}</p>
    <div className="tabs">
      <a className={!deploymentsPage && page !== "metrics" ? "current" : ""} href={projectLink + "/settings"}>Configuration</a>
      <a className={deploymentsPage ? "current" : ""} href={projectLink + "/deployments"}>Deployments</a>
      <a className={page === "metrics" ? "current" : ""} href={projectLink + "/metrics"}>Metrics</a>
    </div>
    {error && <p role="alert">{error}</p>}
    {page === "metrics" ? <Metrics projectId={project.id} /> : id ? <>
      <a className="backLink" href={projectLink + "/deployments"}>← Deployments</a>
      <div className="tabs" aria-label="Deployment logs">
        <button className={runtimeId !== id ? "current" : ""} onClick={() => setRuntimeId(null)}>Build logs</button>
        {project.deployment_mode !== "static" && <button className={runtimeId === id ? "current" : ""}
          onClick={() => setRuntimeId(id)}>Runtime Logs</button>}
      </div>
      {runtimeId === id ? <RuntimeLogs key={id} deploymentId={id} available={logStatus?.has_container} stack={logStatus?.stack} /> :
        <BuildLogs key={id} deploymentId={id} logs={logStatus} />}
    </> : deploymentsPage ? <ProjectDeployments project={project} history={history} rollback={rollback} busy={busy} /> :
      <ProjectConfiguration project={project} section={detail || ""} />}
  </>;
}

function deploymentLink(deployment) {
  return "#project/" + deployment.project_id + "/deployments/" + deployment.id;
}

function RuntimeLogs({ deploymentId, available, stack }) {
  const [service, setService] = useState("");
  const [lines, setLines] = useState([]);
  const [status, setStatus] = useState("");
  const [attempt, setAttempt] = useState(0);
  const output = useRef(null);
  useEffect(() => {
    if (!available) return;
    setLines([]);
    setStatus("Connecting…");
    const source = new EventSource(runtimeLogsUrl(deploymentId, service));
    source.onopen = () => setStatus("Connected");
    source.onmessage = event => setLines(previous => [...previous.slice(-1999), event.data]);
    function finish(message) {
      source.close();
      setStatus(message);
    }
    source.addEventListener("end", event => finish(event.data));
    source.onerror = () => finish("Connection closed");
    return () => source.close();
  }, [deploymentId, available, attempt, service]);
  useEffect(() => {
    if (output.current) output.current.scrollTop = output.current.scrollHeight;
  }, [lines]);
  return <section className="console">
    <div className="consoleHeader"><h2>Runtime Logs</h2>
      {available && stack && <select aria-label="Service" value={service || stack.public} onChange={event => setService(event.target.value)}>
        {stack.services.map(name => <option key={name} value={name}>{name}{name === stack.public ? " (public)" : ""}</option>)}
      </select>}
      {available && <span role="status">{status}</span>}
      {available && status !== "Connected" && status !== "Connecting…" &&
        <button className="quiet" onClick={() => setAttempt(value => value + 1)}>Reconnect</button>}
    </div>
    <pre ref={output}>{available === undefined ? "Loading…" : !available ? "This deployment has no active container." :
      lines.length ? lines.join("\n") : "Waiting for container output…"}</pre>
  </section>;
}

// Adapted from Coolify's application/deployment/show.blade.php.
function BuildLogs({ deploymentId, logs }) {
  const [message, setMessage] = useState("");
  const [cancelling, setCancelling] = useState(false);
  async function cancel() {
    setCancelling(true);
    try {
      await api("/deployments/" + deploymentId + "/cancel", "POST");
      setMessage("Cancelling…");
    } catch (err) { setMessage(err.message); }
    finally { setCancelling(false); }
  }
  const [search, setSearch] = useState("");
  const [follow, setFollow] = useState(true);
  const output = useRef(null);
  const text = [logs?.build_logs, logs?.error_message].filter(Boolean).join("\n");
  const query = search.trim().toLowerCase();
  const visible = query ? text.split("\n").filter(line => line.toLowerCase().includes(query)).join("\n") : text;

  useEffect(() => {
    if (follow && !query && output.current) output.current.scrollTop = output.current.scrollHeight;
  }, [follow, query, text]);

  async function copyLogs() {
    try {
      await copyTextToClipboard(visible);
      setMessage("Copied");
    } catch {
      setMessage("Clipboard unavailable");
    }
  }
  function downloadLogs() {
    const url = URL.createObjectURL(new Blob([visible], { type: "text/plain" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = deploymentId + ".log";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
  return <section className="console">
    <div className="consoleHeader">
      <h2>Build logs {deploymentId && <code>{deploymentId.slice(0, 8)}</code>}</h2>
      {logs?.status && <DeploymentStatus status={logs.status} />}
      {["queued", "building"].includes(logs?.status) &&
        <button className="quiet" disabled={cancelling} onClick={cancel}>Cancel deployment</button>}
    </div>
    <div className="logToolbar">
      <input type="search" aria-label="Find in build logs" placeholder="Find in logs…" value={search} onChange={event => setSearch(event.target.value)} />
      <label className="logFollow"><input type="checkbox" checked={follow} onChange={event => setFollow(event.target.checked)} />Follow</label>
      <div className="logActions">
        <button className="quiet" disabled={!visible} onClick={copyLogs}>Copy logs</button>
        <button className="quiet" disabled={!visible} onClick={downloadLogs}>Download</button>
      </div>
    </div>
    {message && <small role="status">{message}</small>}
    <pre ref={output}>{visible || (query && text ? "No lines match your search." : "Waiting for build output…")}</pre>
  </section>;
}

// Adapted from Coolify's status-badge.blade.php. See LICENSE.coolify.
function DeploymentStatus({ status }) {
  const labels = { live: "Live", sleeping: "Sleeping", failed: "Failed", building: "Building", queued: "Queued", cancelled: "Cancelled", inactive: "No live app" };
  return <span className={"deploymentStatus " + status}><i aria-hidden="true" />{labels[status]}</span>;
}

// Adapted from Coolify's dashboard/active-deployments.blade.php.
function DeploymentFeed({ deployments, error, limit }) {
  if (error) return <p className="card" role="alert">{error}</p>;
  if (!deployments) return <p className="card empty">Loading deployments…</p>;
  if (!deployments.length) return <p className="card empty">No deployments yet.</p>;

  const active = deployments.filter(deployment => ["building", "queued"].includes(deployment.status));
  const recent = deployments.filter(deployment => !["building", "queued"].includes(deployment.status));
  return <div className="deploymentFeed">
    {[["Active", active], ["Recent", recent]].map(([label, items]) => items.length > 0 && (
      <section className="deploymentGroup" aria-label={label + " deployments"} key={label}>
        <h3>{label}</h3>
        <div className="eventColumns"><span>Project</span><span>Source</span><span>Status</span><span>Created</span></div>
        {items.slice(0, limit).map(deployment => <a key={deployment.id} className="deploymentEvent" href={deploymentLink(deployment)}>
          <strong>{deployment.project_name}</strong>
          <small className="eventSource"><code>{deployment.commit_sha ? deployment.commit_sha.slice(0, 7) : "Manual"}</code></small>
          <DeploymentStatus status={deployment.status} />
          <time dateTime={deployment.created_at}>{new Date(deployment.created_at).toLocaleString()}</time>
        </a>)}
      </section>
    ))}
  </div>;
}

function Workspace({ projects, deploymentsOnly }) {
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState("all");
  const [view, setView] = useState("grid");
  const [deployments, setDeployments] = useState(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let current = true;
    let timer;
    async function poll() {
      try {
        const rows = await api("/deployments");
        if (current) {
          setDeployments(rows);
          setError("");
        }
      } catch (err) {
        if (current) setError(err.message);
      }
      if (current) timer = setTimeout(poll, 5000);
    }
    poll();
    return () => { current = false; clearTimeout(timer); };
  }, []);

  if (deploymentsOnly) {
    return <>
      <h1>Deployments</h1>
      <DeploymentFeed deployments={deployments} error={error} />
    </>;
  }

  const query = search.trim().toLowerCase();
  const matches = projects.filter(project =>
    (filter === "all" || (project.active_status ?? "inactive") === filter) &&
    [project.name, project.slug, project.repo_url].some(value => value.toLowerCase().includes(query))
  );
  const liveCount = projects.filter(project => project.active_status === "live").length;
  return <>
    <div className="projectTitle workspaceTitle"><h1>Dashboard</h1><a className="primary" href="#new">＋ New project</a></div>
    <section className="projectCatalog" aria-labelledby="projects-heading">
      <div className="sectionTitle">
        <h2 id="projects-heading">Projects <span className="count">{projects.length}</span></h2>
        <small>{liveCount} live</small>
      </div>
      <div className="projectToolbar">
        <input aria-label="Search projects" type="search" placeholder="Search projects…" value={search} onChange={event => setSearch(event.target.value)} />
        <select aria-label="Filter projects" value={filter} onChange={event => setFilter(event.target.value)}>
          <option value="all">All projects</option>
          <option value="live">Live apps</option>
          <option value="sleeping">Sleeping apps</option>
          <option value="inactive">No live app</option>
        </select>
        <div className="viewSwitch" role="group" aria-label="Project layout">
          <button type="button" aria-pressed={view === "grid"} onClick={() => setView("grid")}>Grid</button>
          <button type="button" aria-pressed={view === "list"} onClick={() => setView("list")}>List</button>
        </div>
      </div>
        {/* Project card structure adapted from Coolify's dashboard.blade.php. */}
        <div className={"grid " + (view === "list" ? "listView" : "")}>
          {matches.map(project => {
            const hostname = new URL(project.url).host;
            const projectLink = "#project/" + project.id;
            return <article className="tile" key={project.id}>
              <a className="tileHead" href={projectLink}>
                <span className="avatar" aria-hidden="true">{project.name.slice(0, 1).toUpperCase()}</span>
                <div><strong>{project.name}</strong><small>{hostname}</small></div>
              </a>
              <small className="tileRepo" title={project.repo_url}>{project.compose_template || project.repo_url.replace(/^https:\/\/github\.com\//, "") || "Uploaded folder"}</small>
              <div className="tileFoot">
                <DeploymentStatus status={project.active_status ?? "inactive"} />
                <a className="tileSettings" href={projectLink + "/settings"} aria-label={"Settings for " + project.name} title="Project settings">⚙</a>
              </div>
            </article>;
          })}
        </div>
        {!matches.length && <p className="card empty">{projects.length ? "No projects match these filters." : "Add a project to connect your first repository."}</p>}
    </section>
    <section className="workspaceDeployments" aria-labelledby="deployments-heading">
      <div className="sectionTitle"><h2 id="deployments-heading">Deployments</h2><a href="#deployments">View all →</a></div>
      <DeploymentFeed deployments={deployments} error={error} limit={5} />
    </section>
  </>;
}

// Adapted from the Coolify navbar's global search and resource navigation.
function Sidebar({ projects, project, route, page, detail }) {
  const admin = useMe()?.admin;
  const [search, setSearch] = useState("");
  const dialog = useRef(null);
  const input = useRef(null);
  const projectLink = project ? "#project/" + project.id : "";
  const creating = route === "new";

  function openSearch() {
    if (dialog.current.open) return;
    setSearch("");
    dialog.current.showModal();
    input.current.focus();
  }
  useEffect(() => {
    const shortcut = event => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        openSearch();
      }
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, []);

  const entries = [
    ["#overview", "Dashboard"],
    ["#deployments", "Deployments"],
    ["#databases", "Databases"],
    ...(admin ? [["#servers", "Servers"]] : []),
    ["#settings", "Settings"],
    ["#new", "New project"],
    ...(project ? [
      [projectLink + "/deployments", project.name + " / Deployments"],
      ...configurationSections.map(([slug, label]) => [
        projectLink + "/settings" + (slug ? "/" + slug : ""), project.name + " / " + label
      ])
    ] : []),
    ...projects.map(item => ["#project/" + item.id, item.name])
  ];
  const results = entries.filter(([, label]) => label.toLowerCase().includes(search.trim().toLowerCase())).slice(0, 12);

  return <aside>
    <a className="brand" href="#overview"><span className="logo">R</span> Runix</a>
    <div className="sidebarSearch">
      <button className="quiet" type="button" onClick={openSearch}>Search <kbd>Ctrl/⌘ K</kbd></button>
    </div>
    {project ? <nav className="sideNavigation" aria-label="Project">
      <a className="nav" href="#overview">← Dashboard</a>
      <small className="group">{project.name}</small>
      <a className={"nav " + (page !== "deployments" && page !== "metrics" && !detail ? "active" : "")} href={projectLink + "/settings"}>Configuration</a>
      <a className={"nav " + (page === "deployments" ? "active" : "")} href={projectLink + "/deployments"}>Deployments</a>
      <a className={"nav " + (page === "settings" && detail === "environment" ? "active" : "")} href={projectLink + "/settings/environment"}>Environment variables</a>
    </nav> : <nav className="sideNavigation" aria-label="Workspace">
      <a className={"nav " + (!creating && route !== "servers" && route !== "deployments" && route !== "settings" && !route.startsWith("database") ? "active" : "")} href="#overview">▦ <span>Dashboard</span></a>
      <a className={"nav " + (route === "settings" ? "active" : "")} href="#settings">⚙ <span>Settings</span></a>
      <a className={"nav " + (route === "deployments" ? "active" : "")} href="#deployments">↥ <span>Deployments</span></a>
      <a className={"nav " + (route.startsWith("database") ? "active" : "")} href="#databases">⛁ <span>Databases</span></a>
      {admin && <a className={"nav " + (route === "servers" ? "active" : "")} href="#servers">&#9638; <span>Servers</span></a>}
      <a className={"nav " + (creating ? "active" : "")} href="#new">＋ <span>New project</span></a>
      <small className="group">Projects</small>
      {projects.map(item => <a key={item.id} className="nav" href={"#project/" + item.id}><i className="navDot" />{item.name}</a>)}
    </nav>}
    <dialog className="searchDialog" ref={dialog} aria-label="Search Runix">
      <form onSubmit={event => {
        event.preventDefault();
        if (!results.length) return;
        dialog.current.close();
        location.hash = results[0][0];
      }}>
        <div className="searchBox">
          <input ref={input} type="search" aria-label="Search Runix" placeholder="Find a project or page…" value={search} onChange={event => setSearch(event.target.value)} />
          <button className="quiet" type="button" onClick={() => dialog.current.close()}>Close</button>
        </div>
        <div className="searchResults">
          {results.length ? results.map(([href, label]) =>
            <a href={href} key={href} className="nav" onClick={() => dialog.current.close()}>{label} <span aria-hidden="true">→</span></a>) :
            <p className="empty">No matching pages.</p>}
        </div>
      </form>
    </dialog>
  </aside>;
}

function UserMenu() {
  const user = useMe();
  return <>
    {user && <a className="userBadge" href="#settings" title="Account settings">{user.root ? "Server key" : user.name || user.email}</a>}
    <button className="quiet" onClick={logout}>Log out</button>
  </>;
}

function Dashboard() {
  const [projects, setProjects] = useState(null);
  const [route, setRoute] = useState(location.hash.slice(1));
  const [error, setError] = useState("");
  const [collapsed, setCollapsed] = useState(false);
  const [theme, setTheme] = useState(() => localStorage.getItem("runix-theme") === "light" ? "light" : "dark");
  const nextTheme = theme === "dark" ? "light" : "dark";
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.querySelector('meta[name="theme-color"]').content = theme === "dark" ? "#141414" : "#ffffff";
    localStorage.setItem("runix-theme", theme);
  }, [theme]);

  async function load() {
    setError("");
    try { setProjects(await api("/projects")); }
    catch (err) { setError(err.message); }
  }
  useEffect(() => {
    const navigate = () => setRoute(location.hash.slice(1));
    window.addEventListener("hashchange", navigate);
    return () => window.removeEventListener("hashchange", navigate);
  }, []);
  useEffect(() => { load(); }, [route]);
  const hasServerless = projects?.some(project => project.deployment_mode === "serverless");
  useEffect(() => {
    if (!hasServerless) return;
    const timer = setInterval(load, 5000);
    return () => clearInterval(timer);
  }, [hasServerless]);
  const [, id, page, detail] = route.split("/");
  const project = projects?.find(p => p.id === id);
  const creating = route === "new";
  const deploymentsOnly = route === "deployments";
  const settings = route === "settings";
  const servers = useMe()?.admin && route === "servers";
  const databases = route === "databases";
  const databaseId = route.startsWith("database/") ? id : null;
  const home = !creating && !project && !deploymentsOnly && !settings && !servers && !databases && !databaseId;
  return <div className={"shell " + (collapsed ? "collapsed" : "")}>
    <Sidebar projects={projects ?? []} project={project} route={route} page={page} detail={detail} />
    <div className="content"><header>
      <button aria-label="Toggle sidebar" aria-expanded={!collapsed} className="toggle" onClick={() => setCollapsed(!collapsed)}>◧</button>
      <span className="divider">/</span><a href="#overview">Workspace</a>
      {!home && <><span className="divider">/</span><span className="crumb">{project?.name || (servers ? "Servers" : settings ? "Settings" : deploymentsOnly ? "Deployments" : databases || databaseId ? "Databases" : "New project")}</span></>}
      <button className="quiet themeToggle" type="button" aria-label={"Switch to " + nextTheme + " theme"} onClick={() => setTheme(nextTheme)}>
        <span aria-hidden="true">{nextTheme === "light" ? "☀" : "☾"}</span>
        {nextTheme === "light" ? "Light mode" : "Dark mode"}
      </button>
      <UserMenu />
    </header>
    <main><GithubReturn />{error && <p role="alert">{error} <button onClick={load}>Retry</button></p>}
      {servers ? <Servers /> : databases ? <DatabaseList projects={projects ?? []} /> : databaseId ? <DatabaseDetail key={databaseId} id={databaseId} projects={projects ?? []} /> :
        settings ? <><Account /><AdminSettings /><GithubSettings /><TunnelSettings /><FunnelSettings /><KeySettings /></> : creating ? <CreateProject onCancel={() => { location.hash = "overview"; }} onCreate={async p => {
          await load();
          if (!p.compose_template) { location.hash = "project/" + p.id; return; }
          try {
            location.hash = deploymentLink(await api("/deployments", "POST", { projectId: p.id }));
          } catch (err) {
            location.hash = "project/" + p.id;
            setError("Project created. Click Deploy to retry. " + err.message);
          }
        }} /> :
        project ? <Project key={project.id} project={project} page={page} detail={detail} refreshProjects={load} /> : projects ? <Workspace projects={projects} deploymentsOnly={deploymentsOnly} /> : !error && <p>Loading projects…</p>}
    </main></div></div>;
}

createRoot(document.getElementById("root")).render(<AuthGate dashboard={Dashboard} />);

import { SettingsSection } from "./coolify/settings.jsx";
import { PageHeader, ResourceDialog } from "./resources.jsx";
import { ArrowUpRight, Database, HardDrive, Link2, Network, Plus, Settings2, ShieldCheck } from "lucide-react";
import React, { useEffect, useState } from "react";
import { api, useMe } from "./auth.jsx";
import { copyTextToClipboard } from "./coolify/clipboard.js";

export const engineLabels = { postgres: "PostgreSQL", mysql: "MySQL", mariadb: "MariaDB", redis: "Redis", mongodb: "MongoDB" };
const schedules = [[0, "Off"], [1, "Every hour"], [6, "Every 6 hours"], [12, "Every 12 hours"], [24, "Every day"], [168, "Every week"]];

function formatBytes(bytes) {
  if (bytes == null) return "";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = Number(bytes);
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  return `${value.toFixed(unit ? 1 : 0)} ${units[unit]}`;
}

const when = value => value ? new Date(value).toLocaleString() : "";

/** The container's state, falling back to what provisioning recorded. */
function DatabaseStatus({ status, state }) {
  const [css, label] = status === "creating" ? ["building", "Starting…"]
    : status === "error" ? ["failed", "Error"]
    : state === "running" ? ["live", "Running"]
    : state === "restarting" ? ["building", "Restarting"]
    : state === "missing" ? ["failed", "No container"] : ["failed", "Stopped"];
  return <span className={"deploymentStatus " + css}><i aria-hidden="true" />{label}</span>;
}

function JobStatus({ status }) {
  const css = { succeeded: "live", failed: "failed", running: "building", queued: "queued" }[status];
  const label = { succeeded: "Succeeded", failed: "Failed", running: "Running", queued: "Queued" }[status];
  return <span className={"deploymentStatus " + css}><i aria-hidden="true" />{label}</span>;
}

/** A value that stays hidden until asked for, with a copy button. */
function Secret({ value, label }) {
  const [shown, setShown] = useState(false);
  const [copied, setCopied] = useState(false);
  return <span className="secretValue">
    <code>{shown ? value : "•".repeat(Math.min(24, value.length))}</code>
    <button type="button" className="quiet" onClick={() => setShown(!shown)} aria-label={(shown ? "Hide " : "Show ") + label}>{shown ? "Hide" : "Show"}</button>
    <button type="button" className="quiet" onClick={async () => { await copyTextToClipboard(value); setCopied(true); setTimeout(() => setCopied(false), 1500); }}
      aria-label={"Copy " + label}>{copied ? "Copied" : "Copy"}</button>
  </span>;
}

// ---------------------------------------------------------------------------------------------
// List and create

const descriptions = {
  postgres: "Relational data and complex queries",
  mysql: "SQL for web applications",
  mariadb: "MySQL-compatible applications",
  redis: "In-memory caches and queues",
  mongodb: "Flexible document storage",
};

function EngineIcon({ engine }) {
  return engineLabels[engine] ? <img className="engineIcon" src={"/engines/" + engine + ".svg"} alt="" /> : <Database />;
}

export function DatabaseList() {
  const [adding, setAdding] = useState(false);
  const [databases, setDatabases] = useState(null);
  const [engines, setEngines] = useState([]);
  const [form, setForm] = useState({ name: "", engine: "postgres", version: "", memoryLimitMb: 512 });
  const [filter, setFilter] = useState("");
  const [createError, setCreateError] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function load() {
    try { setDatabases(await api("/databases")); }
    catch (err) { setError(err.message); }
  }
  useEffect(() => {
    load();
    api("/databases/engines").then(setEngines, err => setError(err.message));
  }, []);
  useEffect(() => {
    if (!databases?.some(database => database.status === "creating")) return;
    const timer = setTimeout(load, 3000);
    return () => clearTimeout(timer);
  }, [databases]);

  const engine = engines.find(item => item.id === form.engine);
  const matches = databases?.filter(db =>
    (db.name + " " + engineLabels[db.engine]).toLowerCase().includes(filter.trim().toLowerCase()));
  function open(engine) {
    setForm({ engine, name: "", version: "", memoryLimitMb: 512 });
    setCreateError("");
    setAdding(true);
  }
  async function create(event) {
    event.preventDefault();
    setBusy(true);
    setCreateError("");
    try {
      const created = await api("/databases", "POST", { name: form.name, engine: form.engine,
        ...(form.version && { version: form.version }), memoryLimitMb: Number(form.memoryLimitMb) });
      location.hash = "database/" + created.id;
    } catch (err) { setCreateError(err.message); }
    finally { setBusy(false); }
  }

  return <>
    <PageHeader title="Databases" description="Create private databases, link them to apps and manage backups.">
      <button disabled={!engines.length} onClick={() => open(engines[0].id)}><Plus />New database</button>
    </PageHeader>
    {error && <p role="alert">{error}</p>}
    <section className="projectCatalog">
      {!databases && !error && <p className="card empty">Loading databases…</p>}
      {databases?.length === 0 && <SettingsSection title="Choose a database engine" actions={<span className="privateHint"><ShieldCheck />Private by default</span>}>
        <div className="engineGrid">{engines.map(item =>
          <button className="quiet engineCard" key={item.id} onClick={() => open(item.id)}>
            <EngineIcon engine={item.id} /><strong>{item.label}</strong><ArrowUpRight />
            <small>{descriptions[item.id]}</small>
            <span>{item.versions.join("  ·  ")}</span>
          </button>)}</div>
      </SettingsSection>}
      {databases?.length > 0 && <SettingsSection title={<>Instances <span className="total">{databases.length}</span></>}>
          <input className="findProject" type="search" placeholder="Search by name or engine…" aria-label="Search databases"
            value={filter} onChange={e => setFilter(e.target.value)} />
        {!matches.length ? <div className="card sectionTitle">No matching databases
          <button className="quiet" onClick={() => setFilter("")}>Clear search</button></div> :
        <div className="deploymentGroup">
        <div className="eventColumns"><span>Database</span><span>Engine</span><span>Status</span><span>Last backup</span></div>
        {matches.map(database => <a key={database.id} className="deploymentEvent" href={"#database/" + database.id}>
          <strong className="eventProject"><EngineIcon engine={database.engine} />{database.name}{database.public && <small className="badge">public :{database.public_port}</small>}</strong>
          <small className="eventSource">{engineLabels[database.engine]} {database.version}{database.links ? ` · ${database.links} linked` : ""}</small>
          <DatabaseStatus status={database.status} state={database.state} />
          <small>{database.last_backup
            ? <>{database.last_backup.status === "failed" ? "Failed" : database.last_backup.status === "succeeded" ? when(database.last_backup.finished_at) : "In progress"}</>
            : database.backup_interval_hours ? "Scheduled" : "None"}</small>
        </a>)}
      </div>}</SettingsSection>}
    </section>

    {adding && <ResourceDialog title="New database" busy={busy} onClose={() => setAdding(false)}>
      <form className="editor" onSubmit={create}>
      <div className="pair">
        <label>Name<input required maxLength="63" pattern="[a-z0-9]([a-z0-9\-]*[a-z0-9])?" placeholder="shop-db" value={form.name}
          onChange={event => setForm({ ...form, name: event.target.value.toLowerCase() })} /></label>
        <label>Engine<select value={form.engine} onChange={event => setForm({ ...form, engine: event.target.value, version: "" })}>
          {engines.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
        </select></label>
      </div>
      <div className="pair">
        <label>Version<select value={form.version || engine?.versions[0] || ""} onChange={event => setForm({ ...form, version: event.target.value })}>
          {engine?.versions.map(version => <option key={version}>{version}</option>)}
        </select></label>
        <label>Memory (MB)<input type="number" min="128" max="16384" required value={form.memoryLimitMb}
          onChange={event => setForm({ ...form, memoryLimitMb: event.target.value })} /></label>
      </div>
      <p className="empty">Runix generates a password and stores data on a persistent Docker volume. Link a project after creation to give it the connection URL.</p>
      {createError && <p role="alert">{createError}</p>}
      <div className="actions"><button disabled={busy || !engine}>{busy ? "Creating…" : "Create database"}</button>
        <button type="button" className="quiet" disabled={busy} onClick={() => setAdding(false)}>Cancel</button></div>
    </form></ResourceDialog>}

    <BackupDestinations />
  </>;
}

// ---------------------------------------------------------------------------------------------
// Backup destinations

function BackupDestinations() {
  const user = useMe();
  const [destinations, setDestinations] = useState(null);
  const [adding, setAdding] = useState(false);
  const [kind, setKind] = useState("local");
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  async function load() {
    try { setDestinations(await api("/backup-destinations")); }
    catch (err) { setError(err.message); }
  }
  useEffect(() => { load(); }, []);

  async function run(action, done) {
    setBusy(true);
    setError("");
    setMessage("");
    try { await action(); if (done) setMessage(done); await load(); }
    catch (err) { setError(err.message); }
    finally { setBusy(false); }
  }

  function add(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = Object.fromEntries(new FormData(form));
    run(async () => {
      await api("/backup-destinations", "POST", { ...data, kind, forcePathStyle: data.forcePathStyle === "on" });
      setAdding(false);
    }, "Destination added. Use Test to check it.");
  }

  return <SettingsSection title={<><HardDrive /> Backup destinations <span className="total">{destinations?.length}</span></>} actions={<button className="quiet" disabled={busy} onClick={() => { setKind("local"); setMessage(""); setError(""); setAdding(true); }}>
        <Plus />Add destination</button>}>
    <p className="empty">Save backups to a folder on this server or to S3-compatible storage.</p>
    {destinations?.map(destination => <div className="domainRow" key={destination.id}>
      <div>
        <strong>{destination.name}</strong>{" "}
        <small className="empty">{destination.kind === "local"
          ? <>Folder on this server: <code>{destination.path || "data/backups"}</code></>
          : <>S3: <code>{destination.bucket}{destination.prefix ? "/" + destination.prefix : ""}</code> at <code>{destination.endpoint}</code></>}</small>
      </div>
      <div className="actions">
        <button type="button" className="quiet" disabled={busy} onClick={() => run(() => api(`/backup-destinations/${destination.id}/test`, "POST"),
          `${destination.name}: wrote, read back and deleted a test file.`)}>Test</button>
        <button type="button" className="quiet" disabled={busy} onClick={() => {
          if (confirm(`Remove ${destination.name}? Schedules that use it stop. Backup files already stored there are not deleted.`)) {
            run(() => api(`/backup-destinations/${destination.id}`, "DELETE"));
          }
        }}>Remove</button>
      </div>
    </div>)}
    {error && !adding && <p role="alert">{error}</p>}
    {message && <span role="status">{message}</span>}

    {adding && <ResourceDialog title="Add a destination" busy={busy} onClose={() => { setAdding(false); setError(""); }}>
      <form className="editor" onSubmit={add}>
      <div className="pair">
        <label>Name<input name="name" required maxLength="100" placeholder={kind === "local" ? "Local backups" : "Offsite (S3)"} /></label>
        <label>Type<select value={kind} onChange={event => setKind(event.target.value)}>
          <option value="local">Folder on this server</option>
          <option value="s3">S3-compatible storage</option>
        </select></label>
      </div>
      {kind === "local" && (user?.admin
        ? <label>Folder<input name="path" placeholder="data/backups" />
            <small className="empty">Leave blank to use data/backups or enter an absolute path. In Docker Compose, mount a host folder to keep backups outside Docker.</small></label>
        : <p className="empty">Backups go to the server's <code>data/backups</code> folder. Only an admin can choose another folder.</p>)}
      {kind === "s3" && <>
        <div className="pair">
          <label>Endpoint<input name="endpoint" required placeholder="https://s3.eu-central-1.amazonaws.com" /></label>
          <label>Region<input name="region" placeholder="us-east-1" /></label>
        </div>
        <div className="pair">
          <label>Bucket<input name="bucket" required /></label>
          <label>Folder in the bucket<input name="prefix" placeholder="runix (optional)" /></label>
        </div>
        <div className="pair">
          <label>Access key ID<input name="accessKeyId" required autoComplete="off" /></label>
          <label>Secret access key<input name="secretAccessKey" type="password" required autoComplete="new-password" /></label>
        </div>
        <label className="logFollow"><input type="checkbox" name="forcePathStyle" defaultChecked />Path-style URLs (MinIO and most self-hosted storage)</label>
      </>}
      {error && <p role="alert">{error}</p>}
      <div className="actions"><button disabled={busy}>Add destination</button>
        <button type="button" disabled={busy} className="quiet" onClick={() => { setAdding(false); setError(""); }}>Cancel</button></div>
    </form></ResourceDialog>}
  </SettingsSection>;
}

// ---------------------------------------------------------------------------------------------
// One database

export const databaseSections = [
  ["", "Connection", Database], ["projects", "Linked projects", Link2], ["backups", "Backups", HardDrive],
  ["access", "Public access", Network], ["maintenance", "Maintenance", Settings2],
];

export function DatabaseDetail({ id, projects, section }) {
  const [data, setData] = useState(null);
  const [destinations, setDestinations] = useState([]);
  const [siblings, setSiblings] = useState([]);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [restoring, setRestoring] = useState(null);
  useEffect(() => { setRestoring(null); setMessage(""); }, [section]);

  async function load() {
    try { setData(await api("/databases/" + id)); }
    catch (err) { setError(err.message); }
  }
  useEffect(() => {
    load();
    api("/backup-destinations").then(setDestinations, () => {});
    api("/databases").then(setSiblings, () => {});
  }, [id]);
  // Poll while something is in progress, so status and failures show up without a reload.
  const active = data && (data.status === "creating" || data.backups.some(b => ["queued", "running"].includes(b.status)) ||
    data.restores.some(r => ["queued", "running"].includes(r.status)));
  useEffect(() => {
    if (!active) return;
    const timer = setTimeout(load, 3000);
    return () => clearTimeout(timer);
  }, [data]);

  async function run(action, done) {
    setBusy(true);
    setError("");
    setMessage("");
    try { await action(); if (done) setMessage(done); await load(); }
    catch (err) { setError(err.message); await load(); }
    finally { setBusy(false); }
  }

  if (!data) return error ? <p role="alert">{error}</p> : <p>Loading database…</p>;
  const current = databaseSections.find(([slug]) => slug === section)?.[0] ?? "";
  const linkedIds = new Set(data.links.map(link => link.project_id));
  const linkable = projects.filter(project => ["owner", "admin"].includes(project.role) &&
    !project.preview_number && !project.server_id && !linkedIds.has(project.id));
  return <>
    <div className="projectTitle resourceTitle">
      <div className="resourceIdentity">
        <EngineIcon engine={data.engine} /><h1>{data.name}</h1>
        <DatabaseStatus status={data.status} state={data.state} />
      </div>
    </div>
    <p className="resourceSource">{data.engineLabel} {data.version} <span aria-hidden="true">·</span> container <code>{data.containerName}</code>
      <span aria-hidden="true"> · </span>volume <code>{data.volumeName}</code></p>
    <a className="backLink" href="#databases">← Databases</a>
    {data.status === "error" && <p role="alert">{data.statusMessage}</p>}
    {error && <p role="alert">{error}</p>}
    {message && <p role="status">{message}</p>}

    <div className="configurationContent">
    {current === "" && <><SettingsSection title="Connection">
      <dl className="details">
        <div><dt>Host (apps on this server)</dt><dd><code>{data.containerName}</code> port <code>{data.port}</code></dd></div>
        {data.engine !== "redis" && <div><dt>Database</dt><dd><code>{data.dbName}</code></dd></div>}
        <div><dt>User</dt><dd><code>{data.username}</code></dd></div>
      </dl>
    </SettingsSection>
    <SettingsSection title="Credentials">
      <dl className="details">
        <div><dt>Password</dt><dd><Secret value={data.password} label="password" /></dd></div>
        <div><dt>Connection URL</dt><dd><Secret value={data.internalUrl} label="connection URL" /></dd></div>
        {data.publicUrl && <div><dt>From outside</dt><dd><Secret value={data.publicUrl} label="public connection URL" /></dd></div>}
      </dl>
      <p className="empty"><a href={"#database/" + id + "/projects"}>Link a project</a> to pass the connection URL to your app automatically.</p>
    </SettingsSection></>}

    {current === "projects" && <SettingsSection title="Linked projects">
      {data.links.length === 0 && <p className="empty">Not linked to any project yet.</p>}
      {data.links.map(link => <div className="domainRow" key={link.project_id}>
        <div><span><a href={"#project/" + link.project_id + "/settings/environment"}>{link.project_name}</a> reads <code>{link.env_var}</code></span></div>
        <button type="button" className="quiet" disabled={busy} onClick={() => {
          if (confirm(`Unlink ${link.project_name}? Its next deployment no longer gets ${link.env_var}.`)) {
            run(() => api(`/databases/${id}/links/${link.project_id}`, "DELETE"), "Unlinked. Redeploy the project to apply.");
          }
        }}>Unlink</button>
      </div>)}
      {linkable.length > 0 ? <form className="domainAdd" onSubmit={event => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        run(() => api(`/databases/${id}/links`, "POST", { projectId: form.get("projectId"), envVar: form.get("envVar") || undefined }),
          "Linked. Redeploy the project so the app gets the variable.");
      }}>
        <label>Project<select name="projectId" required>
          {linkable.map(project => <option key={project.id} value={project.id}>{project.name}{project.team_name && " · " + project.team_name}</option>)}
        </select></label>
        <label>Variable<input name="envVar" pattern="[A-Za-z_][A-Za-z0-9_]*" placeholder={data.defaultEnvVar} /></label>
        <button disabled={busy}>Link</button>
      </form> : <p className="empty">No other local projects available. <a href="#new">Create a project</a></p>}
      <p className="empty">The app reads its connection URL from <code>{data.defaultEnvVar}</code> unless you choose another name.
        You can link local projects you manage. Anyone who can deploy code there can use the database credentials.</p>
    </SettingsSection>}

    {current === "access" && <SettingsSection title="Public access">
      <p className="empty">{data.public
        ? <>Reachable from outside on port <code>{data.publicPort}</code> of this machine ({data.publicHost}). Anyone who can reach the port can try the password.</>
        : <>Private: only apps on this server can connect. Turn on a public port to use a desktop client or connect from another machine.</>}
        {data.mode === "tunnel" && " Behind a tunnel, a public port is only reachable on the local network."}</p>
      <form className="domainAdd" onSubmit={event => {
        event.preventDefault();
        const port = new FormData(event.currentTarget).get("publicPort");
        run(() => api("/databases/" + id, "PATCH", { public: true, publicPort: port ? Number(port) : null }),
          "Public port open. The container was recreated on its volume.");
      }}>
        <label>Host port<input name="publicPort" type="number" min="1024" max="65535" placeholder={data.publicPort ? String(data.publicPort) : "Any free port"} /></label>
        <button disabled={busy}>{data.public ? "Change port" : "Make public"}</button>
        {data.public && <button type="button" className="quiet" disabled={busy}
          onClick={() => run(() => api("/databases/" + id, "PATCH", { public: false }), "Private again: the public port is closed.")}>Make private</button>}
      </form>
    </SettingsSection>}

    {current === "backups" && <Backups data={data} destinations={destinations} busy={busy} run={run} onRestore={setRestoring} />}

    {restoring && <RestoreDialog backup={restoring} source={data} databases={siblings} onClose={() => setRestoring(null)}
      onDone={target => { setRestoring(null); setMessage(`Restore into ${target.name} queued.`); if (target.id === id) load(); else location.hash = "database/" + target.id + "/backups"; }} />}

    {current === "backups" && data.restores.length > 0 && <SettingsSection title="Restores into this database">
      <table className="jobs">
        <thead><tr><th>Started</th><th>From backup</th><th>Status</th></tr></thead>
        <tbody>{data.restores.map(restore => <tr key={restore.id}>
          <td>{when(restore.created_at)}</td>
          <td>{restore.backup_created_at ? `${restore.source_name ?? "deleted database"}, ${when(restore.backup_created_at)}` : "deleted backup"}</td>
          <td><JobStatus status={restore.status} />{restore.error_message && <pre className="jobError">{restore.error_message}</pre>}</td>
        </tr>)}</tbody>
      </table>
    </SettingsSection>}

    {current === "maintenance" && <><SettingsSection title="Restart">
      <p className="empty">Recreates the container on the same volume: the data stays.</p>
      <button type="button" className="quiet" disabled={busy} onClick={() => run(() => api(`/databases/${id}/restart`, "POST"), "Restarted.")}>Restart database</button>
      </SettingsSection>
      <SettingsSection title="Danger zone">
      <p className="empty">Removes the container and its volume with all data, and unlinks it from every project. Backup files stay in their destinations.</p>
      <button type="button" className="danger" disabled={busy} onClick={() => {
        if (prompt(`Type "${data.name}" to delete this database and all its data.`) !== data.name) return;
        run(async () => { await api("/databases/" + id, "DELETE"); location.hash = "databases"; });
      }}>Delete {data.name}</button>
    </SettingsSection></>}
    </div>
  </>;
}

function Backups({ data, destinations, busy, run, onRestore }) {
  const [schedule, setSchedule] = useState({
    destinationId: data.backup.destinationId ?? "", intervalHours: data.backup.intervalHours, keep: data.backup.keep,
  });
  useEffect(() => {
    setSchedule({ destinationId: data.backup.destinationId ?? "", intervalHours: data.backup.intervalHours, keep: data.backup.keep });
  }, [data.backup.destinationId, data.backup.intervalHours, data.backup.keep]);

  return <><SettingsSection title="Backup schedule" actions={<><button type="button" disabled={busy || !schedule.destinationId} title={schedule.destinationId ? undefined : "Choose a destination first"}
        onClick={() => run(() => api(`/databases/${data.id}/backups`, "POST", { destinationId: schedule.destinationId }), "Backup queued.")}>Back up now</button>
    </>}>
    {!destinations.length && <p className="empty">Add a backup destination on the <a href="#databases">Databases</a> page first.</p>}
    <form className="editor" onSubmit={event => {
      event.preventDefault();
      run(() => api("/databases/" + data.id, "PATCH", { backupDestinationId: schedule.destinationId || null,
        backupIntervalHours: Number(schedule.intervalHours), backupKeep: Number(schedule.keep) }), "Backup settings saved.");
    }}>
      <div className="pair">
        <label>Destination<select value={schedule.destinationId} onChange={event => setSchedule({ ...schedule, destinationId: event.target.value })}>
          <option value="">Choose…</option>
          {destinations.map(destination => <option key={destination.id} value={destination.id}>{destination.name} ({destination.kind === "s3" ? "S3" : "folder"})</option>)}
        </select></label>
        <label>Schedule<select value={schedule.intervalHours} onChange={event => setSchedule({ ...schedule, intervalHours: event.target.value })}>
          {schedules.map(([hours, label]) => <option key={hours} value={hours}>{label}</option>)}
        </select></label>
      </div>
      <label>Scheduled backups to keep<input type="number" min="1" max="365" value={schedule.keep} className="port"
        onChange={event => setSchedule({ ...schedule, keep: event.target.value })} />
        <small className="empty">Older scheduled backups are deleted with their files. Manual backups stay until you delete them.</small></label>
      {data.backup.nextAt && <p className="empty">Next scheduled backup: {when(data.backup.nextAt)}</p>}
      <div className="actions"><button className="quiet" disabled={busy}>Save backup settings</button></div>
    </form>

  </SettingsSection>
  <SettingsSection title="Backup history" actions={<span className="total">{data.backups.length}</span>}>
    {data.backups.length === 0 ? <p className="empty">No backups yet.</p> : <table className="jobs">
      <thead><tr><th>Taken</th><th>Destination</th><th>Size</th><th>Status</th><th /></tr></thead>
      <tbody>{data.backups.map(backup => <tr key={backup.id}>
        <td>{when(backup.started_at || backup.created_at)}<br /><small className="empty">{backup.trigger === "scheduled" ? "Scheduled" : "Manual"}</small></td>
        <td>{backup.destination_name ?? "removed"}{backup.location && <><br /><small className="empty"><code>{backup.location}</code></small></>}</td>
        <td>{formatBytes(backup.size_bytes)}</td>
        <td><JobStatus status={backup.status} />{backup.error_message && <pre className="jobError">{backup.error_message}</pre>}</td>
        <td className="jobActions">
          {backup.status === "succeeded" && <button type="button" className="quiet" disabled={busy} onClick={() => onRestore(backup)}>Restore…</button>}
          {["succeeded", "failed"].includes(backup.status) && <button type="button" className="quiet" disabled={busy} onClick={() => {
            if (confirm(backup.location ? "Delete this backup and its stored file?" : "Remove this failed backup from the list?")) {
              run(() => api(`/databases/${data.id}/backups/${backup.id}`, "DELETE"));
            }
          }}>Delete</button>}
        </td>
      </tr>)}</tbody>
    </table>}
  </SettingsSection></>;
}

/**
 * Restoring overwrites data, so the dialog names the target database in full and asks for its
 * name before anything happens. The target defaults to the database the backup came from.
 */
function RestoreDialog({ backup, source, databases, onClose, onDone }) {
  const candidates = databases.filter(database => database.engine === source.engine);
  const [targetId, setTargetId] = useState(source.id);
  const [typed, setTyped] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const target = candidates.find(database => database.id === targetId) ?? source;

  async function submit(event) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      await api(`/databases/${target.id}/restore`, "POST", { backupId: backup.id, confirm: typed });
      onDone(target);
    } catch (err) { setError(err.message); }
    finally { setBusy(false); }
  }

  return <ResourceDialog title="Restore a backup" busy={busy} onClose={onClose}>
    <dl className="details">
      <div><dt>Backup</dt><dd>{source.name}, taken {when(backup.started_at || backup.created_at)} ({formatBytes(backup.size_bytes)})</dd></div>
      <div><dt>Stored in</dt><dd>{backup.destination_name ?? "removed destination"} <small className="empty"><code>{backup.location}</code></small></dd></div>
    </dl>
    <form className="editor nested" onSubmit={submit}>
      <label>Restore into<select value={targetId} onChange={event => { setTargetId(event.target.value); setTyped(""); }}>
        {candidates.map(database => <option key={database.id} value={database.id}>
          {database.name} ({engineLabels[database.engine]} {database.version}){database.id === source.id ? " — the database it came from" : ""}
        </option>)}
      </select></label>
      <p className="notice"><strong>This replaces all data in {target.name}</strong> ({engineLabels[target.engine]} {target.version}) with the
        contents of this backup. Anything written to {target.name} after the backup was taken is lost. Linked apps stay connected
        while it runs.</p>
      <label><span>Type <code>{target.name}</code> to confirm</span><input value={typed} autoComplete="off" onChange={event => setTyped(event.target.value)} /></label>
      {error && <p role="alert">{error}</p>}
      <div className="actions">
        <button className="danger" disabled={busy || typed !== target.name}>Replace the data in {target.name}</button>
        <button type="button" className="quiet" onClick={onClose}>Cancel</button>
      </div>
    </form>
  </ResourceDialog>;
}

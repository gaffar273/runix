import { Database, HardDrive, Plus } from "lucide-react";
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

export function DatabaseList() {
  const [adding, setAdding] = useState(false);
  const [databases, setDatabases] = useState(null);
  const [engines, setEngines] = useState([]);
  const [form, setForm] = useState({ name: "", engine: "postgres", version: "", memoryLimitMb: 512 });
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
  async function create(event) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const created = await api("/databases", "POST", { name: form.name, engine: form.engine,
        ...(form.version && { version: form.version }), memoryLimitMb: Number(form.memoryLimitMb) });
      location.hash = "database/" + created.id;
    } catch (err) { setError(err.message); }
    finally { setBusy(false); }
  }

  return <>
    <div className="projectTitle workspaceTitle"><h1>Databases</h1>
      {!adding && <button onClick={() => setAdding(true)}><Plus />New database</button>}</div>
    {error && !adding && <p role="alert">{error}</p>}
    <section className="projectCatalog">
      {!databases && !error && <p className="card empty">Loading databases…</p>}
      {databases?.length === 0 && !adding && <div className="emptyPanel"><Database /><h2>No databases yet</h2>
        <p>New databases start private. Link one to a project to share its connection URL.</p></div>}
      {databases?.length > 0 && <div className="deploymentGroup">
        <div className="eventColumns"><span>Database</span><span>Engine</span><span>Status</span><span>Last backup</span></div>
        {databases.map(database => <a key={database.id} className="deploymentEvent" href={"#database/" + database.id}>
          <strong className="eventProject"><Database />{database.name}{database.public && <small className="badge">public :{database.public_port}</small>}</strong>
          <small className="eventSource">{engineLabels[database.engine]} {database.version}{database.links ? ` · ${database.links} linked` : ""}</small>
          <DatabaseStatus status={database.status} state={database.state} />
          <small>{database.last_backup
            ? <>{database.last_backup.status === "failed" ? "Failed" : database.last_backup.status === "succeeded" ? when(database.last_backup.finished_at) : "In progress"}</>
            : database.backup_interval_hours ? "Scheduled" : "None"}</small>
        </a>)}
      </div>}
    </section>

    {adding && <form className="card editor" onSubmit={create}>
      <h2><Database /> New database</h2>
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
      <p className="empty">Its data lives in a Docker volume that survives restarts and upgrades of the container. It gets a random
        password and no public port; link it to a project to hand the app its connection URL.</p>
      {error && <p role="alert">{error}</p>}
      <div className="actions"><button disabled={busy || !engines.length}>{busy ? "Creating…" : "Create database"}</button>
        <button type="button" className="quiet" disabled={busy} onClick={() => { setError(""); setAdding(false); }}>Cancel</button></div>
    </form>}

    <BackupDestinations />
  </>;
}

// ---------------------------------------------------------------------------------------------
// Backup destinations

function BackupDestinations() {
  const user = useMe();
  const [destinations, setDestinations] = useState(null);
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
      form.reset();
    }, "Destination added. Use Test to check it.");
  }

  return <section className="card editor">
    <h2><HardDrive /> Backup destinations</h2>
    {destinations?.length === 0 && <p className="empty">No destinations yet.</p>}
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
    {error && <p role="alert">{error}</p>}
    {message && <span role="status">{message}</span>}

    <form className="editor nested" onSubmit={add}>
      <h3>Add a destination</h3>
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
      <div className="actions"><button disabled={busy}>Add destination</button></div>
    </form>
  </section>;
}

// ---------------------------------------------------------------------------------------------
// One database

export function DatabaseDetail({ id, projects }) {
  const [data, setData] = useState(null);
  const [destinations, setDestinations] = useState([]);
  const [siblings, setSiblings] = useState([]);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [restoring, setRestoring] = useState(null);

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
  const linkedIds = new Set(data.links.map(link => link.project_id));
  const linkable = projects.filter(project => ["owner", "admin"].includes(project.role) &&
    !project.preview_number && !project.server_id && !linkedIds.has(project.id));
  return <>
    <div className="projectTitle resourceTitle">
      <div className="resourceIdentity">
        <Database /><h1>{data.name}</h1>
        <DatabaseStatus status={data.status} state={data.state} />
      </div>
    </div>
    <p className="resourceSource">{data.engineLabel} {data.version} <span aria-hidden="true">·</span> container <code>{data.containerName}</code>
      <span aria-hidden="true"> · </span>volume <code>{data.volumeName}</code></p>
    <a className="backLink" href="#databases">← Databases</a>
    {data.status === "error" && <p role="alert">{data.statusMessage}</p>}
    {error && <p role="alert">{error}</p>}
    {message && <p role="status">{message}</p>}

    <section className="card editor">
      <h2>Connection</h2>
      <dl className="details">
        <div><dt>Host (apps on this server)</dt><dd><code>{data.containerName}</code> port <code>{data.port}</code></dd></div>
        {data.engine !== "redis" && <div><dt>Database</dt><dd><code>{data.dbName}</code></dd></div>}
        <div><dt>User</dt><dd><code>{data.username}</code></dd></div>
        <div><dt>Password</dt><dd><Secret value={data.password} label="password" /></dd></div>
        <div><dt>Connection URL</dt><dd><Secret value={data.internalUrl} label="connection URL" /></dd></div>
        {data.publicUrl && <div><dt>From outside</dt><dd><Secret value={data.publicUrl} label="public connection URL" /></dd></div>}
      </dl>
      <p className="empty">Apps get this URL through a link (below), so there is nothing to copy into their variables.</p>
    </section>

    <section className="card editor">
      <h2>Linked projects</h2>
      {data.links.length === 0 && <p className="empty">Not linked to any project yet.</p>}
      {data.links.map(link => <div className="domainRow" key={link.project_id}>
        <div><span><a href={"#project/" + link.project_id + "/settings/environment"}>{link.project_name}</a> reads <code>{link.env_var}</code></span></div>
        <button type="button" className="quiet" disabled={busy} onClick={() => {
          if (confirm(`Unlink ${link.project_name}? Its next deployment no longer gets ${link.env_var}.`)) {
            run(() => api(`/databases/${id}/links/${link.project_id}`, "DELETE"), "Unlinked. Redeploy the project to apply.");
          }
        }}>Unlink</button>
      </div>)}
      <form className="domainAdd" onSubmit={event => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        run(() => api(`/databases/${id}/links`, "POST", { projectId: form.get("projectId"), envVar: form.get("envVar") || undefined }),
          "Linked. Redeploy the project so the app gets the variable.");
      }}>
        <label>Project<select name="projectId" required>
          {linkable.map(project => <option key={project.id} value={project.id}>{project.name}{project.team_name && " · " + project.team_name}</option>)}
        </select></label>
        <label>Variable<input name="envVar" pattern="[A-Za-z_][A-Za-z0-9_]*" placeholder={data.defaultEnvVar} /></label>
        <button disabled={busy || !linkable.length}>Link</button>
      </form>
      <p className="empty">The app reads its connection URL from <code>{data.defaultEnvVar}</code> unless you choose another name.
        You can link local projects you manage. Anyone who can deploy code there can use the database credentials.</p>
    </section>

    <section className="card editor">
      <h2>Public access</h2>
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
    </section>

    <Backups data={data} destinations={destinations} busy={busy} run={run} onRestore={setRestoring} />

    {restoring && <RestoreDialog backup={restoring} source={data} databases={siblings} onClose={() => setRestoring(null)}
      onDone={target => { setRestoring(null); setMessage(`Restore into ${target.name} queued.`); if (target.id === id) load(); else location.hash = "database/" + target.id; }} />}

    {data.restores.length > 0 && <section className="card editor">
      <h2>Restores into this database</h2>
      <table className="jobs">
        <thead><tr><th>Started</th><th>From backup</th><th>Status</th></tr></thead>
        <tbody>{data.restores.map(restore => <tr key={restore.id}>
          <td>{when(restore.created_at)}</td>
          <td>{restore.backup_created_at ? `${restore.source_name ?? "deleted database"}, ${when(restore.backup_created_at)}` : "deleted backup"}</td>
          <td><JobStatus status={restore.status} />{restore.error_message && <pre className="jobError">{restore.error_message}</pre>}</td>
        </tr>)}</tbody>
      </table>
    </section>}

    <section className="card editor dangerZone">
      <h3>Restart</h3>
      <p className="empty">Recreates the container on the same volume: the data stays.</p>
      <button type="button" className="quiet" disabled={busy} onClick={() => run(() => api(`/databases/${id}/restart`, "POST"), "Restarted.")}>Restart database</button>
      <h3>Delete database</h3>
      <p className="empty">Removes the container and its volume with all data, and unlinks it from every project. Backup files stay in their destinations.</p>
      <button type="button" className="danger" disabled={busy} onClick={() => {
        if (prompt(`Type "${data.name}" to delete this database and all its data.`) !== data.name) return;
        run(async () => { await api("/databases/" + id, "DELETE"); location.hash = "databases"; });
      }}>Delete {data.name}</button>
    </section>
  </>;
}

function Backups({ data, destinations, busy, run, onRestore }) {
  const [schedule, setSchedule] = useState({
    destinationId: data.backup.destinationId ?? "", intervalHours: data.backup.intervalHours, keep: data.backup.keep,
  });
  useEffect(() => {
    setSchedule({ destinationId: data.backup.destinationId ?? "", intervalHours: data.backup.intervalHours, keep: data.backup.keep });
  }, [data.backup.destinationId, data.backup.intervalHours, data.backup.keep]);

  return <section className="card editor">
    <div className="sectionTitle"><h2>Backups</h2>
      <button type="button" disabled={busy || !schedule.destinationId} title={schedule.destinationId ? undefined : "Choose a destination first"}
        onClick={() => run(() => api(`/databases/${data.id}/backups`, "POST", { destinationId: schedule.destinationId }), "Backup queued.")}>Back up now</button>
    </div>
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
  </section>;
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

  return <section className="card editor restoreDialog" role="dialog" aria-labelledby="restore-title">
    <h2 id="restore-title">Restore a backup</h2>
    <dl className="details">
      <div><dt>Backup</dt><dd>{source.name}, taken {when(backup.started_at || backup.created_at)} ({formatBytes(backup.size_bytes)})</dd></div>
      <div><dt>Stored in</dt><dd>{backup.destination_name ?? "removed destination"} <small className="empty"><code>{backup.location}</code></small></dd></div>
    </dl>
    <form onSubmit={submit}>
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
  </section>;
}

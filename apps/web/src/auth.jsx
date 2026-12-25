import React, { useEffect, useState, useSyncExternalStore } from "react";

import { ResourceDialog } from "./resources.jsx";
import { SettingsSection, CopyButton } from "./coolify/settings.jsx";
import { Mark } from "./brand.jsx";

const storageKey = "runix-api-key";
const readKey = () => localStorage.getItem(storageKey);

function subscribe(listener) {
  window.addEventListener("storage", listener);
  window.addEventListener("runix-session", listener);
  return () => {
    window.removeEventListener("storage", listener);
    window.removeEventListener("runix-session", listener);
  };
}

function setKey(key) {
  if (key) localStorage.setItem(storageKey, key);
  else localStorage.removeItem(storageKey);
  me = null;
  window.dispatchEvent(new Event("runix-session"));
}

export async function logout() {
  const key = readKey();
  setKey(null);
  if (key) await fetch("/api/auth/logout", { method: "POST", headers: { Authorization: "Bearer " + key } }).catch(() => {});
}

export async function api(path, method = "GET", body, key = readKey(), signal) {
  const response = await fetch("/api" + path, {
    method, signal,
    headers: { ...(key && { Authorization: "Bearer " + key }), ...(body && { "Content-Type": "application/json" }) },
    body: body ? JSON.stringify(body) : undefined,
    cache: "no-store"
  });
  if (response.status === 401 && key && key === readKey()) setKey(null);
  if (response.status === 204) return;
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.message || data.error || "Request failed"), { code: data.code, owned: data.owned });
  return data;
}

/**
 * Deletes something that runs on a remote server. When that server does not answer, offers to
 * remove it from Runix only. Resolves to false when the user decides not to.
 */
export async function deleteWithServer(path) {
  try {
    await api(path, "DELETE");
  } catch (err) {
    if (err.code !== "server_unreachable") throw err;
    if (!confirm(err.message + "\n\nIf the server is gone for good, you can remove this from Runix anyway. " +
      "Anything still on that server stays there, including its data. Remove it from Runix?")) return false;
    await api(path + "?force=true", "DELETE");
  }
  return true;
}

export function runtimeLogsUrl(id, service) {
  return "/api/deployments/" + encodeURIComponent(id) + "/runtime-logs?" + new URLSearchParams({ token: readKey(), ...(service && { service }) });
}

// Fetch streams can send the session in a header instead of putting it in a URL.
export async function openLogStream(path, signal) {
  const response = await fetch("/api" + path, { signal, cache: "no-store",
    headers: { Accept: "text/event-stream", Authorization: "Bearer " + readKey() } });
  if (!response.ok || !response.headers.get("content-type")?.includes("text/event-stream")) {
    const problem = await response.json().catch(() => null);
    throw new Error(problem?.error || "Could not open the log stream.");
  }
  return response.body.pipeThrough(new TextDecoderStream()).getReader();
}

// The signed-in account, loaded once per session.
let me = null;
export function useMe() {
  const [value, setValue] = useState(me);
  useEffect(() => {
    if (me) return;
    let current = true;
    api("/auth/me").then(result => { me = result; if (current) setValue(result); }, () => {});
    return () => { current = false; };
  }, []);
  return value;
}

function AuthForm({ mode, config, onMode }) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const setup = mode === "setup";
  const needsKey = setup && !config.localSetup;
  async function submit(event) {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(event.currentTarget));
    setBusy(true);
    setError("");
    try {
      if (mode === "key") {
        const token = data.token.trim();
        await api("/auth/me", "GET", undefined, token);
        setKey(token);
        return;
      }
      if (mode !== "login" && data.password !== data.confirm) throw new Error("The passwords do not match");
      if (mode === "reset") {
        const { token } = await api("/auth/reset", "POST", {
          email: data.email, code: data.code.trim(), newPassword: data.password, client: "dashboard" }, null);
        setKey(token);
        return;
      }
      const { token } = await api(mode === "login" ? "/auth/login" : "/auth/signup", "POST", {
        email: data.email, password: data.password, client: "dashboard",
        ...(mode !== "login" && { name: data.name }), ...(needsKey && { setupKey: data.setupKey.trim() }),
      }, null);
      if (setup) location.hash = "welcome";
      setKey(token);
    } catch (err) { setError(err.message); }
    finally { setBusy(false); }
  }
  const titles = { login: "Sign in to Runix", signup: "Create your Runix account", setup: "Set up Runix", key: "Sign in with an API key", reset: "Set a new password" };
  const actions = { login: "Sign in", key: "Sign in", reset: "Set password and sign in" };
  return <main className="login">
    <div className="authPanel">
    <div className="wordmark"><Mark />Runix</div>
    <h1>{titles[mode]}</h1>
    {setup && !needsKey && <p className="empty">Create your first administrator account on this computer. Other devices need the setup key.</p>}
    {needsKey && <p className="empty">Create the first administrator account with the setup key printed by the installer.
      For Docker Compose, run <code>.\install.ps1</code> or <code>sh install.sh</code> again in the Runix folder to see it.
      Keep this key private. It grants full access to the server.</p>}
    {mode === "reset" && <p className="empty">Ask an administrator of this server for a reset code: they create one under Settings → Users.
      Administrators who are locked out can use the setup key instead.</p>}
    <form className="card editor" onSubmit={submit} key={mode}>
      {mode === "key" ? <label>API key<input autoFocus required type="password" name="token" autoComplete="current-password" /></label> : <>
        {mode === "reset" && <label>Reset code<input required type="password" name="code" autoComplete="off" /></label>}
        {(mode === "signup" || setup) && <label>Name<input name="name" autoComplete="name" maxLength={120} placeholder="Ada Lovelace" /></label>}
        <label>Email<input autoFocus required placeholder="you@example.com" type="email" name="email" autoComplete="email" maxLength={254} /></label>
        <label>{mode === "reset" ? "New password" : "Password"}<input required type="password" name="password" minLength={8} maxLength={200}
          autoComplete={mode === "login" ? "current-password" : "new-password"} /></label>
        {mode !== "login" && <label>Confirm password<input required type="password" name="confirm" minLength={8} maxLength={200} autoComplete="new-password" /></label>}
        {needsKey && <label>Setup key<input required type="password" name="setupKey" autoComplete="off" /></label>}
      </>}
      {error && <p role="alert">{error}</p>}
      <button disabled={busy}>{actions[mode] ?? "Create account"}</button>
    </form>
    {!setup && <p className="authSwitch">
      {mode !== "login" && <button className="linkButton" type="button" onClick={() => onMode("login")}>Sign in with email</button>}
      {mode === "login" && config?.signupOpen && <button className="linkButton" type="button" onClick={() => onMode("signup")}>Create an account</button>}
      {mode === "login" && <button className="linkButton" type="button" onClick={() => onMode("reset")}>Forgot password?</button>}
      {mode !== "key" && <button className="linkButton" type="button" onClick={() => onMode("key")}>Use an API key</button>}
    </p>}
    </div>
  </main>;
}

export function AuthGate({ dashboard: Dashboard }) {
  const key = useSyncExternalStore(subscribe, readKey);
  const [config, setConfig] = useState(null);
  const [mode, setMode] = useState("login");
  useEffect(() => {
    if (key) return;
    api("/auth/config", "GET", undefined, null).then(value => {
      if (value.needsSetup && !value.localSetup && value.localDashboard &&
          ["localhost", "127.0.0.1"].includes(location.hostname) && location.port !== new URL(value.localDashboard).port) {
        location.replace(value.localDashboard);
        return;
      }
      setConfig(value);
      setMode(value.needsSetup ? "setup" : "login");
    }, () => setConfig({ needsSetup: false, signupOpen: false }));
  }, [key]);
  if (key) return <Dashboard key={key} />;
  if (!config) return <main className="login"><p className="empty">Loading…</p></main>;
  return <AuthForm mode={mode} config={config} onMode={setMode} />;
}

export function Account() {
  const user = useMe();
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  if (!user) return null;
  async function changePassword(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = Object.fromEntries(new FormData(form));
    setBusy(true);
    setMessage("");
    try {
      if (data.newPassword !== data.confirm) throw new Error("The new passwords do not match");
      await api("/auth/password", "POST", { currentPassword: data.currentPassword, newPassword: data.newPassword });
      form.reset();
      setMessage("Password changed. Your other dashboard and CLI logins were signed out. API keys still work.");
    } catch (err) { setMessage(err.message); }
    finally { setBusy(false); }
  }
  return <><SettingsSection title="Account">
    <dl className="details">
      <div><dt>Signed in as</dt><dd>{user.root ? "The server key (RUNIX_API_KEY): every project on this server" : <>{user.name && <>{user.name} · </>}{user.email}</>}</dd></div>
      {!user.root && <div><dt>Role</dt><dd>{user.admin ? "Admin" : "Member"}</dd></div>}
      {user.limits && <div><dt>Limits</dt><dd>Up to {user.limits.projects} projects, {user.limits.memoryLimitMb} MB memory and {user.limits.cpuLimit} CPU per project</dd></div>}
    </dl>
  </SettingsSection>
    {!user.root && <SettingsSection title="Password">
      <form className="editor nested" onSubmit={changePassword}>
        <label>Current password<input required type="password" name="currentPassword" autoComplete="current-password" /></label>
        <label>New password<input required type="password" name="newPassword" minLength={8} maxLength={200} autoComplete="new-password" /></label>
        <label>Confirm new password<input required type="password" name="confirm" minLength={8} maxLength={200} autoComplete="new-password" /></label>
        <button disabled={busy}>Change password</button>
        {message && <p role="status">{message}</p>}
      </form>
    </SettingsSection>}
  </>;
}

export function AdminSettings() {
  const [query, setQuery] = useState("");
  const user = useMe();
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [reset, setReset] = useState(null);
  const isAdmin = user?.admin;
  useEffect(() => {
    if (isAdmin) api("/admin/users").then(setData, err => setError(err.message));
  }, [isAdmin]);
  if (!isAdmin) return null;
  async function run(action) {
    setBusy(true);
    setError("");
    try { await action(); setData(await api("/admin/users")); }
    catch (err) { setError(err.message); }
    finally { setBusy(false); }
  }
  const count = (n, name) => n + " " + name + (n === 1 ? "" : "s");
  async function createReset(item) {
    const { code, expiresAt } = await api("/admin/users/" + item.id + "/reset", "POST");
    setReset({ email: item.email, code, expiresAt });
  }
  async function remove(item) {
    if (!confirm("Delete the account " + item.email + "? Its sessions and API keys stop working. This cannot be undone.")) return;
    try {
      await api("/admin/users/" + item.id, "DELETE");
    } catch (err) {
      if (err.code !== "owns") throw err;
      const { projects, databases, teams } = err.owned;
      const what = [[projects, "project"], [databases, "database"], [teams, "team"]].filter(([n]) => n).map(([n, name]) => count(n, name)).join(", ");
      if (!confirm(item.email + " still owns " + what + ". Delete the account and keep them? " +
        "Projects of a team go to the team's owner, everything else goes to you. They keep running.")) return;
      await api("/admin/users/" + item.id + "?transfer=true", "DELETE");
    }
    setReset(null);
  }
  const matches = data?.users.filter(item => [item.email, item.name].some(value =>
    (value || "").toLowerCase().includes(query.trim().toLowerCase())));
  return <><SettingsSection title="Registration">
    {data && <label className="toggle">
      <input type="checkbox" checked={data.signupOpen} disabled={busy}
        onChange={event => run(() => api("/admin/settings", "PATCH", { signupOpen: event.target.checked }))} />
      Anyone with the link can create an account
      <small className="empty">Every account can run its own apps on this server. Leave this off unless you trust who signs up.</small>
    </label>}
    {error && <p role="alert">{error}</p>}
  </SettingsSection>
  <SettingsSection title="Users" actions={<span className="total">{matches?.length}</span>}>
    <input type="search" aria-label="Search users" placeholder="Search by name or email…" value={query} onChange={e => setQuery(e.target.value)} />
    {reset && <div className="sourceField">
      <label>Send this reset code to {reset.email}. It is shown once and works once, until {new Date(reset.expiresAt).toLocaleString()}.
        <input readOnly value={reset.code} onFocus={event => event.target.select()} />
        <small className="empty">They enter it under “Forgot password?” on the sign-in page.</small></label>
      <CopyButton text={reset.code} label="reset code" />
      <button className="quiet" onClick={() => setReset(null)}>Done</button>
    </div>}
    {matches?.length === 0 && <p className="empty">No matching users.</p>}
    {matches?.map(item => <div className="repoRow" key={item.id}>
      <div><strong>{item.name || item.email}</strong> {item.name && <small className="empty">{item.email}</small>}
        {item.is_admin && <small className="badge">Admin</small>}
        <div><small className="empty">{count(item.projects, "project")} · {count(item.databases, "database")} · joined {new Date(item.created_at).toLocaleDateString()}</small></div></div>
      {item.id !== user.id && <div className="actions">
        <button className="quiet" disabled={busy} onClick={() => run(() => createReset(item))}>Reset password</button>
        <button className="quiet" disabled={busy}
          onClick={() => run(() => api("/admin/users/" + item.id, "PATCH", { admin: !item.is_admin }))}>
          {item.is_admin ? "Remove admin" : "Make admin"}</button>
        <button className="quiet" disabled={busy} onClick={() => run(() => remove(item))}>Delete</button>
      </div>}
    </div>)}
  </SettingsSection></>;
}

export function KeySettings() {
  const [creating, setCreating] = useState(false);
  const [query, setQuery] = useState("");
  const [keys, setKeys] = useState(null);
  const [secret, setSecret] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api("/api-keys").then(setKeys).catch(err => setError(err.message));
  }, []);
  async function create(event) {
    event.preventDefault();
    const form = event.currentTarget;
    setBusy(true);
    setError("");
    try {
      const { key, ...metadata } = await api("/api-keys", "POST", { name: new FormData(form).get("name") });
      setCreating(false);
      setSecret(key);
      setKeys(previous => [metadata, ...previous]);
      form.reset();
    } catch (err) { setError(err.message); }
    finally { setBusy(false); }
  }
  async function revoke(item) {
    if (!window.confirm((item.kind === "cli" ? "Sign out “" : "Revoke the API key “") + item.name + "”?")) return;
    setBusy(true);
    setError("");
    try {
      await api("/api-keys/" + item.id, "DELETE");
      setKeys(previous => previous.filter(key => key.id !== item.id));
      setSecret("");
      await api("/api-keys"); // Recheck the session after possible self-revocation.
    } catch (err) { setError(err.message); }
    finally { setBusy(false); }
  }
  const matches = keys?.filter(item => item.name.toLowerCase().includes(query.trim().toLowerCase()));
  return <SettingsSection title="API keys" actions={<button disabled={!keys || busy} onClick={() => {
    setCreating(true); setSecret(""); setError("");
  }}>Create key</button>}>
    <p className="empty">Use an API key for scripts and CI. It works until you revoke it.
      Logins of the CLI (<code>runix login</code>) are listed too: they end after 90 days without use, or when you change your password.</p>
    {creating && <ResourceDialog title="Create API key" busy={busy} onClose={() => { setCreating(false); setError(""); }}>
      <form className="editor" onSubmit={create}>
        <label>Key name<input required maxLength={160} name="name" placeholder="Deployment automation" /></label>
        {error && <p role="alert">{error}</p>}
        <button disabled={busy}>Create key</button>
      </form>
    </ResourceDialog>}
    {secret && <div className="sourceField">
      <label>Copy this key now. It is shown once.<input readOnly value={secret} onFocus={event => event.target.select()} /></label>
      <CopyButton text={secret} label="API key" />
      <button className="quiet" onClick={() => setSecret("")}>Done</button>
    </div>}
    {error && !creating && <p role="alert">{error}</p>}
    {!!keys?.length && <input type="search" aria-label="Search API keys" placeholder="Search keys…" value={query} onChange={e => setQuery(e.target.value)} />}
    {matches?.length === 0 && <p className="empty">{keys.length ? "No matching keys." : "No stored API keys."}</p>}
  {matches?.map(item => <div className="repoRow" key={item.id}>
    <div><strong>{item.name}</strong> <code>{item.prefix}…</code> {item.kind === "cli" && <small className="badge">CLI login</small>}
      <div>Created {new Date(item.created_at).toLocaleString()} · Last used {item.last_used_at ? new Date(item.last_used_at).toLocaleString() : "never"}
        {item.expires_at && " · Expires " + new Date(item.expires_at).toLocaleDateString()}</div></div>
    <button className="quiet" disabled={busy} onClick={() => revoke(item)}>{item.kind === "cli" ? "Sign out" : "Revoke"}</button>
  </div>)}</SettingsSection>;
}

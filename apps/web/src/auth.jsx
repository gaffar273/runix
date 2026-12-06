import React, { useEffect, useState, useSyncExternalStore } from "react";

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
  window.dispatchEvent(new Event("runix-session"));
}

export function logout() { setKey(null); }

export async function api(path, method = "GET", body, key = readKey()) {
  const response = await fetch("/api" + path, {
    method,
    headers: { Authorization: "Bearer " + key, ...(body && { "Content-Type": "application/json" }) },
    body: body ? JSON.stringify(body) : undefined,
    cache: "no-store"
  });
  if (response.status === 401 && key === readKey()) logout();
  if (response.status === 204) return;
  const data = await response.json();
  if (!response.ok) throw new Error(data.message || data.error || "Request failed");
  return data;
}

export function runtimeLogsUrl(id) {
  return "/api/deployments/" + encodeURIComponent(id) + "/runtime-logs?" + new URLSearchParams({ token: readKey() });
}

export function AuthGate({ dashboard: Dashboard }) {
  const key = useSyncExternalStore(subscribe, readKey);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function login(event) {
    event.preventDefault();
    const token = new FormData(event.currentTarget).get("token").trim();
    setBusy(true);
    setError("");
    try {
      await api("/api-keys", "GET", undefined, token);
      setKey(token);
    } catch (err) { setError(err.message); }
    finally { setBusy(false); }
  }
  if (key) return <Dashboard key={key} />;
  return <main className="login"><h1>Sign in to Runix</h1>
    <form className="card editor" onSubmit={login}>
      <label>API key<input autoFocus required type="password" name="token" autoComplete="current-password" /></label>
      {error && <p role="alert">{error}</p>}
      <button disabled={busy}>Sign in</button>
    </form></main>;
}

export function KeySettings() {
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
      setSecret(key);
      setKeys(previous => [metadata, ...previous]);
      form.reset();
    } catch (err) { setError(err.message); }
    finally { setBusy(false); }
  }
  async function revoke(item) {
    if (!window.confirm("Revoke the API key “" + item.name + "”?")) return;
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
  return <><h1>Settings</h1><form className="card editor" onSubmit={create}>
    <h2>API keys</h2><label>Key name<input required maxLength={160} name="name" placeholder="Deployment automation" /></label>
    <button disabled={busy || !keys}>Create key</button>
    {secret && <label>Copy this key now. It is shown once.<input readOnly value={secret} onFocus={event => event.target.select()} /></label>}
  </form>{error && <p role="alert">{error}</p>}
  {keys?.length === 0 && <p>No stored API keys.</p>}
  {keys?.map(item => <div className="card resourceTitle" key={item.id}>
    <div><strong>{item.name}</strong> <code>{item.prefix}…</code>
      <div>Created {new Date(item.created_at).toLocaleString()} · Last used {item.last_used_at ? new Date(item.last_used_at).toLocaleString() : "never"}</div></div>
    <button className="quiet" disabled={busy} onClick={() => revoke(item)}>Revoke</button>
  </div>)}</>;
}

import { SettingsSection } from "./coolify/settings.jsx";
import React, { useEffect, useState } from "react";
import { api } from "./auth.jsx";

// Ties a trip to GitHub to this browser tab, so a stray link cannot complete it.
const stateKey = "runix-github-state";

function goToGithub(url, kind) {
  const nonce = crypto.randomUUID();
  sessionStorage.setItem(stateKey, JSON.stringify({ nonce, kind }));
  const target = new URL(url);
  target.searchParams.set("state", nonce);
  location.href = target.href;
}

export function slugify(value) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 63).replace(/-+$/, "");
}

/** Finishes a trip to GitHub: GitHub sends the browser back to "/?code=…&state=…". */
export function GithubReturn() {
  const [message, setMessage] = useState("");
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const code = params.get("code");
    if (!code) return;
    history.replaceState(null, "", location.pathname + "#settings/github");
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    const saved = JSON.parse(sessionStorage.getItem(stateKey) || "null");
    sessionStorage.removeItem(stateKey);
    const state = params.get("state");
    // GitHub drops the state when someone installs the app from its own GitHub page.
    if (saved?.nonce !== state && !params.has("installation_id")) {
      setMessage("This GitHub sign-in was not started from this browser tab. Try again from Settings.");
      return;
    }
    const step = saved?.kind === "manifest" && saved.nonce === state
      ? api("/github/app", "POST", { code }).then(app => {
          setMessage(`Created the GitHub App ${app.name}. Opening GitHub to install it…`);
          goToGithub(`https://github.com/apps/${app.slug}/installations/new`, "install");
        })
      : api("/github/installations", "POST", { code }).then(result => setMessage(result.installations
          ? `GitHub connected: ${result.installations} account${result.installations === 1 ? "" : "s"} can deploy from here.`
          : "GitHub answered, but the app is not installed on any account you can access yet."));
    step.catch(err => setMessage(err.message)).finally(() => window.dispatchEvent(new Event("runix-github")));
  }, []);
  if (!message) return null;
  return <p className="card notice" role="status">{message}
    <button className="quiet" type="button" onClick={() => setMessage("")}>Dismiss</button></p>;
}

function useGithub() {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let current = true;
    const load = () => api("/github").then(value => current && setData(value), err => current && setError(err.message));
    load();
    window.addEventListener("runix-github", load);
    return () => { current = false; window.removeEventListener("runix-github", load); };
  }, []);
  return [data, error, setData];
}

export function GithubSettings() {
  const [data, error] = useGithub();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  function createApp(event) {
    event.preventDefault();
    const org = new FormData(event.currentTarget).get("org").trim();
    const origin = location.origin;
    const manifest = {
      name: ("Runix " + location.hostname.replace(/\./g, "-")).slice(0, 34),
      url: origin,
      // GitHub can only deliver pushes to a public HTTPS address.
      hook_attributes: { url: origin + "/webhooks/github", active: location.protocol === "https:" },
      redirect_url: origin + "/",
      callback_urls: [origin + "/"],
      request_oauth_on_install: true,
      public: true,
      default_permissions: { contents: "read", metadata: "read", pull_requests: "write" },
      default_events: ["push", "pull_request"],
    };
    const nonce = crypto.randomUUID();
    sessionStorage.setItem(stateKey, JSON.stringify({ nonce, kind: "manifest" }));
    const form = document.createElement("form");
    form.method = "post";
    form.action = (org ? `https://github.com/organizations/${encodeURIComponent(org)}/settings/apps/new` :
      "https://github.com/settings/apps/new") + "?state=" + nonce;
    const input = Object.assign(document.createElement("input"), { type: "hidden", name: "manifest", value: JSON.stringify(manifest) });
    form.append(input);
    document.body.append(form);
    form.submit();
  }

  async function run(action) {
    setBusy(true);
    setMessage("");
    try { await action(); window.dispatchEvent(new Event("runix-github")); }
    catch (err) { setMessage(err.message); }
    finally { setBusy(false); }
  }

  if (error) return <SettingsSection title="GitHub"><p role="alert">{error}</p></SettingsSection>;
  if (!data) return <SettingsSection title="GitHub"><p className="empty">Loading…</p></SettingsSection>;
  if (!data.app && !data.canManageApp) return <SettingsSection title="GitHub">
    <p className="empty">GitHub is not set up on this server yet. Ask an admin to create the Runix GitHub App under
      Settings → GitHub. Until then, public repositories deploy from their URL, and <code>runix deploy</code> works for any folder.</p>
  </SettingsSection>;
  if (!data.app) return <form onSubmit={createApp}>
    <SettingsSection title="Connect a GitHub App">
    <p className="empty">Create a GitHub App for this Runix server. It lets you pick repositories from a list, deploy
      private ones, and deploy on every push. Pull request write access lets Runix post preview links. GitHub asks you to confirm, then you choose
      which repositories Runix may read.</p>
    <label>Organization <small className="empty">(optional: leave empty to create the app on your personal account)</small>
      <input name="org" placeholder="my-company" pattern="[A-Za-z0-9-]+" /></label>
    <button>Create GitHub App</button>
  </SettingsSection></form>;

  const { app, installations } = data;
  return <SettingsSection title={<>GitHub</>} actions={<><a href={app.htmlUrl} target="_blank" rel="noreferrer">{app.name} ↗</a></>}>
    {installations.length ? <div className="repoList">
      {installations.map(item => <div className="repoRow" key={item.id}>
        <div><strong>{item.account_login}</strong> <small className="empty">{item.account_type}</small></div>
        <div className="actions">
          <a className="quiet actionLink" href={item.manageUrl} target="_blank" rel="noreferrer">Choose repositories ↗</a>
          <button className="quiet" disabled={busy} onClick={() => run(() => api("/github/installations/" + item.id, "DELETE"))}>Remove</button>
        </div>
      </div>)}
    </div> : <p className="empty">No GitHub account connected yet. Install the app to choose which repositories Runix can deploy.</p>}
    <div className="actions">
      <button type="button" onClick={() => goToGithub(`https://github.com/apps/${app.slug}/installations/new`, "install")}>
        ＋ Add GitHub account or organization</button>
      <button type="button" className="quiet" title="Use this if you already installed the app on GitHub"
        onClick={() => goToGithub(`https://github.com/login/oauth/authorize?client_id=${encodeURIComponent(app.clientId)}`, "signin")}>
        Sync from GitHub</button>
    </div>
    {message && <p role="alert">{message}</p>}
    {data.canManageApp && <details className="dangerZone"><summary>Disconnect the GitHub App</summary>
      <p className="empty">Runix forgets the app and its accounts. Delete the app on GitHub too, from its settings page.</p>
      <button type="button" className="danger" disabled={busy}
        onClick={() => confirm("Disconnect the GitHub App? Private repositories stop deploying.") && run(() => api("/github/app", "DELETE"))}>
        Disconnect</button>
    </details>}
  </SettingsSection>;
}

/** Lists repositories from connected GitHub accounts; picking one fills in the new-project form. */
export function RepoPicker({ onPick }) {
  const [data] = useGithub();
  const [repos, setRepos] = useState(null);
  const [error, setError] = useState("");
  const [search, setSearch] = useState("");
  const connected = Boolean(data?.app && data.installations.length);
  useEffect(() => {
    if (!connected) return;
    api("/github/repos").then(setRepos, err => setError(err.message));
  }, [connected]);

  if (!data) return null;
  if (!connected) return <p className="empty">Public repositories work with a URL in Project details. To pick from your repositories
    and deploy private ones, <a href="#settings/github">connect GitHub in Settings</a>.</p>;
  const query = search.trim().toLowerCase();
  const matches = (repos ?? []).filter(repo => repo.fullName.toLowerCase().includes(query)).slice(0, 8);
  return <div className="repoPicker">
    <input type="search" aria-label="Search your repositories" placeholder="Search your GitHub repositories…"
      value={search} onChange={event => setSearch(event.target.value)} />
    {error && <p role="alert">{error}</p>}
    <div className="repoList">
      {repos === null && !error && <p className="empty">Loading repositories…</p>}
      {repos && !matches.length && <p className="empty">No repositories match. Give the app access to more under Settings → GitHub.</p>}
      {matches.map(repo => <div className="repoRow" key={repo.fullName}>
        <div><strong>{repo.fullName}</strong> {repo.private && <small className="badge">Private</small>}
          {repo.pushedAt && <small className="empty"> · pushed {new Date(repo.pushedAt).toLocaleDateString()}</small>}</div>
        <button type="button" className="quiet" onClick={() => onPick(repo)}>Import</button>
      </div>)}
    </div>
  </div>;
}

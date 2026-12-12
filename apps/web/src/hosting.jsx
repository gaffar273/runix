import { SettingsSection } from "./coolify/settings.jsx";
import React, { useActionState, useEffect, useState } from "react";
import { api, useMe } from "./auth.jsx";
import { copyTextToClipboard } from "./coolify/clipboard.js";

function ShareLink({ link }) {
  return link.status === "connected" && link.url
    ? <a href={link.url} target="_blank" rel="noreferrer">{link.url}</a>
    : <span>{link.status === "connecting" ? "Connecting…" : "Disconnected"}</span>;
}

export function QuickLink({ project }) {
  const admin = useMe()?.admin;
  const route = "/projects/" + project.id + "/share";
  const [link, setLink] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!admin || busy) return;
    let current = true;
    const timer = setTimeout(async () => {
      try {
        const result = await api(route);
        if (current) { setLink(result); setError(""); }
      } catch (err) { if (current) setError(err.message); }
    }, !link || link.status === "loading" ? 0 : link.status === "connecting" ? 2500 : 15000);
    return () => { current = false; clearTimeout(timer); };
  }, [route, admin, link, busy]);

  async function change(method) {
    if (method === "PUT" && !confirm("Make " + project.name + " public through Cloudflare? Anyone with the link can access this app.")) return;
    setBusy(true);
    setError("");
    try { setLink(await api(route, method) ?? { status: "off" }); }
    catch (err) { setError(err.message); }
    finally { setBusy(false); }
  }

  if (!admin) return null;
  const enabled = link && !["off", "loading"].includes(link.status);
  return <SettingsSection title="Temporary public link" actions={<>{enabled ?
         <button className="quiet" disabled={busy} onClick={() => change("DELETE")}>Stop sharing</button> :
        <button className="quiet" disabled={busy || !link || link.status === "loading"} onClick={() => change("PUT")}>{busy ? "Starting…" : "Get a public link"}</button>}
    </>}>
    {enabled && <div className="resourceActions" aria-live="polite">
      <ShareLink link={link} />
      {link.status === "connected" && <button className="quiet" onClick={() => copyTextToClipboard(link.url)}>Copy link</button>}
      {link.status === "error" && <button className="quiet" disabled={busy} onClick={() => change("PUT")}>Retry</button>}
    </div>}
    <small className="empty">Anyone with the link can visit. The URL changes when the tunnel restarts.
      For production, use <a href="#settings/tailscale">Tailscale Funnel</a> or a domain.</small>
    {error && <p role="alert">{error} <button className="quiet" onClick={() => setLink({ status: "loading" })}>Refresh</button></p>}
  </SettingsSection>;
}

function PauseNotice({ deadline, automatic }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.ceil((deadline - now) / 1000);
  if (seconds <= 0) return null;
  return <div className="notice">
    <span role="alert">{automatic ? "Runix will stop local hosting when the timer ends. Save your work." :
      "Docker Desktop pause planned. Local apps and public links may go offline. Save your work."}</span>
    <strong role="timer">{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}</strong>
  </div>;
}

export function PowerWarning({ manage = false }) {
  const [warning, setWarning] = useState(null);
  const [notice, setNotice] = useState(null);
  const updateNotice = data => setNotice(data?.pauseInMs
    ? { deadline: Date.now() + data.pauseInMs, automatic: data.automatic } : null);
  const [error, change, pending] = useActionState(async (_, form) => {
    try {
      updateNotice(await api("/admin/pause-notice", form.get("method"), undefined, undefined, AbortSignal.timeout(6000)));
      return "";
    } catch (err) { return "Could not update the pause notice. " + err.message; }
  }, "");
  useEffect(() => {
    if (pending) return;
    let current = true;
    let timer;
    let controller;
    async function check() {
      controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 6000);
      const data = await api("/hosting/warnings", "GET", undefined, undefined, controller.signal).catch(() => null);
      clearTimeout(timeout);
      if (!current) return;
      setWarning(data ? data.power ?? "online" : "offline");
      updateNotice(data);
      timer = setTimeout(check, data ? data.pauseInMs ? Math.min(data.pauseInMs, 5000) : 15000 : 5000);
    }
    check();
    return () => { current = false; clearTimeout(timer); controller.abort(); };
  }, [pending]);
  if (warning === "offline") return <p role="alert">Runix is unreachable. Check the host connection and resume Docker Desktop if paused. Retrying…</p>;
  return <>
    {warning === "sleeping-soon" && <p role="alert">Windows may sleep soon and interrupt hosting. {!manage && <a href="#settings/hosting">Check hosting status</a>}</p>}
    {notice && <PauseNotice {...notice} />}
    {manage && <form action={change} className="resourceActions">
      <input type="hidden" name="method" value={notice ? "DELETE" : "PUT"} />
      <button className="quiet" disabled={!warning || pending}>{pending ? "Updating…" :
        notice?.automatic ? "Cancel pause" : notice ? "Cancel warning" : "Warn before pause"}</button>
      <small className="empty">{notice?.automatic ? "Cancelling keeps this Runix installation online." :
        <>This button only warns users. To warn users and stop hosting automatically, run <code>runix pause</code> on the host.</>}</small>
      {error && <p role="alert">{error}</p>}
    </form>}
  </>;
}

export function HostingStatus() {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let current = true;
    let timer;
    async function refresh() {
      try {
        const signal = AbortSignal.timeout(12000);
        const [hosting, named, tailscale] = await Promise.all(["hosting", "tunnel", "tailscale"].map(path =>
          api("/admin/" + path, "GET", undefined, undefined, signal)));
        if (current) {
          setData({ ...hosting, tunnel: named.tunnel, funnels: tailscale.funnels });
          setError("");
        }
      } catch (err) { if (current) setError(err.message); }
      if (current) timer = setTimeout(refresh, 15000);
    }
    refresh();
    return () => { current = false; clearTimeout(timer); };
  }, []);
  return <><SettingsSection title="Server health">
    {error && <p role="alert">Status unavailable. Check Docker and the host connection. {error}</p>}
    {!data && !error && <p>Checking host…</p>}
    {data && !error && <>
      {!data.docker && <p role="alert">Docker is unreachable. Check Docker Desktop on the host.</p>}
      <dl className="details hostDetails">
        <div><dt>Docker</dt><dd>{data.docker ? "Running" : "Unavailable"}</dd></div>
        <div><dt>Windows sleep</dt><dd>{({ awake: "Keep awake enabled", monitoring: "Monitoring", "sleeping-soon": "Sleep expected soon" })[data.power] ??
          <>Run <code>.\install.ps1 -KeepAwake</code> on the host to keep it awake while hosting.</>}</dd></div>
        <div><dt><a href="#settings/cloudflare">Cloudflare Tunnel</a></dt><dd>{data.tunnel?.status ?? "Off"}</dd></div>
        <div><dt><a href="#settings/tailscale">Tailscale Funnel</a></dt><dd>{data.funnels.length ? data.funnels.map(f =>
          <div key={f.name}>{f.url ? <a href={f.url} target="_blank" rel="noreferrer">{f.hostname}</a> : f.name} · {f.status}</div>) : "Off"}</dd></div>
      </dl>
      <PowerWarning manage />
    </>}
  </SettingsSection>
  {data && !error && <SettingsSection title="Apps and public links" actions={<span className="total">{data.projects.length}</span>}>
      <small className="empty">Local apps show container or static file status. Remote apps show the last deployment state.</small>
      {!data.projects.length && <p className="empty">No projects yet.</p>}
      {data.projects.map(p => <div className="domainRow" key={p.id}>
        <div><span><a href={"#project/" + p.id}>{p.name}</a> · {p.state}</span>
          {p.share && <div>Public link · <ShareLink link={p.share} /></div>}</div>
        <a href={p.url} target="_blank" rel="noreferrer">Open ↗</a>
      </div>)}
  </SettingsSection>}</>;
}

// Adapted from Coolify d79e91c, livewire/project/shared/{logs,get-logs}
// and livewire/server/proxy/logs. React port for Runix. See public/NOTICE.coolify.
import React, { useEffect, useMemo, useRef, useState } from "react";
import { ArrowDownToLine, Clock3, Copy, Download, Globe, Hammer, Maximize2, Minimize2, Network,
  Pause, Play, RefreshCw, Search, Server, Terminal, WrapText } from "lucide-react";
import { api, openLogStream, useMe } from "./auth.jsx";
import { SettingsSection } from "./coolify/settings.jsx";
import { copyTextToClipboard } from "./coolify/clipboard.js";
import { buildRows, consumeLogs, filterRows, formatRow, severity } from "./log-stream.js";
import "./project-logs.css";

const tabs = [
  ["build", "Build", Hammer], ["runtime", "Runtime", Terminal], ["access", "Access", Globe],
  ["server", "Server", Server], ["proxy", "Proxy", Network],
];

// Manual activation: arrows wrap focus, Home/End jump, Enter/Space activate the focused button.
export function ProjectLogs({ project, history, tab }) {
  const admin = useMe()?.admin;
  const options = tabs.filter(([key]) => key !== "server" || admin);
  const active = options.some(([key]) => key === tab) ? tab : tab ? "access" : "build";
  const base = "#project/" + project.id + "/logs/";
  const [choice, setChoice] = useState("");
  const build = history?.find(item => item.id === choice) || history?.[0];
  const runtime = history?.find(item => item.active);
  function navigate(event) {
    const buttons = [...event.currentTarget.querySelectorAll("button")];
    const index = buttons.indexOf(event.target);
    const next = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: buttons.length - 1 }[event.key];
    if (typeof next !== "number") return;
    event.preventDefault();
    buttons[(next + buttons.length) % buttons.length].focus();
  }
  return <SettingsSection className="projectLogs" title="Logs" actions={
    active === "build" && build && <select aria-label="Deployment" value={choice} onChange={e => setChoice(e.target.value)}>
      <option value="">Latest · {history[0].id.slice(0, 8)}</option>
      {history.map(item => <option key={item.id} value={item.id}>{item.id.slice(0, 8)} · {item.status}{item.active ? " (active)" : ""}</option>)}
    </select>}>
    <div className="tabs" role="tablist" aria-label="Log sources" onKeyDown={navigate}>
      {options.map(([key, title, Icon]) => <button key={key} id={"log-tab-" + key} role="tab"
        aria-selected={active === key} aria-controls={"log-panel-" + key} tabIndex={active === key ? 0 : -1}
        className={active === key ? "current" : ""} onClick={() => { location.hash = base + key; }}>
        <Icon />{title}</button>)}
    </div>
    {options.map(([key]) => <div key={key} role="tabpanel" hidden={active !== key}
      aria-labelledby={"log-tab-" + key} id={"log-panel-" + key}>
      {active === key && <LogSource key={key === "runtime" ? runtime?.id : key === "build" ? build?.id : key}
        {...{ project, history, build, runtime, admin, base }} source={key} />}
    </div>)}
  </SettingsSection>;
}

function LogSource({ source, project, history, build, runtime, admin, base }) {
  const [service, setService] = useState("");
  const [stack, setStack] = useState(null);
  const [problem, setProblem] = useState("");
  useEffect(() => {
    if (source !== "runtime" || !runtime || project.deployment_mode !== "compose") return;
    const abort = new AbortController();
    api("/deployments/" + runtime.id + "/logs", "GET", undefined, undefined, abort.signal)
      .then(result => setStack(result.stack), error => { if (!abort.signal.aborted) setProblem(error.message); });
    return () => abort.abort();
  }, [runtime?.id, project.deployment_mode, source]);
  const endpoint = "/projects/" + project.id + "/logs/" + source;
  let path = endpoint;
  let hint = "";
  if (source === "build") {
    if (!build) return <p className="empty">{history ? "Deploy this project to see its first build." : "Loading deployments…"}</p>;
    path += "?deployment=" + build.id;
    hint = build.id.slice(0, 8) + " · " + build.status + " · " + new Date(build.created_at).toLocaleString();
  } else if (source === "runtime") {
    if (project.deployment_mode === "static") return <div className="logEmpty">
      <Terminal /><h3>Static site</h3><p>Runix serves these files directly. There’s no application process to stream.</p>
      <a href={base + "access"}>View HTTP requests →</a></div>;
    if (!runtime || runtime.status !== "live") return <p className="empty">{!history ? "Loading deployments…" :
      runtime?.status === "sleeping" ? "The app is sleeping. Open it to wake its container." : "No running container."}</p>;
    path = "/deployments/" + runtime.id + "/runtime-logs?" + new URLSearchParams({ format: "json", ...(service && { service }) });
    hint = "Container output · " + runtime.id.slice(0, 8);
  } else if (source === "server") {
    hint = "Administrator · Filtered service events from the Runix host";
  } else if (project.server_id) {
    return <p className="empty">Traffic goes directly to the remote server. Its Caddy logs are not collected here.</p>;
  } else if (source === "proxy") {
    hint = admin ? "Project routing and TLS checks · Includes host-wide Caddy and proxy events" : "Project routing and TLS checks";
  } else {
    hint = "HTTP requests through the Runix proxy · Paths exclude query strings";
  }
  return <>
    <div className="logContext"><span>{hint}</span>
      {stack?.services && <select aria-label="Container service" value={service || stack.public} onChange={e => setService(e.target.value)}>
        {stack.services.map(name => <option key={name} value={name}>{name}{name === stack.public ? " (public)" : ""}</option>)}
      </select>}</div>
    {problem && <p role="alert">{problem}</p>}
    <LogViewer key={path} path={path} source={source} filename={project.slug + "-" + source} />
  </>;
}

function useLogStream(path, paused, revision) {
  const [state, setState] = useState({ rows: [], status: "Connecting" });
  useEffect(() => {
    if (paused) return;
    const controller = new AbortController();
    const { signal } = controller;
    let rows = [], platform = [], notice = "", status = "Connecting", build = "", start, timer;
    function publish() {
      clearTimeout(timer);
      timer = null;
      if (!signal.aborted) setState({ status, notice, rows: [...rows, ...platform].sort((a, b) => a.time - b.time) });
    }
    function receive(packet) {
      if (packet.error) throw new Error(packet.error);
      if (packet.platform) { platform = packet.platform; notice = packet.notice; }
      if (packet.platformDelta) { platform = [...platform, ...packet.platformDelta].slice(-1000); notice = packet.notice; }
      if (packet.events) rows = [...rows, ...packet.events].slice(-2000);
      if (packet.chunk) {
        build += packet.chunk;
        start = packet.start;
        rows = buildRows(build, start);
      }
      if (packet.runtime) {
        const row = packet.runtime;
        rows.push({ ...row, level: row.source === "stderr" ? "error" : severity(row.text) });
        if (rows.length > 2000) rows.shift();
      }
      if (packet.done) {
        if (packet.failure && !build.includes(packet.failure)) rows.push({ time: Date.parse(packet.end),
          source: "build", level: "error", text: packet.failure });
        status = packet.done === "Log stream ended" ? "Ended" : packet.done === "Docker log stream unavailable" ? "Disconnected" : "Complete";
        if (status === "Disconnected") notice = packet.done;
      }
      if (!timer) timer = setTimeout(publish, 100);
    }
    async function run() {
      publish();
      try {
        const reader = await openLogStream(path, signal);
        status = "Streaming";
        publish();
        await consumeLogs(reader, receive);
        if (status === "Streaming") status = "Disconnected";
      } catch (error) {
        status = "Disconnected";
        notice = error.message;
      }
      publish();
    }
    run();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [path, paused, revision]);
  return { ...state, status: paused ? "Paused" : state.status };
}

function Tool({ label, Icon, pressed, ...props }) {
  return <button type="button" className="runtime-log-icon-button" title={label} aria-label={label}
    aria-pressed={pressed} {...props}><Icon /></button>;
}

function LogViewer({ path, source, filename }) {
  const [revision, setRevision] = useState(0);
  const [paused, setPaused] = useState(false);
  const [follow, setFollow] = useState(true);
  const [wrap, setWrap] = useState(true);
  const [timestamps, setTimestamps] = useState(true);
  const [full, setFull] = useState(false);
  const [query, setQuery] = useState("");
  const [level, setLevel] = useState("");
  const [service, setService] = useState("");
  const [code, setCode] = useState("");
  const [limit, setLimit] = useState(500);
  const [feedback, setFeedback] = useState("");
  const { rows, notice, status } = useLogStream(path, paused, revision);
  const output = useRef(null);
  const panel = useRef(null);
  const search = useRef(null);
  const sources = [...new Set(rows.map(row => row.source))];
  const filtered = useMemo(() => filterRows(rows, query, level, service, code), [rows, query, level, service, code]);
  const visible = filtered.slice(-limit);
  useEffect(() => {
    if (follow && output.current) output.current.scrollTop = output.current.scrollHeight;
  }, [follow, filtered, limit, wrap, timestamps]);
  useEffect(() => {
    function onKey(event) {
      if ((event.ctrlKey || event.metaKey) && event.key === "f") {
        event.preventDefault();
        search.current.focus();
        search.current.select();
      }
    }
    function syncFull() { setFull(document.fullscreenElement === panel.current); }
    document.addEventListener("keydown", onKey);
    document.addEventListener("fullscreenchange", syncFull);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("fullscreenchange", syncFull);
    };
  }, []);
  useEffect(() => {
    if (!feedback) return;
    const timer = setTimeout(() => setFeedback(""), 2200);
    return () => clearTimeout(timer);
  }, [feedback]);
  async function exportLogs(download) {
    const text = filtered.map(formatRow).join("\n");
    if (!download) {
      try { await copyTextToClipboard(text); setFeedback("Copied"); }
      catch { setFeedback("Clipboard unavailable"); }
      return;
    }
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
    link.download = filename + ".log";
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }
  const access = source === "access";
  return <div className="runtime-log-panel" ref={panel}>
    <div className="runtime-log-toolbar">
      <div className="logTools">
        <Tool label={paused ? "Resume streaming" : "Pause streaming"} Icon={paused ? Play : Pause}
          disabled={["Complete", "Disconnected", "Ended"].includes(status)} onClick={() => setPaused(!paused)} />
        <Tool label="Refresh logs" Icon={RefreshCw} onClick={() => { setPaused(false); setRevision(n => n + 1); }} />
        <Tool label="Follow logs" Icon={ArrowDownToLine} pressed={follow} onClick={() => setFollow(!follow)} />
        <Tool label="Show timestamps" Icon={Clock3} pressed={timestamps} onClick={() => setTimestamps(!timestamps)} />
        <Tool label="Wrap lines" Icon={WrapText} pressed={wrap} onClick={() => setWrap(!wrap)} />
        {document.fullscreenEnabled && <Tool label={full ? "Exit fullscreen" : "Fullscreen"} Icon={full ? Minimize2 : Maximize2}
          onClick={() => (full ? document.exitFullscreen() : panel.current.requestFullscreen()).catch(() => setFeedback("Fullscreen unavailable"))} />}
      </div>
      <label className="logs-viewer-search"><Search /><input ref={search} type="search" aria-label="Find in logs"
        aria-keyshortcuts="Control+f Meta+f" placeholder="Find in logs" value={query} onChange={e => setQuery(e.target.value)} /></label>
      <div className="logTools">
        <Tool label="Copy filtered logs" Icon={Copy} disabled={!filtered.length} onClick={() => exportLogs(false)} />
        <Tool label="Download filtered logs" Icon={Download} disabled={!filtered.length} onClick={() => exportLogs(true)} />
      </div>
    </div>
    <div className="logFilters">
      <select aria-label="Log level" value={level} onChange={e => setLevel(e.target.value)}>
        <option value="">All levels</option><option value="info">Info</option><option value="warn">Warnings</option><option value="error">Errors</option>
      </select>
      {access && <select aria-label="HTTP status" value={code} onChange={e => setCode(e.target.value)}>
        <option value="">All statuses</option>{[2,3,4,5].map(n => <option value={n} key={n}>{n}xx</option>)}</select>}
      {["server","runtime","proxy"].includes(source) && <select aria-label="Log source" value={service} onChange={e => setService(e.target.value)}>
        <option value="">All sources</option>{[...new Set([...sources, service])].filter(Boolean).map(s => <option key={s}>{s}</option>)}</select>}
      <select aria-label="Visible lines" value={limit} onChange={e => setLimit(Number(e.target.value))}>
        {[100,500,2000].map(n => <option key={n} value={n}>{n} lines</option>)}</select>
      <span className="logStatus" data-state={status} role="status">{feedback || status}</span>
    </div>
    {notice && <div className="logNotice" role="alert">{notice}</div>}
    <div className={"runtime-log-viewport" + (wrap ? " wrap" : "")} tabIndex={0} ref={output} role="region" aria-label={source + " log entries"}
      onWheel={e => { if (e.deltaY < 0) setFollow(false); }}>
      {visible.map((row, index) => <div className="logLine" data-level={row.level} key={index}>
        {timestamps && <time title={Number.isFinite(row.time) ? new Date(row.time).toLocaleString() : ""}>
          {row.approximate && "~"}{Number.isFinite(row.time) ? new Date(row.time).toISOString().slice(11,23) : "—"}</time>}
        <span className="logBadge">{row.source}</span>
        {row.status && <b>{row.status}</b>}{row.method && <strong>{row.method}</strong>}
        <span className="logText">{row.text}</span>
        {row.latency != null && <span className="logLatency">{row.latency.toFixed(2)} ms</span>}
      </div>)}
      {!visible.length && <p className="logWaiting">{rows.length ? "No matching lines. Try a different search or filter." :
        status === "Complete" ? "No output recorded for this build." : status === "Disconnected" ? "Refresh to reconnect." :
        status === "Paused" ? "Stream paused." : "Waiting for " + source + " logs…"}</p>}
    </div>
    <div className="logFoot"><span>{visible.length} of {filtered.length} matching lines</span>
      <span>{rows.some(row => row.approximate) && "~ Build start · "}UTC</span></div>
  </div>;
}

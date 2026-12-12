// Adapted from Coolify's project/shared/metrics.blade.php. Runix returns
// a snapshot, so the chart only plots observations made while this page is open.
import React, { useEffect, useState } from "react";
import { ArrowDownToLine, ArrowUpFromLine, Cpu, MemoryStick } from "lucide-react";
import { SettingsSection } from "./coolify/settings.jsx";
import { api } from "./auth.jsx";

function memoryMiB(value) {
  const match = /^(\d+(?:\.\d+)?)\s*(B|KiB|MiB|GiB|TiB)$/.exec(value);
  if (!match) return null;
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  return Number(match[1]) * 1024 ** (units.indexOf(match[2]) - 2);
}

function Trend({ samples, field, unit }) {
  const values = samples.filter(row => Number.isFinite(row[field]));
  if (values.length < 2) return <small className="empty">Waiting for the next reading…</small>;
  const first = values[0].time;
  const last = values.at(-1).time;
  const peak = Math.max(...values.map(row => row[field]));
  const points = values.map(row => [
    100 * (row.time - first) / Math.max(1, last - first),
    96 - 90 * row[field] / (peak || 1),
  ].join(",")).join(" ");
  return <div className="metricTrend">
    <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
      <path d="M0 6H100 M0 51H100 M0 96H100" stroke="var(--edge)" strokeDasharray="3 4" vectorEffect="non-scaling-stroke" />
      <polyline points={points} fill="none" stroke="currentColor" strokeWidth="2" vectorEffect="non-scaling-stroke" />
    </svg>
    <small className="empty">Last {Math.round((last - first) / 1000)} seconds · Peak {Number(peak.toFixed(2))}{unit}</small>
  </div>;
}

export function Metrics({ projectId }) {
  const [metrics, setMetrics] = useState(null);
  const [samples, setSamples] = useState([]);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    let pending = false;
    async function poll() {
      if (pending) return;
      pending = true;
      try {
        const data = await api("/projects/" + projectId + "/metrics");
        if (!active) return;
        setMetrics(data);
        setError("");
        const container = data.container;
        const time = Date.now();
        setSamples(previous => !container ? [] : [
          ...previous.filter(row => row.time >= time - 300000),
          { time, cpu: container.cpuPercent, ram: memoryMiB(container.memoryUsage) },
        ]);
      } catch (err) {
        if (active) setError(err.message);
      } finally { pending = false; }
    }
    poll();
    const timer = setInterval(poll, 5000);
    return () => { active = false; clearInterval(timer); };
  }, [projectId]);

  const { proxy, container } = metrics ?? {};
  const latency = value => value == null ? "—" : value.toLocaleString(undefined, { maximumFractionDigits: 1 }) + " ms";
  return <div className="metrics">
    <SettingsSection title="Resource usage" actions={<small className="empty">Updates every 5 seconds</small>}>
      {error && <p role="alert">{error}</p>}
      {!metrics && !error && <p>Loading metrics…</p>}
      {metrics && !container && <p className="empty">No container measurements available.</p>}
      {container && <dl className="details">
        <div><dt><Cpu /> CPU</dt><dd>{container.cpuPercent == null ? "—" : container.cpuPercent + "%"}</dd>
          <Trend samples={samples} field="cpu" unit="%" /></div>
        <div><dt><MemoryStick /> Memory usage / limit</dt><dd>{container.memoryUsage} / {container.memoryLimit}</dd>
          {memoryMiB(container.memoryUsage) !== null && <Trend samples={samples} field="ram" unit=" MiB" />}</div>
      </dl>}
    </SettingsSection>
    {(container?.networkInput || container?.networkOutput) && <SettingsSection title="Container network">
      <dl className="details">
        <div><dt><ArrowDownToLine /> Received</dt><dd>{container.networkInput ?? "—"}</dd></div>
        <div><dt><ArrowUpFromLine /> Sent</dt><dd>{container.networkOutput ?? "—"}</dd></div>
      </dl>
    </SettingsSection>}
    {metrics && <SettingsSection title="Traffic" actions={proxy && <small className="empty">Latency uses up to 50 recent requests</small>}>
      {!proxy ? <p className="empty">No proxy data available for this project.</p> :
        <dl className="details">
          <div><dt>Total requests</dt><dd>{proxy.requests.toLocaleString()}</dd></div>
          <div><dt>5xx errors</dt><dd>{proxy.errors.toLocaleString()}</dd></div>
          <div><dt>Average latency</dt><dd>{latency(proxy.avgLatencyMs)}</dd></div>
          <div><dt>95th percentile latency</dt><dd>{latency(proxy.p95LatencyMs)}</dd></div>
        </dl>}
    </SettingsSection>}
  </div>;
}

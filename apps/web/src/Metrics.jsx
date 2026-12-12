import React, { useEffect, useState } from "react";
import { api } from "./auth.jsx";

export function Metrics({ projectId }) {
  const [metrics, setMetrics] = useState(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    let pending = false;
    async function poll() {
      if (pending) return;
      pending = true;
      try {
        const data = await api("/projects/" + projectId + "/metrics");
        if (active) { setMetrics(data); setError(""); }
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
  return <section className="card editor"><h2>Metrics</h2>
    {error && <p role="alert">{error}</p>}
    {!metrics && !error && <p>Loading metrics…</p>}
    {metrics && <dl className="details">
      <div><dt>CPU</dt><dd>{container ? container.cpuPercent + "%" : "—"}</dd></div>
      <div><dt>RAM usage / limit</dt><dd>{container ? container.memoryUsage + " / " + container.memoryLimit : "—"}</dd></div>
      {proxy && <><div><dt>Total requests</dt><dd>{proxy.requests.toLocaleString()}</dd></div>
      <div><dt>5xx errors</dt><dd>{proxy.errors.toLocaleString()}</dd></div>
      <div><dt>Average latency</dt><dd>{latency(proxy.avgLatencyMs)}</dd></div>
      <div><dt>95th percentile latency</dt><dd>{latency(proxy.p95LatencyMs)}</dd></div></>}
    </dl>}
  </section>;
}

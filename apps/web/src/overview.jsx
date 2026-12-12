import { SettingsSection } from "./coolify/settings.jsx";
import React, { useState } from "react";
import { Activity, ChevronDown, Layers } from "lucide-react";
import "./overview.css";

const groups = [
  ["live", "Live"],
  ["sleeping", "Sleeping"],
  ["inactive", "Inactive"]
];

export function projectState(project) {
  return ["live", "sleeping"].includes(project.active_status) ? project.active_status : "inactive";
}

// Native toggle buttons support Space and Enter. Press again to clear the filter.
function ProjectStatus({ projects, filter, onFilter }) {
  const counts = { live: 0, sleeping: 0, inactive: 0 };
  for (const project of projects) counts[projectState(project)]++;
  let offset = 0;
  return <SettingsSection className="statusPanel" title={<><Layers /> Project status</>}>
    <div className="statusContent">
      <div className="statusDial">
        <svg viewBox="0 0 120 120" aria-hidden="true">
          {groups.map(([state]) => {
            const start = offset;
            const arc = counts[state] / projects.length * 100;
            offset += arc;
            const gap = arc === 100 ? 0 : Math.min(0.95, arc * 0.25);
            return arc > 0 && <circle key={state} className={state} cx="60" cy="60" r="52" pathLength="100"
              fill="none" stroke="currentColor" strokeWidth="11" transform="rotate(-90 60 60)"
              strokeDasharray={`${arc - gap} ${100 - arc + gap}`} strokeDashoffset={-start} />;
          })}
        </svg>
        <strong>{projects.length}</strong><span>{projects.length === 1 ? "Project" : "Projects"}</span>
      </div>
      <div className="statusLegend" role="group" aria-label="Filter by active project status">
        {groups.map(([key, name]) => <button key={key} aria-pressed={filter === key}
          onClick={() => onFilter(filter === key ? "all" : key)}>
          <i className={key} aria-hidden="true" />{name}<strong>{counts[key]}</strong>
        </button>)}
      </div>
    </div>
  </SettingsSection>;
}

const shortDate = new Intl.DateTimeFormat("en", { month: "short", day: "numeric" });

function dailyActivity(deployments, days, cutoff) {
  const today = new Date();
  const series = Array.from({ length: days }, (_, i) => {
    const date = new Date(today.getFullYear(), today.getMonth(), today.getDate() - days + i + 1);
    return { date, label: shortDate.format(date), count: 0, partial: cutoff !== null && date <= cutoff };
  });
  for (const deployment of deployments) {
    const time = Date.parse(deployment.created_at);
    const row = series.findLast(day => day.date <= time);
    if (row) row.count++;
  }
  // The feed is capped across workspaces. Don't plot missing dates as zero.
  return series.filter((day, i) => !series[i + 1]?.partial);
}

// The range keeps a single tab stop. Arrows, Home and End inspect days, Escape hides the readout.
function ActivityPlot({ series }) {
  const [cursor, setCursor] = useState(null);
  const last = series.length - 1;
  const selected = Math.min(cursor ?? last, last);
  const day = series[selected];
  const peak = Math.max(...series.map(row => row.count));
  const max = Math.max(2, Math.ceil(peak / 2) * 2);
  const x = i => i / last * 100;
  const y = i => 100 - series[i].count / max * 100;
  const path = series.map((_, i) => {
    if (!i) return "M" + x(i) + "," + y(i);
    const mid = (x(i) + x(i - 1)) / 2;
    return `C${mid},${y(i - 1)} ${mid},${y(i)} ${x(i)},${y(i)}`;
  }).join(" ");
  const value = day.count + (day.partial ? "+" : "");
  const readout = day.label + " · " + value + (value === "1" ? " deployment" : " deployments");
  const intervals = Math.min(last, 6);
  return <div className="activityPlot">
    {[0, max / 2, max].map(n => <span key={n} className="plotRule" style={{ bottom: n / max * 100 + "%" }}>{n}</span>)}
    <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
      <defs>
        <linearGradient id="activityFill" x1="0" y1="0" x2="0" y2="1">
          <stop stopColor="currentColor" stopOpacity=".32" /><stop offset="1" stopColor="currentColor" stopOpacity=".02" />
        </linearGradient>
      </defs>
      <path d={path + " L100,100 H0 Z"} fill="url(#activityFill)" />
      <path d={path} fill="none" stroke="currentColor" strokeWidth="2.3" vectorEffect="non-scaling-stroke" />
    </svg>
    {Array.from({ length: intervals + 1 }, (_, tick) => {
      const i = Math.round(tick * last / intervals);
      const compact = intervals === 6 ? tick % 2 === 0 : [0, Math.floor(intervals / 2), intervals].includes(tick);
      return <span key={i} className={compact ? "plotDate" : "plotDate intermediate"} style={{ left: x(i) + "%" }}>{series[i].label}</span>;
    })}
    <div className="plotPoint" style={{ left: x(selected) + "%", top: y(selected) + "%" }} />
    {cursor !== null && <div aria-hidden="true" className="plotTooltip" style={{ left: `clamp(65px, ${x(selected)}%, 100% - 65px)` }}>{readout}</div>}
    <input type="range" min="0" max={last} value={selected} aria-label="Daily deployments" aria-valuetext={readout}
      onChange={e => setCursor(e.target.valueAsNumber)}
      onPointerMove={e => {
        const rect = e.currentTarget.getBoundingClientRect();
        setCursor(Math.round(Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)) * last));
      }}
      onFocus={() => setCursor(selected)} onBlur={() => setCursor(null)}
      onKeyDown={e => { if (e.key === "Escape") setCursor(null); }}
      onPointerLeave={e => { if (e.pointerType === "mouse") setCursor(null); }} />
  </div>;
}

function DeploymentActivity({ deployments, cutoff, error }) {
  const [days, setDays] = useState(7);
  const series = dailyActivity(deployments ?? [], days, cutoff);
  const total = series.reduce((n, day) => n + day.count, 0);
  const partial = series[0].partial;
  return <SettingsSection className="activityPanel" title={<><Activity /> Deployment activity</>} actions={<div className="activityHeader">
      <label><select aria-label="Activity period" value={days} onChange={e => setDays(Number(e.target.value))}>
        {[7, 14, 30].map(n => <option key={n} value={n}>Last {n} days</option>)}
      </select><ChevronDown /></label>
    </div>}>
    {error || !deployments ? <p className="empty">{error ? "Activity unavailable" : "Loading activity…"}</p> :
      <><div className="activityTotal"><strong>{total}</strong> {total === 1 ? "deployment" : "deployments"}
        {partial && <small>From the latest 50 across workspaces</small>}</div>
        {series.length > 1 ? <ActivityPlot key={days} series={series} /> :
          <p className="empty">Only today's activity is available.</p>}
      </>}
  </SettingsSection>;
}

export function Overview({ projects, filter, onFilter, deployments, cutoff, error }) {
  return <div className="overviewPanels">
    <DeploymentActivity {...{ deployments, cutoff, error }} />
    <ProjectStatus {...{ projects, filter, onFilter }} />
  </div>;
}

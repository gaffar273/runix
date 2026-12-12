import React, { useState } from "react";
import { Activity, ArrowUpRight, CircleCheck, Moon, Box, ChevronRight, CloudUpload, FolderGit2, GitBranch, GitCommitHorizontal, GitPullRequest, Layers, LayoutGrid, List, Plus, Search, SlidersHorizontal } from "lucide-react";
import { StackArt } from "./brand.jsx";
import { useLocalStorage } from "usehooks-ts";

// A stable mirrored pixel mark derived from the project ID.
export function ProjectMark({ id }) {
  const bits = parseInt(id.slice(0, 8), 16);
  const ink = ["#68a4ff", "#45caa7", "#e99755", "#e380ad", "#a692ff", "#6ac6e6"][bits % 6];
  return <span className="pixelMark" style={{ "--ink": ink }} aria-hidden="true">
    <svg viewBox="0 0 15 15" fill="currentColor">{Array.from({ length: 25 }, (_, i) => {
      const x = i % 5, y = Math.floor(i / 5);
      return (i === 12 || bits & 1 << (y * 3 + Math.min(x, 4 - x))) ?
        <rect key={i} width="2.8" height="2.8" rx=".35" x={x * 3} y={y * 3} /> : null;
    })}</svg>
  </span>;
}

export function relativeTime(date) {
  const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(date)) / 1000));
  for (const [size, unit] of [[86400, "d"], [3600, "h"], [60, "m"]]) {
    if (seconds >= size) return Math.floor(seconds / size) + unit + " ago";
  }
  return "Just now";
}

function ProjectCard({ project: p, latest, Status }) {
  const link = "#project/" + p.id;
  const source = p.compose_template || p.repo_url.replace(/^https?:\/\/(?:[^/]*@)?(?:github\.com\/)?/, "").split(/[?#]/)[0] || "Uploaded folder";
  const Source = p.preview_number ? GitPullRequest : p.compose_template ? Box : p.repo_url ? FolderGit2 : CloudUpload;
  const history = latest?.created_at || p.active_since;
  const status = p.active_status ?? latest?.status ?? "inactive";
  const host = new URL(p.url).host;
  return <article className="projectCard">
    <div className="cardTop">
      <ProjectMark id={p.id} />
      <div className="projectIdentity">
        <a className="cardLink" href={link}>{p.name}</a>
        {p.active_deployment_id ? <a href={p.url} className="hostLink" target="_blank" rel="noreferrer"><span>{host}</span><ArrowUpRight /></a> :
          <span className="hostLink">{host}</span>}
      </div>
      <Status status={status} />
    </div>
    <div className="sourceRow">
      <span className="repoTag" title={source}><Source /><span>{source}</span></span>
      {p.team_name && <small>{p.team_name}</small>}
    </div>
    <div className="cardBottom">
      {p.repo_url ? <span title={p.branch}><GitBranch />{p.branch}</span> : <span><Layers />{p.deployment_mode}</span>}
      <a href={link + "/deployments"} title="Deployment history">
        {latest?.status === "failed" && p.active_status ? <span className="failure">Build failed</span> :
          history ? <><GitCommitHorizontal />{relativeTime(history)}</> : "No deployments"}<ChevronRight />
      </a>
    </div>
  </article>;
}

function Summary({ projects, deployments }) {
  const series = deployments?.slice(0, 24).reverse();
  return <div className="summary">
    {[[Layers, "Total projects", projects.length],
      [CircleCheck, "Live apps", projects.filter(p => p.active_status === "live").length],
      [Moon, "Sleeping", projects.filter(p => p.active_status === "sleeping").length]
    ].map(([Icon, label, count]) => <div key={label}>
      <span><Icon />{label}</span><strong>{count}</strong>
    </div>)}
    <a href="#deployments" aria-label="View recent deployment activity">
      <span><Activity />Deployment activity <ArrowUpRight /></span>
      {series?.length ? <div className="activityStrip">
        {Array.from({ length: 24 - series.length }, (_, i) => <i key={i} />)}
        {series.map(d => <i key={d.id} className={d.status}
          title={d.project_name + " · " + d.status + " · " + relativeTime(d.created_at)} />)}
      </div> : <small>{!series ? "—" : "No deployments yet"}</small>}
    </a>
  </div>;
}

export function Catalog({ projects, deployments, canCreate, Status }) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("all");
  const [view, setView] = useLocalStorage("runix-project-layout", "grid");
  const latest = new Map();
  for (const d of deployments ?? []) if (!latest.has(d.project_id)) latest.set(d.project_id, d);
  const matches = projects.filter(p =>
    (filter === "all" || (filter === "preview" ? p.preview_number : filter === "inactive" ? !p.active_status : p.active_status === filter)) &&
    [p.name, p.slug, p.repo_url, p.team_name, p.branch].some(value => value?.toLowerCase().includes(query.trim().toLowerCase()))
  );
  return <section className="catalog" aria-label="Projects">
    <div className="projectTitle workspaceTitle">
      <h1>Overview</h1>
      {canCreate && projects.length > 0 && <a className="primary" href="#new"><Plus />New project</a>}
    </div>
    {projects.length > 0 && <>
    <Summary projects={projects} deployments={deployments} />
    <div className="catalogControls">
      <h2>Projects <span className="total">{projects.length}</span></h2>
      <label className="findProject"><Search /><input type="search" aria-label="Search projects" placeholder="Search projects…" value={query} onChange={e => setQuery(e.target.value)} /></label>
      <label className="statusFilter"><SlidersHorizontal /><select aria-label="Filter projects" value={filter} onChange={e => setFilter(e.target.value)}>
        <option value="all">All projects</option><option value="live">Live apps</option><option value="sleeping">Sleeping</option>
        <option value="inactive">No live app</option><option value="preview">PR previews</option>
      </select></label>
      <div className="viewSwitch" role="group" aria-label="Project layout">
        <button title="Grid" aria-label="Grid" aria-pressed={view === "grid"} onClick={() => setView("grid")}><LayoutGrid /></button>
        <button title="List" aria-label="List" aria-pressed={view === "list"} onClick={() => setView("list")}><List /></button>
      </div>
    </div>
    </>}
    <div className={"projectsGrid " + view}>
      {matches.map(p => <ProjectCard project={p} latest={latest.get(p.id)} Status={Status} key={p.id} />)}
    </div>
    {!matches.length && <div className="emptyPanel">{projects.length ? <Search /> : <StackArt />}
      <h2>{projects.length ? "No matching projects" : canCreate ? "Deploy your first project" : "No projects yet"}</h2>
      {projects.length ? <button className="quiet" onClick={() => { setQuery(""); setFilter("all"); }}>Clear filters</button> :
        canCreate ? <><p>Import a repository, deploy a folder or start with a one-click app.</p><a href="#new" className="primary"><Plus />New project</a></> :
          <p>A team admin can add a project here.</p>}
    </div>}
  </section>;
}

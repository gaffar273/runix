import React, { useState } from "react";
import { ArrowUpRight, Box, ChevronDown, Clock3, CloudUpload, FolderGit2, GitBranch, GitPullRequest, Layers, LayoutGrid, List, Plus, Search, SlidersHorizontal } from "lucide-react";
import { Overview, projectState } from "./overview.jsx";
import { StackArt } from "./brand.jsx";
import { useLocalStorage } from "usehooks-ts";

// Use the same shape and color for a project throughout the workspace.
const marks = [
  ["#508bff", "M3 17 10 4h5L8 17zm7 3L19 4h4l-9 16Z"],
  ["#aa7aff", "M2 7 12 2l10 5-10 5zM2 12l3-1.5L12 14l7-3.5 3 1.5-10 5zM2 17l3-1.5L12 19l7-3.5 3 1.5-10 5z"],
  ["#f46297", "M11 2v9H2a9 9 0 0 1 9-9zm2 0a9 9 0 0 1 9 9h-9zM2 13h9v9a9 9 0 0 1-9-9zm11 0h9a9 9 0 0 1-9 9z"],
  ["#20bada", "M12 2 22 8 12 14 2 8zm-10 9 9 5.4V23l-9-5.4zm20 0v6.6L13 23v-6.6Z"],
  ["#fc914a", "M14 1 3 14h7l-1 9 12-14h-8Z"],
  ["#747aff", "M2 19 12 3l10 16h-6l-4-7-4 7z"],
  ["#d568ee", "M3 3h8v8H3zm10 0h8v8h-8zM3 13h8v8H3zm10 4a4 4 0 1 1 8 0 4 4 0 0 1-8 0"],
  ["#e4ad32", "M10 2h4v6l5-3 2 4-5 3 5 3-2 4-5-3v6h-4v-6l-5 3-2-4 5-3-5-3 2-4 5 3z"]
];

export function ProjectMark({ id }) {
  const [ink, shape] = marks[parseInt(id.slice(0, 8), 16) % marks.length] ?? marks[0];
  return <span className="projectMark" style={{ "--ink": ink }} aria-hidden="true">
    <svg viewBox="0 0 24 24" fill="currentColor"><path d={shape} /></svg>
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
  const update = p.active_status && { failed: "Build failed", building: "Building", queued: "Queued" }[latest?.status];
  const host = new URL(p.url).host;
  return <article className="projectCard">
    <div className="cardTop">
      <ProjectMark id={p.id} />
      <div className="projectIdentity">
        <a className="cardLink" href={link} title={p.name}>{p.name}</a>
        {p.active_deployment_id ? <a href={p.url} className="hostLink" title={host} target="_blank" rel="noreferrer"><span>{host}</span><ArrowUpRight /></a> :
          <span className="hostLink">{host}</span>}
      </div>
      <Status status={status} />
    </div>
    <div className="sourceRow">
      <span className="repoTag" title={source}><Source /><span>{source}</span></span>
      {p.team_name && <small>{p.team_name}</small>}
    </div>
    <div className="cardBottom">
      {p.repo_url ? <span title={p.branch}><GitBranch /><span>{p.branch}</span></span> : <span><Layers />{p.deployment_mode}</span>}
      <a href={link + "/deployments"} title="Deployment history">
        {update ? <span className={latest.status === "failed" ? "failure" : "pending"}>{update}</span> :
          history ? <><Clock3 /><time dateTime={history} title={new Date(history).toLocaleString()}>{relativeTime(history)}</time></> : "No deployments"}
      </a>
    </div>
  </article>;
}

export function Catalog({ projects, deployments, cutoff, error, canCreate, Status }) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("all");
  const [view, setView] = useLocalStorage("runix-project-layout", "grid");
  const latest = new Map();
  for (const d of deployments ?? []) if (!latest.has(d.project_id)) latest.set(d.project_id, d);
  const matches = projects.filter(p =>
    (filter === "all" || (filter === "preview" ? p.preview_number : projectState(p) === filter)) &&
    [p.name, p.slug, p.repo_url, p.team_name, p.branch, p.url].some(value => value?.toLowerCase().includes(query.trim().toLowerCase()))
  );
  return <section className="catalog" aria-label="Projects">
    <div className="projectTitle workspaceTitle">
      <h1>Overview</h1>
      {canCreate && projects.length > 0 && <a className="primary" href="#new"><Plus />New project</a>}
    </div>
    {projects.length > 0 && <>
    <Overview {...{ projects, deployments, cutoff, error, filter }} onFilter={setFilter} />
    <div className="catalogControls">
      <h2>Projects <span className="total" aria-live="polite">{matches.length}</span></h2>
      <label className="findProject"><Search /><input type="search" aria-label="Search projects" placeholder="Search projects…" value={query} onChange={e => setQuery(e.target.value)} /></label>
      <label className="statusFilter"><SlidersHorizontal /><select aria-label="Filter projects" value={filter} onChange={e => setFilter(e.target.value)}>
        <option value="all">All projects</option><option value="live">Live apps</option><option value="sleeping">Sleeping</option>
        <option value="inactive">Inactive</option><option value="preview">PR previews</option>
      </select><ChevronDown /></label>
      <div className="viewSwitch" role="group" aria-label="Project layout">
        <button title="Grid" aria-label="Grid" aria-pressed={view === "grid"} onClick={() => setView("grid")}><LayoutGrid /></button>
        <button title="List" aria-label="List" aria-pressed={view === "list"} onClick={() => setView("list")}><List /></button>
      </div>
    </div>
    </>}
    <div className={"projectsGrid " + view}>
      {matches.map(p => <ProjectCard project={p} latest={latest.get(p.id)} Status={Status} key={p.id} />)}
    </div>
    {projects.length > 0 && !matches.length && <div className="emptyPanel">
      <Search /><h2>No matching projects</h2>
      <button className="quiet" onClick={() => { setQuery(""); setFilter("all"); }}>Clear filters</button>
    </div>}
    {!projects.length && <div className="firstProject">
      <div>
        <h2>{canCreate ? "Deploy your first project" : "No projects yet"}</h2>
        <p>{canCreate ? "Import a Git repository, deploy a local folder, or start with a one-click app." : "A team admin can add a project here."}</p>
        {canCreate && <a href="#new" className="primary"><Plus />New project</a>}
      </div>
      <StackArt />
    </div>}
  </section>;
}

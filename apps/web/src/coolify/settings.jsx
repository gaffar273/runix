// Adapted from Coolify d79e91c, views/components/application/{settings-section,
// configuration-sidebar}.blade.php. Copyright 2025 Andras Bacsai, Apache-2.0.
// React port with Runix routes and permissions. See public/LICENSE.coolify.
import React, { useId, useState } from "react";
import { Activity, ArrowLeft, ChartNoAxesCombined, Check, ChevronDown, Copy, Cpu, Eye, GitBranch, Globe,
  History, ScrollText, Server, Settings2, TriangleAlert, Variable, Webhook } from "lucide-react";
import { copyTextToClipboard } from "./clipboard.js";

export function SettingsSection({ title, actions, id, className = "", collapsible = false, children }) {
  const bodyId = useId();
  const [expanded, setExpanded] = useState(!collapsible);
  return <section id={id} className={"application-settings-section " + className}>
    <header>
      <h2>{collapsible ?
        <button type="button" className="settings-section-toggle" aria-expanded={expanded} aria-controls={bodyId}
          onClick={() => setExpanded(!expanded)}><ChevronDown />{title}</button> : title}</h2>
      {actions && <div className="actions">{actions}</div>}
    </header>
    <div hidden={!expanded} id={bodyId} className="application-settings-section-body editor">{children}</div>
  </section>;
}

export function CopyButton({ text, label }) {
  const [result, setResult] = useState("");
  async function copy() {
    try { await copyTextToClipboard(text); setResult("Copied"); }
    catch { setResult("Copy unavailable"); }
    setTimeout(() => setResult(""), 1800);
  }
  return <button type="button" className="bare copyField" aria-label={"Copy " + label} title={"Copy " + label} onClick={copy}>
    {result === "Copied" ? <Check /> : <Copy />}{result && <span role="status">{result}</span>}
  </button>;
}

export function projectPages(project) {
  const base = "project/" + project.id;
  const config = base + "/settings";
  const canConfigure = !project.preview_number && ["owner", "admin"].includes(project.role);
  const container = project.deployment_mode !== "static";
  const github = !project.compose_template && /github\.com[/:]/i.test(project.repo_url);
  const groups = [
    canConfigure && [
      [config, "General", Settings2],
      [config + "/domains", "Domains", Globe],
      [config + "/environment", "Environment variables", Variable],
      container && [config + "/healthcheck", "Healthcheck", Activity],
    ],
    [
      [base + "/deployments", "Deployments", History],
      project.role !== "viewer" && [base + "/logs", "Logs", ScrollText],
      [base + "/metrics", "Metrics", ChartNoAxesCombined],
    ],
    canConfigure && [
      [config + "/source", project.repo_url ? "Git source" : "Source", GitBranch],
      [config + "/servers", "Servers", Server],
      github && [config + "/previews", "Preview deployments", Eye],
      github && [config + "/webhooks", "Webhooks", Webhook],
    ],
    canConfigure && container && [[config + "/limits", "Resource limits", Cpu]],
    canConfigure && [[config + "/danger", "Danger zone", TriangleAlert]],
  ];
  return groups.filter(Boolean).flatMap((group, index) => group.filter(Boolean).map(([path, label, Icon]) =>
    ({ path, label, Icon, group: index })));
}

export function currentProjectPage(pages, route) {
  return pages.find(item => item.path === route ||
    (/\/(deployments|logs)$/.test(item.path) && route.startsWith(item.path + "/"))) ?? pages[0];
}

export function sectionPages(base, sections) {
  return sections.map(([slug, label, Icon]) => ({
    path: base + (slug ? "/" + slug : ""), label, Icon,
    group: base === "settings" ? (["account", "keys", "github"].includes(slug) ? "Personal" : "Administration") : "",
  }));
}

export function ContextMenu({ title, back, pages, route, project }) {
  const current = currentProjectPage(pages, route);
  return <nav className="nav-context-menu" aria-label={title + " navigation"}>
    <a className="returnDashboard" href={back ? "#databases" : "#overview"}><ArrowLeft />Back to {back ? "databases" : "workspace"}</a>
    <h3 className="contextTitle">{project ? "Configuration" : title}</h3>
    {pages.map(({ path, label, Icon, group }, index) => <React.Fragment key={path}>
      {group !== pages[index - 1]?.group && (typeof group === "string" ? group && <h3>{group}</h3> : index > 0 && <hr />)}
      <a aria-current={current.path === path ? "page" : undefined} href={"#" + path}>
        <Icon /><span>{label}</span>
      </a>
      {project && path === current.path && path.endsWith("/settings") && <div className="nav-children" aria-label="General sections">
        {[["application", "Application details"], ["access", "Access"], ...(!project.compose_template ? [["build", "Build & deploy"]] : []),
          ...(project.deployment_mode !== "static" ? [["container", "Container"]] : [])].map(([id, label]) =>
          <button type="button" key={label} onClick={() => {
            document.getElementById(id + "-section")?.scrollIntoView({ block: "start" });
          }}>{label}</button>)}
      </div>}
    </React.Fragment>)}
  </nav>;
}

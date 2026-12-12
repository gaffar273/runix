import React, { useRef, useState } from "react";
import { useEventListener, useMediaQuery, useOnClickOutside } from "usehooks-ts";
import { Activity, ChevronDown, ChevronRight, Database, LayoutDashboard, Layers3, Menu, PanelLeft, Server, X,
  Check, ChevronsUpDown, Command, CornerDownLeft, LogOut, Moon, Search, Settings, Sun, Users } from "lucide-react";
import { logout, useMe } from "./auth.jsx";
import { manages } from "./teams.jsx";

import { ContextMenu, sectionPages, projectPages, currentProjectPage } from "./coolify/settings.jsx";
import { Mark } from "./brand.jsx";
import { ProjectMark } from "./catalog.jsx";

function Popover({ label, button, children, className = "" }) {
  const ref = useRef(null);
  const [open, setOpen] = useState(false);
  useOnClickOutside(ref, () => setOpen(false));
  useOnClickOutside(ref, () => setOpen(false), "touchstart");
  useEventListener("keydown", e => {
    if (open && e.key === "Escape") {
      setOpen(false);
      ref.current?.querySelector("button")?.focus();
    }
  });
  return <div className={"popover " + className} ref={ref} onBlur={e => {
    if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false);
  }}>
    <button className="popTrigger" aria-label={label} aria-expanded={open} onClick={() => setOpen(!open)}>{button}</button>
    {open && <div className="popBody" onClick={() => {
      setOpen(false);
      ref.current?.querySelector("button")?.focus();
    }}>{children}</div>}
  </div>;
}

export function Navigation({ databaseSections, pages, projects, teams, scope, openTeam, route, nextTheme, changeTheme, project }) {
  const user = useMe();
  const name = user?.root ? "Server key" : user?.name || user?.email || "Account";
  const spaces = [{ id: "all", name: "All workspaces" }, { id: "personal", name: "Personal" }, ...teams];
  const current = spaces.find(t => t.id === scope) ?? spaces[0];
  const mac = /Mac|iPhone|iPad/.test(navigator.platform);
  const links = [["overview", "Overview"], ["deployments", "Deployments"], ["databases", "Databases"],
    ...(user?.admin ? [["servers", "Servers"]] : []), ["teams", "Teams"], ["settings", "Settings"]];
  const compact = useMediaQuery("(max-width: 900px)");
  const [collapsed, collapse] = useState(false);
  const drawer = useRef(null);
  const icons = { overview: LayoutDashboard, deployments: Activity, databases: Database, servers: Server, teams: Users, settings: Settings };
  const inScope = projects.filter(p => scope === "all" || (scope === "personal" ? !p.team_id : p.team_id === scope));
  const active = route.startsWith("database/") ? "databases" : links.some(([path]) => path === route.split("/")[0]) ? route.split("/")[0] : "overview";
  const [search, setSearch] = useState("");
  const [cursor, setCursor] = useState(0);
  const dialog = useRef(null);
  const input = useRef(null);
  function openSearch() {
    drawer.current?.close();
    setSearch("");
    setCursor(0);
    dialog.current.showModal();
    input.current.focus();
  }
  useEventListener("keydown", e => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      openSearch();
    }
  });
  const database = route.startsWith("database/");
  const sections = project ? projectPages(project) : database ? sectionPages(route.split("/").slice(0, 2).join("/"), databaseSections) :
    active === "settings" ? sectionPages("settings", pages) : [];
  const title = project?.name || (database ? "Database" : "Settings");
  const currentSection = sections.length ? currentProjectPage(sections, route) : null;
  const entries = [...links, ...(manages(current.role ?? "owner") ? [["new", "New project"]] : []),
    ...sections.map(({ path, label }) => [path, title + " / " + label]),
    ...projects.map(item => ["project/" + item.id, item.name]),
    ...(active === "settings" ? [] : pages.map(([slug, title]) => ["settings/" + slug, "Settings / " + title]))];
  const results = entries.filter(([, label]) => label.toLowerCase().includes(search.trim().toLowerCase())).slice(0, 12);

  const label = links.find(([path]) => path === active)?.[1];
  const child = project?.name || (route === "new" ? "New project" : route.startsWith("database/") ? "Database" : "");
  const sidebar = <aside className="sidebar" onClick={e => {
    if (e.target.closest("a, .popBody button, .nav-children button")) drawer.current?.close();
  }}>
    <div className="brandLine">
      <a className="wordmark" href="#overview" aria-label="Runix home"><Mark />Runix</a>
      {compact && <button className="bare" aria-label="Close navigation" onClick={() => drawer.current.close()}><X /></button>}
    </div>
    <div className="sideScroll">
      {currentSection ? <ContextMenu project={project} title={title} back={database} pages={sections} route={route} /> : <>
      <nav aria-label="Workspace">
        {links.map(([path, title]) => {
          const Icon = icons[path];
          return <React.Fragment key={path}>
            {path === "overview" && <h3>Workspace</h3>}
            {path === "databases" && <h3>Infrastructure</h3>}
            {path === "teams" && <h3>Manage</h3>}
            <a aria-current={active === path && (!child || path === "databases") ? "page" : undefined} href={"#" + path}><Icon />{title}</a>
          </React.Fragment>;
        })}
      </nav>
      {!!inScope.length && <nav aria-label="Projects">
        <h3>Projects</h3>
        {inScope.slice(0, 6).map(p => <a key={p.id} href={"#project/" + p.id} aria-current={project?.id === p.id ? "page" : undefined}>
          <ProjectMark id={p.id}/><span>{p.name}</span></a>)}
        {inScope.length > 6 && <a href="#overview">View all projects <ChevronRight /></a>}
      </nav>}
      </>}
    </div>
    <Popover className="account" label="Account menu" button={<>
      <span className="accountPic">{name.slice(0,1).toUpperCase()}</span>
      <span className="accountName"><strong>{name}</strong><small>{user?.admin ? "Administrator" : "Member"}</small></span>
      <ChevronsUpDown /></>}>
      {user?.email && <small>{user.email}</small>}
      <a href="#settings"><Settings /> Account settings</a><button onClick={logout}><LogOut /> Log out</button>
    </Popover>
  </aside>;

  return <>
    {compact ? <dialog ref={drawer} className="drawer" aria-label="Navigation"
      onClick={e => { if (e.target === drawer.current) drawer.current.close(); }}>{sidebar}</dialog> : !collapsed && sidebar}
    <header className="toolbar">
      <button className="bare" aria-label="Toggle navigation" aria-expanded={compact ? undefined : !collapsed} onClick={() => compact ? drawer.current.showModal() : collapse(!collapsed)}>
        {compact ? <Menu /> : <PanelLeft />}</button>
      {compact && <Mark />}
      <Popover label={"Switch workspace, " + current.name} className="scope" button={<><Layers3 /><strong>{current.name}</strong><ChevronDown /></>}>
        {spaces.map(t => <button key={t.id} onClick={() => openTeam(t.id)}><span>{t.name}</span>{scope === t.id && <Check />}</button>)}
        <a href="#teams"><Users /> Manage teams</a>
      </Popover>
      {child && <div className="crumbs">
        <a href={"#" + active}>{label}</a><ChevronRight /><span>{child}</span>
        {currentSection && <><ChevronRight /><span>{currentSection.label}</span></>}
      </div>}
      {currentSection && (compact || collapsed) && <select className="projectPicker" aria-label={title + " configuration"}
        value={currentSection.path} onChange={e => { location.hash = e.target.value; }}>
        {sections.map(({ path, label }) => <option key={path} value={path}>{label}</option>)}
      </select>}
      <button className="quickFind quiet" aria-label="Search Runix" onClick={openSearch}><Search /><span>Search Runix…</span><kbd>{mac ? <Command /> : "Ctrl"} K</kbd></button>
      <button className="bare" aria-label={"Switch to " + nextTheme + " theme"} title={"Switch to " + nextTheme + " theme"}
        onClick={changeTheme}>{nextTheme === "light" ? <Sun /> : <Moon />}</button>
    </header>
    <dialog className="searchDialog" ref={dialog} aria-label="Search Runix">
      <form onSubmit={event => {
        event.preventDefault();
        if (!results[cursor]) return;
        dialog.current.close();
        location.hash = results[cursor][0];
      }}>
        <div className="searchBox"><Search />
          <input ref={input} type="search" aria-label="Search Runix" placeholder="Find a project or page…" value={search}
            onKeyDown={event => {
              if (!["ArrowDown", "ArrowUp"].includes(event.key) || !results.length) return;
              event.preventDefault();
              const index = (cursor + (event.key === "ArrowDown" ? 1 : -1) + results.length) % results.length;
              setCursor(index);
              dialog.current.querySelectorAll(".nav")[index]?.scrollIntoView({ block: "nearest" });
            }} onChange={e => { setSearch(e.target.value); setCursor(0); }} />
          <button className="quiet" type="button" onClick={() => dialog.current.close()}>Esc</button>
        </div>
        <div className="searchResults">
          {results.length ? results.map(([href, label], i) =>
            <a href={"#" + href} key={href} className={"nav" + (cursor === i ? " active" : "")} onClick={() => dialog.current.close()}>{label} <CornerDownLeft /></a>) :
            <p className="empty">No matching pages.</p>}
        </div>
      </form>
    </dialog>
  </>;
}

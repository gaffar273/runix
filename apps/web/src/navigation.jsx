import React, { useRef, useState } from "react";
import { useEventListener, useMediaQuery, useOnClickOutside } from "usehooks-ts";
import { Check, ChevronsUpDown, Command, CornerDownLeft, Ellipsis, LogOut, Moon, Search, Settings, Sun, Users } from "lucide-react";
import { logout, useMe } from "./auth.jsx";
import { manages } from "./teams.jsx";

export function Mark() {
  return <svg viewBox="0 0 32 32" className="runixMark" aria-hidden="true" fill="currentColor">
    <path d="M8 3h15a8 8 0 0 1 3 15.4L31 29h-8.7l-6.1-14.3h5.1a2.6 2.6 0 1 0 0-5.2H5.2zM1 29l6.4-14.3h7.3L8.4 29z" />
  </svg>;
}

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
    {open && <div className="popBody" onClick={() => setOpen(false)}>{children}</div>}
  </div>;
}

export function Navigation({ projects, teams, scope, openTeam, route, nextTheme, changeTheme, sections, project }) {
  const user = useMe();
  const name = user?.root ? "Server key" : user?.name || user?.email || "Account";
  const spaces = [{ id: "all", name: "All projects" }, { id: "personal", name: "Personal" }, ...teams];
  const current = spaces.find(t => t.id === scope) ?? spaces[0];
  const mac = /Mac|iPhone|iPad/.test(navigator.platform);
  const links = [["overview", "Overview"], ["deployments", "Deployments"], ["databases", "Databases"],
    ...(user?.admin ? [["servers", "Servers"]] : []), ["teams", "Teams"], ["settings", "Settings"]];
  const compact = useMediaQuery("(max-width: 540px)");
  const active = route.startsWith("database/") ? "databases" : links.some(([path]) => path === route) ? route : "overview";
  const [search, setSearch] = useState("");
  const [cursor, setCursor] = useState(0);
  const dialog = useRef(null);
  const input = useRef(null);
  function openSearch() {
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
  const entries = [...links, ["new", "New project"],
    ...(project && !project.preview_number && manages(project.role) ? sections.map(([slug, label]) =>
      ["project/" + project.id + "/settings/" + slug, project.name + " / " + label]) : []),
    ...projects.map(item => ["project/" + item.id, item.name])];
  const results = entries.filter(([, label]) => label.toLowerCase().includes(search.trim().toLowerCase())).slice(0, 12);

  return <div className="topbar">
    <div className="topline">
      <a className="wordmark" href="#overview" aria-label="Runix home"><Mark /><span>Runix</span></a>
      <span className="slash" />
      <Popover label="Switch workspace" className="scope" button={<><span className="scopeDot" /><strong>{current.name}</strong><ChevronsUpDown /></>}>
        {spaces.map(t => <button key={t.id} onClick={() => openTeam(t.id)}><span>{t.name}</span>{scope === t.id && <Check />}</button>)}
        <a href="#teams"><Users /> Manage teams</a>
      </Popover>
      <div className="topActions">
        <button className="quickFind quiet" aria-label="Search Runix" onClick={openSearch}><Search /><span>Search…</span><kbd>{mac ? <Command /> : "Ctrl"} K</kbd></button>
        <button className="iconButton quiet" aria-label={"Switch to " + nextTheme + " theme"} title={"Switch to " + nextTheme + " theme"}
          onClick={changeTheme}>{nextTheme === "light" ? <Sun /> : <Moon />}</button>
        <Popover className="account" label="Account menu" button={<span className="accountPic">{name.slice(0,1).toUpperCase()}</span>}>
          <strong>{name}</strong>{user?.email && user.email !== name && <small>{user.email}</small>}
          <a href="#settings"><Settings /> Account settings</a><button onClick={logout}><LogOut /> Log out</button>
        </Popover>
      </div>
    </div>
    <nav aria-label="Workspace" className="topnav">
      {links.slice(0, compact ? 3 : links.length).map(([path, label]) =>
        <a key={path} aria-current={active === path ? "page" : undefined} href={"#" + path}>{label}</a>)}
      {compact && <Popover label="More pages" className="more" button={<Ellipsis />}>
        {links.slice(3).map(([path, label]) => <a key={path} href={"#" + path}>{label}{active === path && <Check />}</a>)}
      </Popover>}
    </nav>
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
  </div>;
}

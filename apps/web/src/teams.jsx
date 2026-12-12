import { SettingsSection } from "./coolify/settings.jsx";
import React, { useEffect, useState } from "react";
import { PageHeader, ResourceDialog } from "./resources.jsx";
import { ArrowUpRight, Check, ChevronRight, Plus, Trash2, Users } from "lucide-react";
import { api, useMe } from "./auth.jsx";

export const manages = role => role === "admin" || role === "owner";
const roles = {
  owner: "Owns the team and manages admins.",
  admin: "Manages projects, settings, developers and viewers.",
  developer: "Deploys code, reads logs and rolls back releases.",
  viewer: "Views projects, deployment status and metrics.",
};

function Roles({ owner }) {
  return Object.keys(roles).filter(r => r !== "owner" && (r !== "admin" || owner))
    .map(r => <option value={r} key={r}>{r[0].toUpperCase() + r.slice(1)}</option>);
}

function TeamPanel({ team, projects, reload, select, openTeam }) {
  const me = useMe();
  const [query, setQuery] = useState("");
  const [role, setRole] = useState("");
  const [members, setMembers] = useState([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const matches = members.filter(member => (!role || member.role === role) &&
    [member.name, member.email].some(value => (value || "").toLowerCase().includes(query.trim().toLowerCase())));
  const path = "/teams/" + team.id;
  const owner = team.role === "owner";
  const manager = manages(team.role);
  const assigned = projects.filter(p => p.team_id === team.id && !p.preview_number);
  const personal = projects.filter(p => !p.team_id && !p.preview_number && p.is_creator);
  useEffect(() => {
    let current = true;
    api(path + "/members").then(rows => { if (current) setMembers(rows); }, err => { if (current) setError(err.message); });
    return () => { current = false; };
  }, [path, team.role, team.members]);
  async function change(url, method, data, done, exit = false) {
    setBusy(true);
    setError("");
    try {
      await api(url, method, data);
      done?.();
      if (exit) select("");
      else setMembers(await api(path + "/members"));
      await reload();
    } catch (err) { setError(err.message); }
    finally { setBusy(false); }
  }
  function move(project, destination) {
    const question = destination
      ? "Share " + project.name + " with " + team.name + "? Admins can read its variables and developers can deploy code that uses its secrets."
      : "Move " + project.name + " back to your personal projects? Team members will lose access.";
    if (confirm(question)) change("/projects/" + project.id + "/team", "PATCH", { teamId: destination });
  }
  return <div className="teamPanel">
    <div className="sectionTitle"><h2>{team.name}</h2><button className="quiet" onClick={() => openTeam(team.id)}>View projects <ArrowUpRight /></button></div>
    {error && <p role="alert">{error}</p>}
    <SettingsSection title={<>Members <span className="count">{team.members}</span></>}>
      {manager && <form className="teamForm" onSubmit={event => {
        event.preventDefault();
        const form = event.currentTarget;
        change(path + "/members", "POST", Object.fromEntries(new FormData(form)), () => form.reset());
      }}>
        <input type="email" name="email" aria-label="Account email" placeholder="Existing Runix account email" required />
        <select name="role" aria-label="Member role" defaultValue="viewer"><Roles owner={owner} /></select>
        <button disabled={busy}>Add member</button>
      </form>}
      <div className="feedFilters">
        <input type="search" placeholder="Search members…" aria-label="Search members" value={query} onChange={event => setQuery(event.target.value)} />
        <select value={role} aria-label="Filter by role" onChange={event => setRole(event.target.value)}>
          <option value="">All roles</option><option value="owner">Owner</option><Roles owner />
        </select>
      </div>
      {!!members.length && !matches.length && <p className="empty">No members match these filters.</p>}
      {matches.map(member => {
        const self = me?.id === member.id;
        const editable = manager && member.role !== "owner" && (owner || member.role !== "admin");
        const endpoint = path + "/members/" + member.id;
        const label = member.name || member.email || "Member " + member.id.slice(0, 6);
        return <div className="memberRow" key={member.id}>
          <span className="initial">{label.slice(0, 1).toUpperCase()}</span>
          <div><strong>{label}{self && " (you)"}</strong>{member.name && member.email && <small>{member.email}</small>}</div>
          {editable ? <select aria-label={"Role for " + label} value={member.role} disabled={busy}
            onChange={e => change(endpoint, "PATCH", { role: e.target.value })}><Roles owner={owner} /></select>
            : <span className="roleTag">{member.role}</span>}
          {(editable || self && !owner) && <button className="quiet iconButton" aria-label={self ? "Leave team" : "Remove " + label}
            title={self ? "Leave team" : "Remove member"} disabled={busy} onClick={() => {
              if (confirm(self ? "Leave this team?" : "Remove " + label + " from this team?")) change(endpoint, "DELETE", undefined, null, self);
            }}><Trash2 /></button>}
        </div>;
      })}
      <details className="roleHelp"><summary>What can each role do?</summary>
        {Object.entries(roles).map(([role, description]) => <p key={role}><strong>{role}</strong> {description}</p>)}
        <p>Only grant deployment access to people you trust. Deployed code can read the app’s environment.</p>
      </details>
    </SettingsSection>
    <SettingsSection title="Projects">
      {manager && personal.length > 0 && <form className="teamForm" onSubmit={e => {
        e.preventDefault();
        move(personal.find(p => p.id === e.currentTarget.elements.project.value), team.id);
      }}>
        <select className="projectChoice" name="project" aria-label="Personal project" defaultValue="" required>
          <option value="" disabled>Select a personal project</option>
          {personal.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        <button className="quiet" disabled={busy}>Move to team</button>
      </form>}
      {!assigned.length && <p className="empty">No shared projects yet.</p>}
      {assigned.map(project => <div className="memberRow" key={project.id}>
        <a href={"#project/" + project.id}>{project.name}</a>
        {owner && project.is_creator && <button className="quiet" disabled={busy} onClick={() => move(project, null)}>Make personal</button>}
      </div>)}
    </SettingsSection>
    {owner && <SettingsSection title="Team settings">
      <form className="teamForm" onSubmit={e => {
        e.preventDefault();
        change(path, "PATCH", { name: e.currentTarget.elements.teamName.value });
      }}>
        <input name="teamName" defaultValue={team.name} required maxLength={80} aria-label="Team name" />
        <button className="quiet" disabled={busy}><Check /> Save name</button>
      </form>
      <button className="danger" disabled={busy || !!assigned.length} onClick={() => {
        if (confirm("Delete " + team.name + " and its memberships?")) change(path, "DELETE", undefined, null, true);
      }}>Delete team</button>
      {!!assigned.length && <small> Move or delete all projects first.</small>}
    </SettingsSection>}
  </div>;
}

export function Teams({ teams, projects, reload, scope, openTeam }) {
  const me = useMe();
  const [adding, setAdding] = useState(false);
  const [id, select] = useState(scope);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const team = teams.find(t => t.id === id) ?? teams[0];
  return <>
    <PageHeader title="Teams" description="Share projects and control who can configure, deploy or view them.">
      {!me?.root && <button onClick={() => { setError(""); setAdding(true); }}><Plus />New team</button>}
    </PageHeader>
    {adding && <ResourceDialog title="New team" busy={busy} onClose={() => setAdding(false)}>
        <form className="editor" onSubmit={async e => {
          e.preventDefault();
          const form = e.currentTarget;
          setBusy(true);
          setError("");
          try {
            const created = await api("/teams", "POST", { name: form.elements.teamName.value });
            form.reset();
            await reload();
            select(created.id);
            setAdding(false);
          } catch (err) { setError(err.message); }
          finally { setBusy(false); }
        }}>
          <label>Team name<input name="teamName" maxLength={80} required placeholder="Engineering" /></label>
          {error && <p role="alert">{error}</p>}
          <div className="actions"><button disabled={busy}>Create team</button>
            <button type="button" className="quiet" disabled={busy} onClick={() => setAdding(false)}>Cancel</button></div>
        </form>
    </ResourceDialog>}
    {team ? <div className="teamLayout">
      <div>
        <h2>Your teams <span className="total">{teams.length}</span></h2>
        {teams.map(t => <button key={t.id} className="teamChoice" aria-pressed={team?.id === t.id} onClick={() => select(t.id)}>
          <Users /><span>{t.name}<small>{t.role} · {t.projects ?? projects.filter(p => p.team_id === t.id).length} projects</small></span><ChevronRight />
        </button>)}
      </div>
      <TeamPanel key={team.id} {...{ team, projects, reload, select, openTeam }} />
    </div> : <>
      <section className="card serverSummary">
        <h2><Users /> Create your first team</h2>
        <p className="empty">{me?.root ? "Sign in with a personal account to create a team." :
          "Start with a name. Then add existing Runix accounts by email and move projects into the team."}</p>
      </section>
      <h2>Team roles</h2>
      <div className="resourceSteps">{Object.entries(roles).map(([role, description]) =>
        <div key={role}><h3>{role[0].toUpperCase() + role.slice(1)}</h3><p>{description}</p></div>)}</div>
    </>}
  </>;
}

import type { FastifyInstance, FastifyReply } from "fastify";
import { db } from "@runix/db";
import { permits, type Caller, type Role } from "./auth.js";

const uuid = { type: "string", format: "uuid" };
const params = { type: "object", properties: { id: uuid, userId: uuid } };
const teamName = { type: "object", required: ["name"], properties: {
  name: { type: "string", pattern: "\\S", maxLength: 80 },
} };
const memberRole = { enum: ["admin", "developer", "viewer"] };
type Team = { Params: { id: string } };
type Member = { Params: { id: string; userId: string } };
type Assigned = Exclude<Role, "owner">;

export async function teamAccess(caller: Caller, id: string, minimum: Role, reply: FastifyReply) {
  const { rows: [row] } = await db.query(
    `SELECT CASE WHEN $3 THEN 'owner' ELSE m.role END AS role
     FROM teams t LEFT JOIN team_members m ON m.team_id=t.id AND m.user_id=$2 WHERE t.id=$1`,
    [id, caller.id, caller.root]);
  if (!row?.role) reply.code(404).send({ error: "Team not found" });
  else if (!permits(row.role, minimum)) reply.code(403).send({ error: "Your team role does not allow this action" });
  else return row.role as Role;
}

export function registerTeams(app: FastifyInstance) {
  app.get("/teams", async (req) => {
    const { rows } = await db.query(
      `SELECT t.id, t.name, CASE WHEN $2 THEN 'owner' ELSE m.role END AS role,
              (SELECT COUNT(*)::int FROM team_members WHERE team_id=t.id) AS members,
              (SELECT COUNT(*)::int FROM projects WHERE team_id=t.id AND preview_number IS NULL) AS projects
       FROM teams t LEFT JOIN team_members m ON m.team_id=t.id AND m.user_id=$1
       WHERE $2 OR m.role IS NOT NULL ORDER BY lower(t.name), t.created_at`, [req.caller.id, req.caller.root]);
    return rows;
  });

  app.post<{ Body: { name: string } }>("/teams", { schema: { body: teamName } }, async (req, reply) => {
    if (!req.caller.id) return reply.code(403).send({ error: "Sign in with an account to own a team" });
    const { rows: [team] } = await db.query(
      `WITH created AS (INSERT INTO teams (name) VALUES ($1) RETURNING id, name),
        owner AS (INSERT INTO team_members (team_id,user_id,role) SELECT id,$2,'owner' FROM created)
       SELECT id,name,'owner' AS role FROM created`, [req.body.name.trim(), req.caller.id]);
    return reply.code(201).send(team);
  });

  app.patch<Team & { Body: { name: string } }>("/teams/:id", { schema: { params, body: teamName } }, async (req, reply) => {
    if (!await teamAccess(req.caller, req.params.id, "owner", reply)) return;
    await db.query("UPDATE teams SET name=$2 WHERE id=$1", [req.params.id, req.body.name.trim()]);
    return reply.code(204).send();
  });

  app.delete<Team>("/teams/:id", { schema: { params } }, async (req, reply) => {
    if (!await teamAccess(req.caller, req.params.id, "owner", reply)) return;
    try {
      await db.query("DELETE FROM teams WHERE id=$1", [req.params.id]);
    } catch (error) {
      if ((error as { code?: string }).code !== "23503") throw error;
      return reply.code(409).send({ error: "Move or delete the team's projects before deleting this team." });
    }
    return reply.code(204).send();
  });

  app.get<Team>("/teams/:id/members", { schema: { params } }, async (req, reply) => {
    const role = await teamAccess(req.caller, req.params.id, "viewer", reply);
    if (!role) return;
    const { rows } = await db.query(
      `SELECT u.id, u.name, CASE WHEN $2 OR u.id=$3 THEN u.email END AS email, m.role
       FROM team_members m JOIN users u ON u.id=m.user_id WHERE team_id=$1
       ORDER BY m.role='owner' DESC, lower(u.name), u.id`, [req.params.id, permits(role,"admin"), req.caller.id]);
    return reply.header("Cache-Control","no-store").send(rows);
  });

  app.post<Team & { Body: { email: string; role: Assigned } }>("/teams/:id/members", { schema: {
    params, body: { type: "object", required: ["email","role"], properties: {
      email: { type: "string", format: "email", maxLength: 254 }, role: memberRole,
    } },
  } }, async (req, reply) => {
    const { email, role } = req.body;
    if (!await teamAccess(req.caller, req.params.id, role === "admin" ? "owner" : "admin", reply)) return;
    const { rows: [user] } = await db.query("SELECT id FROM users WHERE lower(email)=lower($1)", [email.trim()]);
    if (!user) return reply.code(404).send({ error: "This email needs a Runix account on this server first." });
    const result = await db.query(
      "INSERT INTO team_members (team_id,user_id,role) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING",
      [req.params.id, user.id, role]);
    if (!result.rowCount) return reply.code(409).send({ error: "Already a member of this team" });
    return reply.code(201).send({ id: user.id, role });
  });

  // Check the target role in the mutation itself. Only the owner can grant or
  // change admin access, and the owner cannot be removed or demoted.
  async function changeMember(caller: Caller, { id, userId }: Member["Params"], reply: FastifyReply, role?: Assigned) {
    const leaving = !role && caller.id === userId;
    const actor = await teamAccess(caller, id, leaving ? "viewer" : role === "admin" ? "owner" : "admin", reply);
    if (!actor) return;
    const target = "WHERE team_id=$1 AND user_id=$2 AND role!='owner' AND ($3 OR role!='admin')";
    const args = [id, userId, actor === "owner" || leaving];
    const result = role
      ? await db.query("UPDATE team_members SET role=$4 " + target, [...args, role])
      : await db.query("DELETE FROM team_members " + target, args);
    if (!result.rowCount) return reply.code(403).send({ error: "You cannot change this membership" });
    return reply.code(204).send();
  }
  app.patch<Member & { Body: { role: Assigned } }>("/teams/:id/members/:userId", {
    schema: { params, body: { type: "object", required: ["role"], properties: { role: memberRole } } },
  }, (req, reply) => changeMember(req.caller, req.params, reply, req.body.role));
  app.delete<Member>("/teams/:id/members/:userId", { schema: { params } },
    (req, reply) => changeMember(req.caller, req.params, reply));

  app.patch<Team & { Body: { teamId: string | null } }>("/projects/:id/team", {
    schema: { params, body: { type: "object", required: ["teamId"], properties: { teamId: { ...uuid, nullable: true } } } },
  }, async (req, reply) => {
    const { teamId } = req.body;
    if (teamId && !await teamAccess(req.caller, teamId, "admin", reply)) return;
    // Lock the parent just as preview creation does. A second statement sees any
    // children committed while this transaction was waiting for that lock.
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      const { rows: [project] } = await client.query(
        "SELECT team_id,user_id FROM projects WHERE id=$1 AND preview_number IS NULL FOR UPDATE", [req.params.id]);
      if (!project || (!req.caller.root && project.user_id !== req.caller.id) ||
          (project.team_id && (teamId || req.projectRole !== "owner"))) {
        await client.query("ROLLBACK");
        return reply.code(403).send({ error: "Only personal projects can join a team. Only the original creator who owns the team can take a project back." });
      }
      await client.query("UPDATE projects SET team_id=$2 WHERE id=$1 OR preview_parent_id=$1", [req.params.id, teamId]);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally { client.release(); }
    return reply.code(204).send();
  });
}

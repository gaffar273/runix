BEGIN;

CREATE TABLE IF NOT EXISTS teams (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 80),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS team_members (
  team_id UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id),
  role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'developer', 'viewer')),
  PRIMARY KEY (team_id, user_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS team_owner ON team_members(team_id) WHERE role='owner';
CREATE INDEX IF NOT EXISTS teams_by_user ON team_members(user_id);

-- Keep the original account for resource limits and source credentials. Team
-- membership alone controls access once a personal project has been shared.
ALTER TABLE projects ADD COLUMN IF NOT EXISTS team_id UUID REFERENCES teams(id) ON DELETE RESTRICT;
CREATE INDEX IF NOT EXISTS projects_by_team ON projects(team_id) WHERE team_id IS NOT NULL;

CREATE OR REPLACE VIEW project_access AS
  SELECT id AS project_id, user_id, 'owner'::text AS role FROM projects WHERE team_id IS NULL
  UNION ALL
  SELECT p.id, m.user_id, m.role FROM projects p JOIN team_members m ON m.team_id=p.team_id;

COMMIT;

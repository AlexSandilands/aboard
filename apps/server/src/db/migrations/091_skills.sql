-- The skills the board holds and installs on its machines (docs/features/agent-sessions.md#skills). The built-ins
-- aren't rows: they are read from the app, so an update brings their new text. A row is one of the user's own skills,
-- or one an automation's file brought (`automation_id`, null again once that automation is deleted).
CREATE TABLE skills (
  name TEXT PRIMARY KEY,
  -- The whole SKILL.md, its frontmatter naming it `name`.
  body TEXT NOT NULL,
  -- Files beside SKILL.md, {path in its folder: text}.
  files_json TEXT NOT NULL DEFAULT '{}',
  source TEXT NOT NULL CHECK (source IN ('user', 'automation')),
  automation_id TEXT,
  updated_at TEXT NOT NULL
);

-- What a machine gets of a skill, when it isn't the board's text: nothing (`off`), or its own (`override`, `body`).
-- A skill with no row here goes to the machine as the board has it.
CREATE TABLE machine_skills (
  machine_id TEXT NOT NULL REFERENCES fleet (id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('off', 'override')),
  body TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (machine_id, name)
);

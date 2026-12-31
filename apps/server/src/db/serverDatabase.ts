import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { configure, transaction, type Db } from "./database.ts";

// What belongs to the server and not to one of its boards (ADR 0033): the list of boards, the devices that may use them,
// the credentials every board shares (ADR 0034), and the one set of settings they all go by, with Sail's switches for
// every project, the custom automations and the skills (ADR 0050). Its schema is numbered by itself, apart from the
// boards'.

/** In order; an index past the end is a newer version's. Never edit one that shipped: add another. */
const MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE boards (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    color INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    last_used_at TEXT,
    archived_at TEXT,
    -- The board this server had before it could hold several, in the data dir itself.
    is_first INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE UNIQUE INDEX boards_first ON boards (is_first) WHERE is_first = 1;
  -- Boards that are gone, for what of them is still to be removed: files that were in use, copies in a bucket.
  CREATE TABLE deleted_boards (
    id TEXT PRIMARY KEY,
    was_first INTEGER NOT NULL,
    deleted_at TEXT NOT NULL,
    -- A JSON list of what was still there after removing its files; null until that was tried, empty once all is gone.
    files_left TEXT,
    copies_gone INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE TABLE devices (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    secret_hash TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_used_at TEXT,
    expires_at TEXT,
    instance_id TEXT,
    board_id TEXT
  ) STRICT;
  CREATE TABLE settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL) STRICT;
  `,
  `
  -- Credentials that belong to the server and not to one board, such as its GitHub App (ADR 0034), sealed as a board's
  -- own are (services/access/secrets.ts).
  CREATE TABLE secrets (
    name TEXT PRIMARY KEY,
    sealed TEXT NOT NULL,
    created_at TEXT NOT NULL
  ) STRICT;
  `,
  // What an app connected by signing in holds (ADR 0035), as in a board's migration 079.
  `
  CREATE TABLE oauth_clients (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    redirect_uris_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    -- When the owner last allowed it; null until then, and one never allowed is dropped after a day.
    used_at TEXT
  ) STRICT;

  CREATE TABLE oauth_codes (
    hash TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    client_name TEXT NOT NULL,
    redirect_uri TEXT NOT NULL,
    code_challenge TEXT NOT NULL,
    resource TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    device_id TEXT
  ) STRICT;

  CREATE TABLE connector_grants (
    device_id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    redirect_uri TEXT NOT NULL,
    resource TEXT NOT NULL,
    created_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE connector_tokens (
    hash TEXT PRIMARY KEY,
    device_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
    expires_at TEXT NOT NULL,
    replaced_at TEXT
  ) STRICT;
  CREATE INDEX connector_tokens_device ON connector_tokens (device_id);
  `,
  // Moving a board between a computer and a cloud server (ADR 0037): both keep where each move stands, so an answer
  // lost or a restart on either side still ends with one board in charge.
  `
  CREATE TABLE moves (
    id TEXT PRIMARY KEY,
    -- Which end this server is: 'computer', which makes every call, or 'cortex', which answers.
    side TEXT NOT NULL CHECK (side IN ('computer', 'cortex')),
    direction TEXT NOT NULL CHECK (direction IN ('to-cortex', 'from-cortex')),
    state TEXT NOT NULL,
    -- The board of this server that leaves, and the one being built here.
    board_id TEXT,
    new_board_id TEXT,
    -- On a cloud server, the move key's hash: the key itself is only the computer's.
    key_hash TEXT UNIQUE,
    data_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT;
  -- Where a board went, for one a move archived.
  ALTER TABLE boards ADD COLUMN moved_json TEXT;
  `,
  // The machines connected to the server, each working for all of its boards (ADR 0038). Every board keeps a row of
  // its own with the same id in its `fleet` table, for what it holds there and what it last heard.
  `
  CREATE TABLE machines (
    id TEXT PRIMARY KEY,
    instance_id TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    -- The prefix of the tasks it numbers, as first given: a board it is new to takes it if no machine has it there.
    -- Each board keeps its own in its row, as two boards may each have tasks of another machine with this one.
    prefix TEXT NOT NULL,
    routes_json TEXT NOT NULL,
    note TEXT,
    -- The id the machine knows the server by: that of the board it was paired with before boards shared machines,
    -- else the server's own.
    known_as TEXT NOT NULL,
    -- Its limits on Sail, for all boards together; null while it has none of its own.
    sail_limits_json TEXT,
    replaced_at TEXT,
    created_at TEXT NOT NULL,
    -- The boards stored on it, as it last reported them (FleetBoardsReport), and when.
    boards_json TEXT,
    boards_at TEXT
  ) STRICT;
  -- What a board has of its own on a machine: switched off for it, or limits lower than the machine's.
  CREATE TABLE machine_boards (
    machine_id TEXT NOT NULL REFERENCES machines (id) ON DELETE CASCADE,
    board_id TEXT NOT NULL,
    off_at TEXT,
    sail_limits_json TEXT,
    PRIMARY KEY (machine_id, board_id)
  ) STRICT;
  `,
  // Moving a project from one board here to another (ADR 0040). Each board records its own side of a move, which is
  // what counts after a crash; this says which moves to look at.
  `
  CREATE TABLE project_moves (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    project_title TEXT NOT NULL,
    from_board TEXT NOT NULL,
    to_board TEXT NOT NULL,
    into_project_id TEXT,
    -- started, until it is done or undone.
    state TEXT NOT NULL CHECK (state IN ('started', 'done', 'undone')),
    -- Why it was undone.
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT;
  `,
  // The owner's passkeys and the one-time links that add one, as in a board's migration 084.
  `
  CREATE TABLE passkeys (
    id TEXT PRIMARY KEY,
    -- The credential's id, base64url: what the browser names when it signs in with it.
    credential_id TEXT NOT NULL UNIQUE,
    -- The COSE public key, base64url.
    public_key TEXT NOT NULL,
    -- The authenticator's signature counter as last seen; one that goes back is a copied key. Many stay at 0.
    counter INTEGER NOT NULL,
    -- How the browser reached it (usb, internal, hybrid...), as a JSON list, to offer it the same way.
    transports_json TEXT NOT NULL,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_used_at TEXT
  ) STRICT;

  -- The one-time links that add a passkey without signing in: the first, or one after every passkey is lost. Hashes
  -- only; a new one takes the place of the last.
  CREATE TABLE passkey_setup_codes (
    hash TEXT PRIMARY KEY,
    expires_at TEXT NOT NULL
  ) STRICT;
  `,
  // Moving the whole server to another host (ADR 0043). The old Cortex keeps its side (`from`) and the new one its own
  // (`to`); the new one's row is written into the copy as it switches, as the copy brings the old one's database.
  `
  CREATE TABLE server_moves (
    id TEXT PRIMARY KEY,
    side TEXT NOT NULL CHECK (side IN ('from', 'to')),
    state TEXT NOT NULL,
    -- The new Cortex keeps the server-move key's hash; the key itself is only the old one's.
    key_hash TEXT UNIQUE,
    -- The old Cortex keeps the hash of the key that brings the server back (Move back), which only the new one has.
    return_key_hash TEXT UNIQUE,
    data_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT;
  `,
  // No board moves between servers any more (ADR 0041): only the whole server moves. A board a server move archived
  // keeps where it went in `boards.moved_json`.
  `
  DROP TABLE IF EXISTS moves;
  `,
  // How far the owner trusts a machine's agents (ADR 0046), on its credential: revoking it, or joining again with a new
  // one, starts over at ask.
  `
  ALTER TABLE devices ADD COLUMN trust TEXT NOT NULL DEFAULT 'ask';
  `,
  // Share session history: whether the transcripts of the agent sessions that ran on a machine may be read from
  // elsewhere, for every board. On until the owner switches it off.
  `
  ALTER TABLE machines ADD COLUMN share_sessions INTEGER NOT NULL DEFAULT 1;
  `,
  // A machine keeps no boards of its own since the board role went (ADR 0041), so it reports none.
  `
  ALTER TABLE machines DROP COLUMN boards_json;
  ALTER TABLE machines DROP COLUMN boards_at;
  `,
  // Each time the owner lowered a machine's trust (ADR 0046): an approval from before it stays withdrawn when the level
  // goes up again before its board is swept, as an archived board is when it is restored. `seq` orders them against
  // approvals, which record the last one they saw; AUTOINCREMENT never hands out a number again, and a clock can tie or
  // go back.
  `
  CREATE TABLE trust_lowerings (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    device_id TEXT NOT NULL,
    level TEXT NOT NULL,
    at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX trust_lowerings_device ON trust_lowerings (device_id, seq);
  ALTER TABLE devices ADD COLUMN replaces TEXT;
  `,
  // One set of settings for every board (ADR 0050): Sail's switches for every project, the custom automations and the
  // skills, with the columns they have in a board's database, whose rows a backup or board file carries as they are. A
  // project's or an epic's own switch stays with its board, so only board rows go in here.
  `
  CREATE TABLE sail_settings (
    scope_kind TEXT NOT NULL CHECK (scope_kind = 'board'),
    scope_id TEXT NOT NULL CHECK (scope_id = ''),
    automation TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('inherit', 'on', 'preview', 'off')),
    config_json TEXT NOT NULL DEFAULT '{}',
    updated_at TEXT NOT NULL,
    last_on_mode TEXT CHECK (last_on_mode IN ('on', 'preview')),
    last_on_at TEXT,
    PRIMARY KEY (scope_kind, scope_id, automation)
  ) STRICT;

  CREATE TABLE sail_custom (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    trigger_json TEXT NOT NULL,
    filters_json TEXT NOT NULL DEFAULT '{}',
    action_json TEXT NOT NULL,
    armed_at TEXT NOT NULL,
    armed_projects_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    machine_id TEXT,
    proposal_json TEXT,
    approval_json TEXT
  ) STRICT;
  CREATE UNIQUE INDEX sail_custom_name ON sail_custom (name COLLATE NOCASE);
  CREATE TRIGGER sail_custom_deleted AFTER DELETE ON sail_custom BEGIN
    DELETE FROM sail_settings WHERE automation = 'custom:' || OLD.id;
  END;

  CREATE TABLE skills (
    name TEXT PRIMARY KEY,
    body TEXT NOT NULL,
    files_json TEXT NOT NULL DEFAULT '{}',
    source TEXT NOT NULL CHECK (source IN ('user', 'automation')),
    automation_id TEXT,
    updated_at TEXT NOT NULL
  ) STRICT;
  `,
  // Takes new work is one switch for the machine, and its limits are the machine's alone: no board has its own any more
  // (ADR 0038). Off only where every board had it off: with one board there was no switch, so what it had set before
  // didn't count.
  `
  ALTER TABLE machines ADD COLUMN takes_work INTEGER NOT NULL DEFAULT 1;
  UPDATE machines SET takes_work = 0
  WHERE (SELECT COUNT(*) FROM boards WHERE archived_at IS NULL) > 1
    AND NOT EXISTS (
      SELECT 1 FROM boards b WHERE b.archived_at IS NULL AND NOT EXISTS (
        SELECT 1 FROM machine_boards mb
        WHERE mb.machine_id = machines.id AND mb.board_id = b.id AND mb.off_at IS NOT NULL
      )
    );
  DROP TABLE machine_boards;
  `,
  // Automation variables are gone. A board's own migration (111) makes inputs of them, before the server takes its
  // automations; those here already have none (a server from between the two was never released).
  `
  ALTER TABLE sail_custom ADD COLUMN off_because TEXT;
  ALTER TABLE sail_custom ADD COLUMN off_until_edited INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE sail_custom ADD COLUMN gone_variables_json TEXT;
  DELETE FROM settings WHERE key = 'automationVariables';
  `,
  // What a board's own migration (112) does to the settings it kept: budgets, the daily caps, quiet hours, Preview
  // everything, how long worktrees are kept and the owner's model prices go, and what Preview everything held back stays
  // in Preview. A project's or an epic's own switch is its board's (a server from between the two was never released).
  `
  UPDATE sail_settings SET mode = 'preview', last_on_mode = 'preview'
  WHERE mode = 'on'
    AND EXISTS (SELECT 1 FROM settings WHERE key = 'sailEngine' AND json_extract(value_json, '$.dryRun') = 1);
  UPDATE settings SET value_json = json_remove(value_json, '$.dailyRunCap', '$.dailySpendCapUsd', '$.quietHours',
    '$.dryRun', '$.worktreeRetentionDays', '$.agentDefaults.budgetUsd')
  WHERE key = 'sailEngine';
  UPDATE settings SET value_json = json_remove(value_json, '$.muteInQuietHours') WHERE key = 'notifications';
  DELETE FROM settings
  WHERE key IN ('headlessReviewBudgetUsd', 'issueImportBudgetUsd', 'modelPriceOverrides', 'modelPriceFetch');
  UPDATE sail_settings SET config_json = json_remove(config_json, '$.budgetUsd')
  WHERE json_type(config_json, '$.budgetUsd') IS NOT NULL;
  UPDATE machines SET sail_limits_json = CASE
    WHEN json_type(sail_limits_json, '$.maxConcurrent') IS NULL THEN NULL
    ELSE json_object('maxConcurrent', json_extract(sail_limits_json, '$.maxConcurrent')) END
  WHERE sail_limits_json IS NOT NULL;
  `,
  // What a board's own migration (113) does to the settings it kept: a notification switch per group of kinds, on if any
  // of its kinds was.
  `
  UPDATE settings SET value_json = json_object('switches', json(json_patch(json_patch(json_patch(json_patch(
      CASE WHEN MAX(
          COALESCE(json_extract(value_json, '$.kinds.thread_waiting'), 1),
          COALESCE(json_extract(value_json, '$.kinds.session_waiting'), 1),
          COALESCE(json_extract(value_json, '$.kinds.thread_waited'), 1),
          COALESCE(json_extract(value_json, '$.kinds.agent_request'), 1),
          COALESCE(json_extract(value_json, '$.kinds.review_finished'), 1),
          COALESCE(json_extract(value_json, '$.kinds.suggestion'), 1),
          COALESCE(json_extract(value_json, '$.kinds.automation_draft'), 1)
        ) = 0
        THEN '{"needs_you":false}' ELSE '{}' END,
      CASE WHEN MAX(
          COALESCE(json_extract(value_json, '$.kinds.pr_checks_failing'), 1),
          COALESCE(json_extract(value_json, '$.kinds.pr_changes_requested'), 1),
          COALESCE(json_extract(value_json, '$.kinds.pr_ready'), 1)
        ) = 0
        THEN '{"pull_requests":false}' ELSE '{}' END),
      CASE WHEN json_extract(value_json, '$.kinds.sail_failed') = 0
        THEN '{"sail_trouble":false}' ELSE '{}' END),
      CASE WHEN json_extract(value_json, '$.kinds.task_quiet') = 0
        THEN '{"quiet":false}' ELSE '{}' END),
      CASE WHEN json_extract(value_json, '$.kinds.task_unblocked') = 1 OR json_extract(value_json, '$.kinds.sail_notice') = 1
        THEN '{"news":true}' ELSE '{}' END)
    ))
  WHERE key = 'notifications';
  `,
  // Which devices can manage Cortex (ADR 0051): those signed in now keep it, a new one starts without. `asked_at` is when
  // one without it asked, `app_of` the install a desktop app says it runs beside, and `session_mark` which sign-in setup
  // its cookie is from (`sessionMark` in signInConfig.ts), null until the server next starts.
  `
  ALTER TABLE devices ADD COLUMN can_manage INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE devices ADD COLUMN asked_at TEXT;
  ALTER TABLE devices ADD COLUMN app_of TEXT;
  ALTER TABLE devices ADD COLUMN session_mark TEXT;
  UPDATE devices SET can_manage = 1 WHERE kind = 'browser';
  `,
  // What a board's own migration (115) does: the provider for the user's own MCP servers is picked where they are used.
  `DELETE FROM settings WHERE key = 'mcpProvider';`,
  // What a board's own migration (116) does to the settings it kept: the models of the page that listed them all.
  `
  INSERT INTO sail_settings (scope_kind, scope_id, automation, mode, config_json, updated_at)
  SELECT 'board', '', 'custom:' || c.id, 'inherit',
    json_object('modelChoice', json_extract(s.value_json, c.path)), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM settings s
  JOIN (
    SELECT id,
      CASE json_extract(trigger_json, '$.kind') WHEN 'schedule' THEN '$.customDetached' ELSE '$.customTask' END AS path
    FROM sail_custom
    WHERE json_extract(action_json, '$.kind') = 'agent' AND COALESCE(json_extract(action_json, '$.model'), 'inherit') = 'inherit'
  ) c
  WHERE s.key = 'operationModels' AND json_valid(s.value_json) AND json_type(s.value_json, c.path) = 'object'
  ON CONFLICT (scope_kind, scope_id, automation) DO UPDATE
  SET config_json = json_set(config_json, '$.modelChoice', json_extract(excluded.config_json, '$.modelChoice'))
  WHERE COALESCE(json_extract(config_json, '$.modelChoice'), 'inherit') = 'inherit';
  UPDATE settings
  SET value_json = json_remove(value_json, '$.customTask', '$.customDetached', '$.launch', '$.ask', '$.projectChecklist')
  WHERE key = 'operationModels' AND json_valid(value_json) AND json_type(value_json) = 'object';
  `,
  // What a board's own migration (118) does: nothing guesses where an automation that is off was last on.
  `
  DELETE FROM settings WHERE key = 'sailLastPlaces';
  ALTER TABLE sail_settings DROP COLUMN last_on_at;
  `,
  // Whether agents on a machine may pass on the owner's yes to a task (ADR 0056), on its credential as its trust is.
  `
  ALTER TABLE devices ADD COLUMN passes_on_yes INTEGER NOT NULL DEFAULT 0;
  `,
  // A machine's colour, as a hue. Those there are get one each in the order they joined, from the list a new one's is
  // from (`nextHue` in contracts' labels.ts), as it was then.
  `
  ALTER TABLE machines ADD COLUMN color INTEGER;
  UPDATE machines SET color = json_extract('[210,150,25,275,330,180,85,355,250,55,300,125]', '$[' || (
    SELECT COUNT(*) % 12 FROM machines m
    WHERE m.created_at < machines.created_at OR (m.created_at = machines.created_at AND m.rowid < machines.rowid)
  ) || ']');
  `,
  // The tasks of a move of single tasks (ADR 0059), a JSON list of ids, so a start after a crash touches no other task;
  // NULL for a whole project's move.
  `
  ALTER TABLE project_moves ADD COLUMN task_ids_json TEXT;
  `,
  // The commands that changed something, or wait for the owner's yes to (ADR 0061). `args_json` is what the
  // record shows of its arguments, `settled_json` what runs after a yes, until it ended; `result_json` is what it gave, kept for a day for whoever asks again.
  `
  CREATE TABLE command_runs (
    id TEXT PRIMARY KEY,
    command TEXT NOT NULL,
    args_json TEXT NOT NULL,
    settled_json TEXT,
    board_id TEXT,
    board_name TEXT,
    by_agent INTEGER NOT NULL,
    by_name TEXT NOT NULL,
    by_device TEXT,
    requester_json TEXT NOT NULL,
    state TEXT NOT NULL,
    question_json TEXT,
    created_at TEXT NOT NULL,
    expires_at TEXT,
    answered_at TEXT,
    answered_by TEXT,
    ended_at TEXT,
    error TEXT,
    result_json TEXT
  ) STRICT;
  CREATE INDEX command_runs_state ON command_runs (state);
  `,
  // The SHA-256 of what an agent shows to be the one that ran it, for a command that gives a key, a code or a file.
  `
  ALTER TABLE command_runs ADD COLUMN claim_hash TEXT;
  `,
];

/** The schema this version writes: a copy from a newer one can't be read (a server move, ADR 0043). */
export const SERVER_SCHEMA_VERSION = MIGRATIONS.length;

const versionOf = (db: Db): number =>
  (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;

/** Opens (or creates) the server's database at `path`. Throws for one a newer version wrote, which is left as it is. */
export function openServerDatabase(path: string): Db {
  const db = new DatabaseSync(path);
  try {
    const version = versionOf(db);
    if (version > MIGRATIONS.length) {
      throw new Error(
        `The list of boards (${path}) was last used by a newer version, which this one could damage. Update this one, ` +
          "or start the newer version again.",
      );
    }
    configure(db);
    for (const [index, sql] of MIGRATIONS.entries()) {
      if (index < version) continue;
      transaction(db, () => {
        db.exec(sql);
        db.exec(`PRAGMA user_version = ${index + 1}`);
      });
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Whether a newer version wrote the server's database at `path`; false for one that doesn't exist yet. */
export function serverDatabaseIsNewer(path: string): boolean {
  if (!existsSync(path)) return false;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return versionOf(db) > MIGRATIONS.length;
  } finally {
    db.close();
  }
}

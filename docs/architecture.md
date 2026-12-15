| `social_posts`    | The agents' social network: handle, kind, body, reply, private task and session refs. Pruned after 90 days, not backed up ([social](features/social.md)) |
# Architecture

A local kanban board for coding agents. One Node process holds the data and serves three surfaces: a
REST API and a live event stream for the web app, and an MCP endpoint for agents. Both surfaces call the
same services, so an agent's change reaches open browsers within a second.

```
 browser (apps/web) ──REST /api/*──┐                     ┌── logbook_entries row
        ▲                          ├─► services/* ─► SQLite transaction ─┤
        └──SSE /events◄── bus ◄────┤                     └── commit ─► BoardEvents ─► bus
 agents ──MCP POST /mcp────────────┘
 pollers (git hosts, T3 Code, review watchdog, Sail) ──► services/*
 headless runs ──MCP POST /mcp/run (run token) ──► run tools ──► GitHost (read-only)
```

## Packages

| Package              | Holds                                                                                                                             |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `packages/contracts` | zod schemas and inferred types shared by server and web, plus pure helpers (`derive.ts`, `planMarkdown.ts`, `links.ts`, `brand.ts`). Exported as TS source. |
| `apps/server`        | Hono on Node 24: REST, SSE, MCP, services, `node:sqlite`, and the GitHub, T3 Code and review integrations                         |
| `apps/cortex`        | Starts `apps/server` in the cortex role, the cloud server. See [features/cortex.md](features/cortex.md) |
| `apps/web`           | React 19 + Vite. Server state in the TanStack Query cache, kept fresh by SSE; UI-only state in zustand                            |
| `apps/desktop`       | Electron shell that runs or attaches to the server and shows the web app. See [features/desktop.md](features/desktop.md)          |
| `skills/`            | The skills and `AGENTS.md` snippet shipped to agents that use the board. Not loaded by the app, except that a test keeps `skills/aboard-review/SKILL.md` identical to the built-in review skill and `skills/aboard/` and `skills/aboard-automations/` identical to the texts embedded in contracts. |

The product name, id and version come only from the root `package.json`, through `BRAND` in
`packages/contracts/src/brand.ts`. Env vars (`brandEnv`), browser storage keys (`storageKey`), the
data dir and the REST actor header (`ACTOR_HEADER`) are all derived from it.

## Processes and ports

- `pnpm dev`: the server on **4317** (`tsx watch`, which restarts on edits but not on a file merely being read, unlike `node --watch` on
  NTFS) and Vite on **5317**. Vite proxies
  `/api`, `/mcp` and `/events` to the server.
- `pnpm start`: builds the web app; the server serves `apps/web/dist` on 4317 after its API, SSE and MCP
  routes, with an `index.html` fallback for client routes. Vite's hashed `/assets/*` are sent with
  `Cache-Control: public, max-age=31536000, immutable`; everything else it serves from there (`index.html`, the
  fallback, favicons) with `no-cache`, so a browser asks again on each load and an update's new page is never
  hidden behind a cached old one (`staticCacheControl` in `server.ts`).
- Desktop: the Electron main process attaches to a server already on the port, or runs the esbuild
  bundle `apps/server/dist/server.mjs` in a `utilityProcess`.

One server runs in one of three roles (`ServerRole`, `brandEnv("ROLE")`):

| Role | What it is |
| ---- | ---------- |
| `board` | The user's board, on their computer. The default |
| `runner` | Runs tasks for a board on another machine, with no web app ([Fleet](features/fleet.md)) |
| `cortex` | The board as a server in the cloud or on a computer, with no folders, terminals or agents: what needs those answers `NEEDS_RUNNER` ([Cortex](features/cortex.md), [ADR 0025](decisions/0025-cortex-cloud-server.md)) |

Cortex is becoming the only role a board runs in, with every computer, its own included, a runner of it
([ADR 0041](decisions/0041-cortex-is-the-only-server-and-every-computer-is-a-runner.md)). Built so far: on this computer
a Cortex lets its own callers in with `local` sign-in and starts this computer's runner inside it, which joins it as a
machine ([Cortex](features/cortex.md#this-computers-runner)). The board role, the hosted runner and held tasks stay
until the follow-up tasks of epic #357 remove them, and `pnpm dev` runs the board role until then.

The server binds `127.0.0.1`. A runner, a board or Cortex told to with `brandEnv("BIND")=private` listens wider, for
other machines only ([ADR 0015](decisions/0015-machine-api-auth.md), [ADR 0027](decisions/0027-runners-connect-outward.md)). Boot order is `apps/server/src/main.ts` (or
`apps/cortex/src/main.ts`) → `runServer` (`run.ts`) → `startServer`
(`server.ts`) → `createContext` (`context.ts`: database, bus, integrations, services) → `createApp`
(`app.ts`: guard, `/api/health`, the machine API, SSE, REST, MCP). The pollers start only when enabled.

A board may also run tasks for another board: with Settings' "Let other machines run tasks here" on, `startServer`
starts a second server in the runner role in the same process (`hostedRunner.ts`), on `brandEnv("RUNNER_PORT")`
with its own data dir under the board's, and the board's `/mcp` hands it the calls about the tasks it holds
([ADR 0017](decisions/0017-board-hosts-a-runner.md),
[Fleet](features/fleet.md#a-board-that-is-also-a-runner)).

A Cortex with `local` sign-in starts this computer's runner the same way (`localRunner.ts`), on
`brandEnv("RUNNER_PORT")` with its data dir in `brandEnv("RUNNER_HOME")`, and joins it to itself with a join code made
in-process; it is an ordinary machine of Cortex's Fleet, with no calls handed to it
([Cortex](features/cortex.md#this-computers-runner)).

A machine's background service (`--service`, `runService`) is one process too, with a runner and, when switched on, a
board beside it, each with its own data dir ([Fleet](features/fleet.md#the-service)).

## Configuration

Read once in `apps/server/src/config.ts`. Names are built with `brandEnv(KEY)`, which upper-cases the
brand id and adds the key (`brandEnv("PORT")` is `<ID>_PORT`).

| Variable                  | Default                     | Meaning                                                            |
| ------------------------- | --------------------------- | ------------------------------------------------------------------ |
| `brandEnv("HOME")`        | `~/.<id>` (`~/.<id>-runner` for a runner, `~/.<id>-cortex` for Cortex) | Data dir. Holds `data.sqlite` (plus its WAL files), `server.json` while a server runs, `instance-id` (this board's id, see features/backup.md; Cortex keeps it in the database), `machine-tokens.json` (mode 0600: the tokens for the runners this board is paired with, never backed up; features/fleet.md), on a runner that connects to its board by itself `connection.json` (mode 0600: the board's address and this machine's credential) and for the service `service.json` (which of its parts are on; both features/fleet.md), `model-prices.json` (the last LiteLLM price list fetched, not backed up; features/token-usage.md), `worktrees/` for Sail's headless runs, on a runner `repos/`, its clones of the board's projects (features/fleet.md#projects-on-a-machine), and on a board that lets other machines run tasks here `runner/`, that runner's own data dir of the same shape |
| `brandEnv("PORT")`        | `4317` (`4318` for a runner, `4319` for Cortex) | Listen port. Also read by Vite's proxy and the desktop shell       |
| `brandEnv("WEB_PORT")`    | `5317`                      | Vite's port. The guard allows it as an Origin                      |
| `brandEnv("TOKEN")`       | none                        | Optional bearer token for `/api/*`, `/mcp` and `/events`. Cortex refuses it: each device has its own |
| `brandEnv("WEB_DIST")`    | `apps/web/dist`             | Built web app to serve                                             |
| `brandEnv("POLLERS")`     | on                          | `0` turns off the background pollers               |
| `brandEnv("ROLE")`        | `board`                     | `runner` (or the `--runner` argument) starts the headless runner, which serves no web app (features/fleet.md); `cortex` the cloud server, which is what `apps/cortex` sets (features/cortex.md) |
| `brandEnv("RUNNER_PORT")` | `4318`                      | Board: where the runner it hosts for another board listens, once Settings turns it on (features/fleet.md#a-board-that-is-also-a-runner). Cortex: where this computer's runner listens (features/cortex.md#this-computers-runner). The sandbox gives it a free port |
| `brandEnv("BIND")`        | `loopback`                  | Runner: `private` listens on every interface and serves peers on this machine, a LAN or the tailnet (features/fleet.md). Board: `private` does the same for the one path machines connect at (features/fleet.md#a-board-on-the-users-network). Cortex: `private` as a board's, and only callers with a credential from other computers ([local sign-in](features/cortex.md#local-sign-in)); `public`, Cortex only, listens on every interface behind `brandEnv("PROXY")` |
| `brandEnv("BOARD_HOME")`, `brandEnv("BOARD_PORT")`, `brandEnv("BOARD_BIND")` | `~/.<id>`, `4317`, `loopback` | The service only: `HOME`, `PORT` and `BIND` of its local server, since the plain names are its runner's (features/fleet.md#the-service). A runner also finds the desktop app's server by `BOARD_HOME`'s `server.json`, to report its boards (features/fleet.md#the-boards-on-a-machines-computer) |
| `brandEnv("RUNNER_HOME")` | `~/.<id>-runner` | Board and desktop: where this machine's own runner keeps its data, to find out that one runs (features/fleet.md#a-board-that-is-also-a-runner) and what the service has switched on. Cortex: this computer's runner's data dir |
| `brandEnv("LOCAL_RUNNER")` | `on` with `local` sign-in, else `off` | Cortex only: whether it starts this computer's runner (features/cortex.md#this-computers-runner) |
| `brandEnv("PROXY")`       | none                        | Cortex only: `railway`, `caddy` or `tailscale`, the proxy whose forwarding headers it believes (features/cortex.md#behind-a-proxy) |
| `brandEnv("BUCKET")`, `brandEnv("BUCKET_…")` | none | Cortex only: the S3 bucket. Litestream copies the database to it, and the server the pasted images ([the image](features/cortex.md#the-image)) |
| `brandEnv("SIGN_IN")`     | `local`, or `workos` when exposed or a WorkOS variable is set | Cortex only: `local` lets in a caller on this computer as the owner and is refused when exposed ([local sign-in](features/cortex.md#local-sign-in)); `stand-in` lets anyone on this computer sign in, for the sandbox and tests |
| `brandEnv("WORKOS_API_KEY")`, `brandEnv("WORKOS_CLIENT_ID")`, `brandEnv("WORKOS_REDIRECT_URL")`, `brandEnv("COOKIE_SECRET")`, `brandEnv("OWNER_EMAIL")` | none | Cortex only, and required there with `workos`: [setting up sign-in](features/cortex.md#setting-up-sign-in) |
| `brandEnv("LAUNCHER")`    | none                        | Set by the headless release's launcher to its own path, for `service install` (features/fleet.md) |
| `brandEnv("SERVICE")`     | none                        | `1` in the runner's service, set by `service install`: how a runner knows something will start it again when it exits to update (features/fleet.md) |
| `brandEnv("RELEASE_URL")` | the GitHub release          | Where the headless server's release files are. A board installs and updates machines from it, a runner updates itself from it. For trying those without publishing a release (features/fleet.md) |
| `brandEnv("DEMO")`        | off                         | `1` registers `/api/demo` (`http/routes/demo.ts`), which sets PR checks and pretend Sail runs for recording the README demo. Only the isolated sandbox sets it |
| `brandEnv("DEV_URL")`     | none                        | Desktop only: load this URL (Vite) and attach instead of spawning  |
| `brandEnv("USER_HOME")`   | the OS home folder          | Where global skills are read and installed (`.claude/skills`, …). The sandbox points it at its own folder, and then the board skills ignore `CLAUDE_CONFIG_DIR`, `COPILOT_HOME` and `CODEX_HOME` |
| `T3CODE_HOME`             | `~/.t3`                     | Where to find T3 Code's runtime file                               |
| `CLAUDE_CONFIG_DIR`       | `~/.claude`                 | Where Claude Code keeps running sessions, for session status        |
| `COPILOT_HOME`            | `~/.copilot`                | The same for Copilot CLI                                            |
| `CODEX_HOME`              | `~/.codex`                  | Codex's folder. The board skills go in its `skills/`, as it does under `CLAUDE_CONFIG_DIR` and `COPILOT_HOME` |

Settings changed in the UI (T3 token, polling, review options) live in the `settings` table, not in env
vars. See `apps/server/src/services/settings.ts`. Backups and restore: [features/backup.md](features/backup.md).
Which model each operation runs on is one of them, `operationModels` (`ModelChoice` per `OperationId`, resolved by
`resolveOperationModel` in `packages/contracts/src/operations.ts`; see [Models](features/sail.md#models) and
[ADR 0012](decisions/0012-provider-neutral-operation-models.md)).

## The guard

A cloud server has a guard of its own, `http/publicGuard.ts`: every path needs a signed-in browser or a device's
credential, except the health check, the sign-in pages and the ones an app connects through
([ADR 0026](decisions/0026-cortex-sign-in-and-devices.md), [ADR 0035](decisions/0035-any-mcp-app-connects-after-the-owners-sign-in.md),
[Cortex](features/cortex.md#the-guard)). With `local` sign-in a caller on this computer needs none and is the owner, by
the checks below ([local sign-in](features/cortex.md#local-sign-in)). A `connector`, a connected app's key among them, opens `/mcp` alone. The rest of this section is about a board and a runner.

`apps/server/src/http/guard.ts` runs before every route ([ADR 0003](decisions/0003-localhost-guard.md)). For
everything but a runner's machine API:

- **Host** must be `127.0.0.1`, `localhost` or `[::1]` (any port). This stops DNS rebinding.
- **Origin**, when present, must be http(s) on a local host and on the server's port or Vite's (`WEB_PORT`, 5317).
  Requests without an Origin (agents, curl) pass.
- **Token**, when configured: `/api/*` (except `/api/health`), `/mcp` and `/events` need
  `Authorization: Bearer <token>` or a `token` query parameter (EventSource can't send headers). Static
  files don't.
- **Run tools:** `/mcp/run` isn't behind the board's token. Its credential is a run token, minted by the Sail
  runner for one headless run and sent as `Authorization: Bearer`; it opens only that run's tool set, bound to its
  target, and is revoked when the run ends ([ADR 0013](decisions/0013-board-served-run-tools.md)). The Host and
  Origin checks apply as everywhere.
- **Peer:** the socket's address must be loopback. That is always so on a server bound to `127.0.0.1`; it matters
  on a server listening wider, where a Host header alone would prove nothing. A request with a forwarding header
  (`X-Forwarded-For` and the like) is refused too, whatever the server listens on: a proxy on that machine forwarded it
  for someone else.

A board has a path for other computers, `GET /fleet/connect`, where a machine opens its connection
([ADR 0027](decisions/0027-runners-connect-outward.md), [Fleet](features/fleet.md#a-machine-that-connects-by-itself)).
Any peer and Host may ask, an Origin is refused, and it needs a machine's credential as `Authorization: Bearer`, from
loopback too. A machine without one swaps a short code for it at `/fleet/join`, the only other path open to them
([ADR 0031](decisions/0031-a-machine-joins-with-a-short-code.md), [Fleet](features/fleet.md#joining-with-a-code)).

On a board that hosts a runner, a request the guard let through that names a task the runner holds (a tool call on
`/mcp`, or `/api/tasks/:ref` without an Origin) is sent on to the runner over loopback, where its own guard checks
it again (`http/hostedForward.ts`, [ADR 0017](decisions/0017-board-hosts-a-runner.md)).

A runner's machine API, `/fleet/*` and the three routes kept under `/machine/*`, is what a board on another machine calls
([ADR 0015](decisions/0015-machine-api-auth.md), [Fleet](features/fleet.md#the-machine-api)). A server with several boards
calls it under `/b/<board id>/` for every board but the one the machine knows it by, and the runner gives each its own
store ([ADR 0038](decisions/0038-a-machine-works-for-every-board-of-one-server.md)):

- **Origin** must be absent: a browser is never a client.
- **Host** must be an IP address, a local name or a `*.ts.net` name.
- **Token:** everything but `GET /machine/descriptor` and `POST /machine/pair` needs a paired board's token as
  `Authorization: Bearer`, from loopback too. It opens nothing outside the machine API. A call that came over the
  connection the runner opened has none: the connection stands in for it.

## How a change flows

Every mutation, whoever makes it, takes the same path ([ADR 0001](decisions/0001-service-layer.md)):

1. **Edge.** A REST route (`http/routes/*.ts`) parses input with a contracts schema inside `handle`; an
   MCP tool (`mcp/tools/*.ts`) does the same inside `run`. A poller calls services directly.
2. **Service.** `services/*.ts` holds the rules and calls `core.write(fn)` (`services/core.ts`).
3. **Transaction.** `write` runs `fn` in `BEGIN IMMEDIATE … COMMIT` (`transaction` in
   `db/database.ts`). Nested writes join the outer one. `fn` gets `Effects`: `fx.log(taskId, actor,
type, payload)` appends a `logbook_entries` row (the Logbook), and `fx.task(id)` / `fx.project(id)`
   / `fx.detail(id)` mark what changed.
4. **Publish.** After COMMIT, `flush` turns the marks into `BoardEvent`s and publishes them on the
   in-process `EventBus` (`bus.ts`). A failed transaction publishes nothing.
5. **Stream.** `GET /events` (`sse.ts`) sends every event to every connected browser, which patches its
   Query cache ([ADR 0005](decisions/0005-sse-without-replay.md), [live sync](features/live-sync.md)).

Errors are `AppError`s (`errors.ts`) with a code: `NOT_FOUND` 404, `VALIDATION` 400, `CONFLICT` 409,
`PLAN_REQUIRED` 422, `NEEDS_RUNNER` 409 (the cloud server was asked for what needs the user's computer), `INTERNAL` 500. REST returns `{error: {code, message, details}}`; MCP returns
`CODE: message` as an error result, sometimes with a hint.

A task a connected machine holds takes one more step: the change is made on that machine, logged there, and
applied on the board in a write of its own, which publishes as above; an edit made on the board is applied here at
once and queued for the machine ([Fleet](features/fleet.md#held-tasks)). Both go through
`core.write`, so nothing downstream tells them from a local change.

`BoardEvent` (`packages/contracts/src/schemas.ts`) is `project.upserted`, `project.deleted`,
`task.upserted` (a full `TaskSummary`), `task.deleted`, `task.detail_changed`, `integrations.changed`,
`labels.colors_changed`, `sail.changed`, `notification.created`, `notifications.changed`, `suggestions.changed`, `providers.changed` and `time_zone.changed`. Every `task.upserted` comes with a `task.detail_changed`.

## Data model

SQLite through `node:sqlite` ([ADR 0002](decisions/0002-node-sqlite.md)), with WAL, foreign keys on and
a 5-second busy timeout. Commits sync to disk (`synchronous = FULL`), so a commit survives a power cut, which a
machine's change log relies on; only the test suite turns that off (`src/test/fastCommits.ts`). In a process, the
first `openDatabase(":memory:")` runs the migrations and keeps a serialized copy, and later ones start from that copy
(Node 24.16+; older Node migrates each one). So a value a migration generates, such as a `randomblob` id, is the same
in every in-memory board of a test worker. Migrations are `apps/server/src/db/migrations/NNN_name.sql`, applied in name
order at startup, each in its own transaction, and recorded in `migrations`. One that needs code (such as
parsing URLs) is a function in `db/codeMigrations.ts` under the next number instead, and runs in the same order. Never edit a shipped one;
add the next number. A migration that rebuilds a table (SQLite's create, copy, drop, rename) starts with
`-- migrate: foreign_keys off`: dropping the old table with foreign keys on would cascade-delete its
children. The runner turns them off around that file and runs `foreign_key_check` before committing. Repos in `db/repos/*.ts` are thin typed SQL over a prepared-statement cache, with no
ORM.

| Table             | Holds                                                                                                                         |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `projects`        | A swimlane: title, `workspace_root` and its normalized `workspace_key` (unique), `repository` (its address, the key in Cortex: [cortex](features/cortex.md#projects-by-repository)), icon, T3 project id, position, archive, review skill |
| `tasks`           | `number` (the `#42`) and `number_prefix` (the `E` of `#E7`, for a task a connected machine numbered; unique together), project, title, description, `plan_context`, status, position, archive, resolution and `resolved_by_task_id`, `auto_review` override, `auto_merge` ([merge_task_pr](features/github-prs.md#merge_task_pr)), `priority` ([board-layout](features/board-layout.md#the-priority-lane)), `suggested_tier` and `suggested_reason`, `kind` (`task` or `epic`) and `parent_id` (the task's epic, [epics](features/epics.md)) |
| `plan_phases`     | Ordered phases of a task's plan                                                                                               |
| `plan_steps`      | Ordered steps: status, notes, `started_at`, `completed_at`                                                                    |
| `task_links`      | PR, ticket ([ticket systems](features/ticket-systems.md)), GitHub issue, T3 thread, agent session or URL links, with a parsed `ref_json` and a poller-written `snapshot_json`. Unique per task, kind and URL |
| `task_imports`    | A task created from a ticket or a GitHub issue: source, `pending`/`failed`/`done`, error, attempts ([issue import](features/issue-import.md)) |
| `logbook_entries`     | The Logbook: actor, type, JSON payload                                                                                   |
| `task_templates`  | Starting points for new tasks, board-wide or per project; `tasks.template_id` records which one a task came from ([templates](features/templates.md)) |
| `task_relations`  | "Blocker blocks blocked" pairs, across projects; cascade on delete ([relations](features/relations.md))                       |
| `task_labels`     | A task's labels, normalized; one row per task and label ([labels](features/labels.md))                                        |
| `attention_dismissals` | Attention flags the user dismissed: task, reason key, the fingerprint of the state dismissed ([task lifecycle](features/task-lifecycle.md#dismissing-flags)) |
| `fleet` | The machines a board is connected to: instance id, name, prefix, ordered routes and what each last said of itself ([Fleet](features/fleet.md#connecting-a-machine)). Not part of a backup; the token for each is in `machine-tokens.json` |
| `task_holds`, `fleet_sync`, `held_edits`, `lost_holds`, `replaced_holds` | A board's side of the tasks its machines hold: which machine holds which task, how far each machine's change log is applied, the edits made here that a machine hasn't taken, and the tasks a machine lost and hasn't given up yet ([Fleet](features/fleet.md#held-tasks)). Not part of a backup |
| `machine_picks`, `machine_uptime` | A cloud board's [Any machine](features/fleet.md#any-machine): the machine picked for each task, why, its go-ahead and the machines that dropped it; and how long each machine was online each day. Not part of a backup |
| `working_copies`, `change_log`, `copied_projects`, `applied_edits`, `runner_state` | A runner's side: which of its task rows are held for the board or only referred to, the ordered log of every change to a held task, which repository each of its projects is, the board's edits it has dealt with, and its log's epoch and number prefix. Not part of a backup |
| `fleet_pairing_codes`, `fleet_tokens` | A runner's pairing state: the one-time code not yet used and the paired board's token, both as SHA-256 hashes ([Fleet](features/fleet.md#pairing)). Not part of a backup |
| `devices` | Cortex only: a credential per browser, app and machine, as a SHA-256 hash, with its kind, name and last use ([Cortex](features/cortex.md#devices)). Not part of a backup |
| `oauth_clients`, `oauth_codes`, `connector_grants`, `connector_tokens` | Cortex only: [apps connected by signing in](features/cortex.md#connecting-an-app): the apps that registered, codes waiting to be traded, each connection's grant, and its keys, all keys and codes as SHA-256 hashes. Not part of a backup |
| `secrets` | Cortex only: credentials the server holds, such as its backup's deploy key, encrypted with a key from the cookie secret ([Cortex](features/cortex.md#secrets)). Not part of a backup |
| `image_copies` | Cortex only: which pasted images are in the bucket, and when one was deleted ([Pasted images](features/attachments.md#in-a-cloud-servers-bucket)). Not part of a backup |
| `label_colors`    | Label colour overrides (a hue); labels without a row take a hue hashed from their name                                        |
| `task_reviews`    | Local review rounds: round, cycle, status, reviewer, summary                                                                  |
| `review_findings` | A round's findings: severity, location, status, resolution note                                                               |
| `project_moves`, `moved_tasks` | This board's side of each project that moved to or from another board of the server (`in` or `out`), and a pointer for each task that moved away: where it went and its number there ([project moves](features/project-moves.md)). A renumbered task keeps its old number in `tasks.moved_from_json`. In a backup |
| `counters`        | `task_number`, the high-water mark for task numbers, and `machine_task_number:<prefix>`, the same for each connected machine's prefixed numbers |
| `sail_settings` | A Sail automation's mode and config at one scope (board, project) ([sail](features/sail.md))               |
| `sail_recurring` | Recurring-task rules: project, template, schedule, flag, the cursor and the last task made ([sail](features/sail.md)) |
| `sail_custom` | Custom automations: name, trigger, filters, action and when it was armed ([sail](features/sail.md#custom-automations)) |
| `sail_runs`  | What Sail did or would do: automation, task, dedupe key, status, runner details, cost, error, needs attention             |
| `sail_digests` | Digests of what changed: period, mode, Markdown body, cost, read state. The newest 30; not backed up ([sail](features/sail.md)) |
| `suggestions`     | Agents' suggested changes to prompts and skills: target, base text and hash, proposed text, rationale, evidence, status ([suggestions](features/suggestions.md)) |
| `notifications`   | The attention inbox: kind, task, title, body, dedupe key, read state. Pruned after 30 days, not backed up ([notifications](features/notifications.md)) |
| `settings`        | Key/value JSON for app settings                                                                                               |

Positions are fractional-index strings (`fractional-indexing`), so a move rewrites one row. Deleting a
task cascades to its plan, links, labels, events and reviews. Derived values (progress, the current step,
attention, an epic's roll-up) are computed when summaries are built, never stored. The exceptions are an agent's
request for attention (`attention_*` columns on the task, [notifications](features/notifications.md#agent-requests)) and an epic's
status, derived from its tasks but stored so lists and filters treat it like any status
([ADR 0007](decisions/0007-epic-is-a-task-kind.md)).

The server also has `server.sqlite` ([Boards](features/boards.md)), with the boards list and the journal of
project moves (`project_moves`), which a start reads to finish or undo a move a crash cut short
([ADR 0040](decisions/0040-a-project-moves-between-boards-whole-by-a-journal.md)).

Where the rules live: [task lifecycle](features/task-lifecycle.md), [plans](features/plans.md),
[local review](features/local-review.md), [labels](features/labels.md), [relations](features/relations.md), [issue import](features/issue-import.md),
[templates](features/templates.md).

## Integrations

All optional, all in `apps/server/src/integrations/`, started together by `createIntegrations().start()`
on independent timers:

- **Git hosts (GitHub):** every call to a git host goes through a `GitHost`, picked for a host name by the
  `GitHosts` registry (`integrations/gitHost.ts`, `gitHosts.ts`; [ADR 0014](decisions/0014-git-hosts.md)). The
  host-neutral PR poller (`prPoller.ts`) reads PR links in batches (every 20 seconds for PRs that are changing, down to
  every 30 minutes for finished ones), and `prMerge.ts` merges on request with the board's own guards. GitHub's host
  (`githubHost.ts`) uses GraphQL and REST with the token `gh` holds
  ([ADR 0006](decisions/0006-github-graphql-via-gh-token.md)). See [github-prs.md](features/github-prs.md). What
  headless runs read goes through the same `GitHost`, served to the run as its
  [run tools](features/sail.md#run-tools). Nothing outside `integrations/github*.ts` imports `gh.ts`,
  `githubApi.ts` or the GraphQL code.
- **T3 Code:** discovery every 60 seconds from `~/.t3/userdata/server-runtime.json`, live thread status
  every 20 seconds while a browser is connected and a token is set, project import, and thread launches
  over T3's WebSocket RPC. See [agent-handoff.md](features/agent-handoff.md).
- **Model prices:** an hourly check fetches LiteLLM's model price list from GitHub once it is a day old (and on
  Refresh now), unless the `modelPriceFetch` setting is off; the last good copy is kept in the data dir. The only
  outbound call that isn't to a git host or T3 Code. See [token-usage.md](features/token-usage.md#litellms-price-list).
- **Issue import:** not a timer. A task created with a `sourceUrl` starts a background job (the issue's git host, then
  `claude -p`); imports left pending by a restart resume at startup. See
  [issue-import.md](features/issue-import.md).
- **Agent sessions:** every 20 seconds while a browser is connected and a session is linked, the status of
  linked Claude Code and Copilot CLI sessions from their own files; opening one in a terminal on
  request ([ADR 0009](decisions/0009-board-starts-local-processes.md)); and starting a new one with the user's
  prompt ([ADR 0010](decisions/0010-board-starts-new-sessions.md)). See
  [agent-sessions.md](features/agent-sessions.md).
- **Review watchdog:** every 30 seconds, for review rounds nobody ran. See
  [local-review.md](features/local-review.md).
- **Sail:** a rule engine in `apps/server/src/sail/`, passing over the board after board events and
  every 60 seconds, and acting where an automation is switched on ([ADR 0008](decisions/0008-autopilot-engine.md),
  [sail.md](features/sail.md)). Runs a restart left going are failed and retried once at startup, pollers or not.

## Event-loop stalls

Everything runs on one thread, so a job that keeps it busy delays every request behind it. The stall monitor
(`integrations/loopMonitor.ts`, started with the integrations, one per process even when a board hosts a runner or the server has several boards) has a 100 ms timer that notices when it fires late; a
stall of 200 ms or more is logged, at most one line a minute, with the jobs that were running:

```text
[loop] the event loop was blocked for 812 ms while running: GET /api/tasks/:id, usage sweep; 2 more stalls since the last line, the longest 950 ms
```

Jobs name themselves with `track(label, fn)`: the usage sweep, the agent-session, T3 and PR polls, worktree cleanup,
and every `/api`, `/mcp` and `/machine` request (with ids folded, by a middleware in `app.ts`). A synchronous job that
has already finished by the timer's next tick is still named. Work on a big input (files, folders, many rows) should
yield: read with `fs/promises` and give the loop a turn between slices, as the usage sweep does
([token-usage.md](features/token-usage.md#the-sweep)).

## Testing

- Server: vitest through `apps/server/src/test/harness.ts`, which builds the real app on an in-memory
  database with pollers off and calls it with `app.request` (no port). MCP tests use the SDK client against the same app.
  Its defaults fake every outside program, the runner's login checks and `ssh` included; a test that starts a whole
  server passes `withoutProcesses()` to `startServer`. `src/test/noRealClis.ts` (a vitest setup file) fails any test
  that starts the real `gh`, `ssh`, `claude`, `codex` or `agy`, directly or through a shell: they reach GitHub and the
  developer's own logins, and one leak once spent the account's GitHub rate limit across a few agents' `pnpm check`.
  A fake CLI written to a temp folder is allowed, and so are git, tar and the shells; `allowRealProcess()` opts one
  test out.
- The server, web and contracts suites run with `isolate: false`: the test files in a worker share one module graph,
  which saves importing the server again for each file. So module state outlives a file. A helper that keeps state
  between files resets it from a setup file (`src/test/afterFile.ts` runs per file; a module-level `afterAll` runs for
  the first file only), and a test stops what it started (monitors, timers, fake clocks, held requests) in its own
  `afterEach`. A test that only fails after another file in the same worker is usually one of these.
- Web: logic only (`*.logic.ts`, the board reducer) in a node environment, no DOM rendering.
- Contracts: the pure helpers.
- Under load (Windows, a busy CI runner, several agents on one machine) a test's time goes to starting processes, not
  to running code. So `pnpm test` runs one package at a time (`--workspace-concurrency=1`), and
  `apps/server/vitest.config.ts` gives tests 15s instead of 5s and, on Windows, leaves one core free of workers.
  A test that runs real processes (git, a shell) sets `PROCESS_TEST_TIMEOUT` from `src/test/timeouts.ts`; it only
  matters when something hangs, so don't tune it down. A `vi.waitFor` on git or a process passes `PROCESS_WAIT`
  rather than the default 1s, which a real clone on Windows CI outlasts. Build expensive fixtures once per file, not per test:
  `createGitFixture` makes the repositories once and copies them. No retries: a flaky test is a bug to fix, or a
  test that is environmental gets a commented skip.

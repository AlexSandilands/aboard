# Architecture

A kanban board for coding agents. One Node process, Cortex, holds the data and serves three surfaces: a
REST API and a live event stream for the web app, and an MCP endpoint for agents. Both surfaces call the
same services, so an agent's change reaches open browsers within a second. Cortex runs on the user's computer or in the
cloud. Work that needs a computer runs on a runner, the server each machine that works for Cortex runs, Cortex's own
computer included.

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
| `apps/cortex`        | Starts `apps/server` in the cortex role as a cloud host runs it, and its image. See [features/cortex.md](features/cortex.md) |
| `apps/web`           | React 19 + Vite. Server state in the TanStack Query cache, kept fresh by SSE; UI-only state in zustand                            |
| `apps/cli`           | The command line: a thin client for the commands Cortex runs. See [features/cli.md](features/cli.md) |
| `apps/desktop`       | Electron shell that runs or attaches to this computer's Cortex (or runner) and shows the web app. See [features/desktop.md](features/desktop.md) |
| `skills/`            | The skills and `AGENTS.md` snippet shipped to agents that use the board. Not loaded by the app, except that `pnpm check` keeps `skills/aboard-review/SKILL.md` identical to the built-in review skill and `skills/aboard/` and `skills/aboard-automations/` identical to the texts embedded in contracts. |

The product name, id and version come only from the root `package.json`, through `BRAND` in
`packages/contracts/src/brand.ts`. Env vars (`brandEnv`), browser storage keys (`storageKey`), the
data dir and the REST actor header (`ACTOR_HEADER`) are all derived from it.

## Processes and ports

- `pnpm dev`: this computer's Cortex (`main.ts --cortex`) on **4319**, with `local` sign-in and this computer's runner
  inside it on **4318**, and Vite on **5317**. The server runs under `tsx watch` (`apps/server/scripts/dev.ts`), which restarts on
  edits but not on a file merely being read, unlike `node --watch` on NTFS. Its data is in `~/.<id>-cortex` and
  `~/.<id>-runner`, the user's real ones, so it is for the main checkout only. Vite proxies `/api`, `/mcp` and `/events`
  to the Cortex.
- `pnpm start`: builds the web app and the server's bundle, and runs that with `--cortex`, as the releases do
  ([why](#memory)). It serves `apps/web/dist` on 4319 after its API, SSE
  and MCP routes, with an `index.html` fallback for client routes. Vite's hashed `/assets/*` are sent with
  `Cache-Control: public, max-age=31536000, immutable`; everything else it serves from there (`index.html`, the
  fallback, favicons) with `no-cache`, so a browser asks again on each load and an update's new page is never
  hidden behind a cached old one (`staticHeaders` in `http/webApp.ts`).
- `pnpm sandbox`: this checkout's Cortex the same way, on free ports with a throwaway data dir and seeded data
  (`apps/server/scripts/sandbox.ts`).
- Desktop: the Electron main process attaches to a server already on the port, or runs the esbuild
  bundle `apps/server/dist/server.mjs` in a `utilityProcess`: this computer's Cortex, or only its runner when Cortex is
  elsewhere ([desktop](features/desktop.md#where-the-server-runs)).

One server runs in one of two roles (`ServerRole`, `brandEnv("ROLE")`):

| Role | What it is |
| ---- | ---------- |
| `cortex` | The server of every board, on this computer or in the cloud, with no folders, terminals or agents: what needs those answers `NEEDS_RUNNER` and runs on a runner. The default ([Cortex](features/cortex.md), [ADR 0025](decisions/0025-cortex-cloud-server.md)) |
| `runner` | Runs a Cortex's tasks on a machine, with no web app ([Fleet](features/fleet.md)) |

Every computer, the one Cortex runs on included, is a runner of Cortex
([ADR 0041](decisions/0041-cortex-is-the-only-server-and-every-computer-is-a-runner.md)). On a computer Cortex lets its
own callers in with `local` sign-in and starts this computer's runner inside it, which joins it as a machine
([Cortex](features/cortex.md#this-computers-runner)); in the cloud it signs in with passkeys, Tailscale, OpenID Connect
or WorkOS. `AnyServerRole` adds `board` only to read the health or descriptor of an older version's server. The board
server of those versions kept its data in `~/.<id>`, which Cortex reads only to bring its boards in
([board moves](features/board-moves.md), [ADR 0045](decisions/0045-cortex-reads-the-old-board-folder-and-boards-travel-as-files.md)).

The server binds `127.0.0.1`. A runner or Cortex told to with `brandEnv("BIND")=private` listens wider
([ADR 0027](decisions/0027-runners-connect-outward.md), [ADR 0041](decisions/0041-cortex-is-the-only-server-and-every-computer-is-a-runner.md)),
and a cloud Cortex with `public` listens behind its host's proxy. `main.ts` starts Cortex signing in as in the cloud,
`--cortex` this computer's Cortex with `local` sign-in, and `--runner` a runner. Boot order is `apps/server/src/main.ts` (or
`apps/cortex/src/main.ts`) → `runServer` (`run.ts`) → `startServer`
(`server.ts`) → `createContext` (`context.ts`: database, bus, integrations, services) → `createApp`
(`app.ts`: guard, `/api/health`, the machine API, SSE, REST, MCP). The pollers start only when enabled.

A Cortex with `local` sign-in starts this computer's runner as a second server in the runner role in the same process
(`localRunner.ts`), on
`brandEnv("RUNNER_PORT")` with its data dir in `brandEnv("RUNNER_HOME")`, and joins it to itself with a join code made
in-process; it is an ordinary machine of Cortex's Fleet, with no calls handed to it
([Cortex](features/cortex.md#this-computers-runner)).

A machine's background service (`--service`, `runService`) is one process too, with a runner or, when switched on, this
computer's Cortex with the runner inside it, each with its own data dir ([Fleet](features/fleet.md#the-service)).

## Configuration

Read once in `apps/server/src/config.ts`. Names are built with `brandEnv(KEY)`, which upper-cases the
brand id and adds the key (`brandEnv("PORT")` is `<ID>_PORT`).

| Variable                  | Default                     | Meaning                                                            |
| ------------------------- | --------------------------- | ------------------------------------------------------------------ |
| `brandEnv("HOME")`        | `~/.<id>-cortex` for Cortex, `~/.<id>-runner` for a runner | Data dir (`--cortex` takes it from `brandEnv("CORTEX_HOME")` instead). Holds `data.sqlite` (plus its WAL files), `server.json` while a server runs, `in-use.lock` (locked by the server that has the folder, so there is only ever one; never delete it while one runs), `instance-id` (this data dir's id, see features/backup.md), `model-prices.json` (Cortex's: the last LiteLLM price list fetched, not backed up; features/token-usage.md), `cortex-releases.json` (Cortex's: the last list of releases fetched, not backed up; features/cortex.md#new-versions) and `worktrees/` for headless runs. Cortex's also holds `server.sqlite` and `boards/` ([boards](features/boards.md#files)), and with Tailscale sign-in `serve/tailscale.sock` ([Tailscale](features/cortex.md#tailscale)). A runner's holds `connection.json` (mode 0600: its Cortex's address and this machine's credential), for the service `service.json` (which of its parts are on; both features/fleet.md), and `repos/`, its clones of the board's projects (features/fleet.md#projects-on-a-machine) |
| `brandEnv("PORT")`        | `4319` for Cortex, `4318` for a runner | Listen port. `--cortex` takes it from `brandEnv("CORTEX_PORT")` instead |
| `brandEnv("WEB_PORT")`    | `5317`                      | Vite's port. A Cortex with `local` sign-in allows it as a Host and an Origin                     |
| `brandEnv("TOKEN")`       | none                        | A runner only: an optional bearer token for `/api/*`, `/mcp` and `/events`. Cortex refuses it: each device has its own |
| `brandEnv("WEB_DIST")`    | `apps/web/dist`             | Built web app to serve                                             |
| `brandEnv("POLLERS")`     | on                          | `0` turns off the background pollers               |
| `brandEnv("ROLE")`        | `cortex`                    | `runner` (or the `--runner` argument) starts the headless runner, which serves no web app (features/fleet.md). `apps/cortex` sets `cortex` whatever it is (features/cortex.md) |
| `brandEnv("RUNNER_PORT")` | `4318`                      | Cortex: where this computer's runner listens (features/cortex.md#this-computers-runner). The sandbox gives it a free port |
| `brandEnv("BIND")`        | `loopback`                  | `--cortex` takes it from `brandEnv("CORTEX_BIND")` instead. `private` listens on every interface. A runner then answers its descriptor to peers on this machine, a LAN or the tailnet (features/fleet.md#listening-beyond-loopback); Cortex lets in callers from a private network, only with a credential under `local` sign-in ([local sign-in](features/cortex.md#local-sign-in)). `public`, Cortex only, listens on every interface behind `brandEnv("PROXY")` |
| `brandEnv("CORTEX_HOME")`, `brandEnv("CORTEX_PORT")`, `brandEnv("CORTEX_BIND")` | `~/.<id>-cortex`, `4319`, `loopback` | This computer's Cortex (`--cortex`, `pnpm dev`, the service and the desktop app): its `HOME`, `PORT` and `BIND`, since the plain names are a runner's (`localCortexEnv` in contracts, features/fleet.md#the-service) |
| `brandEnv("BOARD_HOME")`  | `~/.<id>`; with `--cortex`, the plain `brandEnv("HOME")` when set | Cortex: the old board server's data dir, read only to bring its boards in ([board moves](features/board-moves.md)) |
| `brandEnv("RUNNER_HOME")` | `~/.<id>-runner` | This computer's runner's data dir: where `--cortex` and the desktop app start it, and where the desktop app looks for the service's. The service's own runner goes by the plain `HOME` it kept, or a folder of its own when that names the old board server's (`serviceRunnerHome` in `config.ts`; features/fleet.md#the-service). `connect` and `share-sessions` use it, and `brandEnv("RUNNER_PORT")`, when the plain `HOME` or `PORT` isn't set, and the installed service's when neither is (`runnerCommandConfig`) |
| `brandEnv("LOCAL_RUNNER")` | `on` with `local` sign-in, else `off` | Cortex only: whether it starts this computer's runner (features/cortex.md#this-computers-runner) |
| `brandEnv("PROXY")`       | none                        | Cortex only: `railway`, `caddy` or `tailscale`, the proxy whose forwarding headers it believes (features/cortex.md#behind-a-proxy) |
| `brandEnv("BUCKET")`, `brandEnv("BUCKET_…")` | none | Cortex only: the S3 bucket and its `ACCESS_KEY_ID`, `SECRET_ACCESS_KEY`, `ENDPOINT`, `REGION`, `PATH` and `PATH_STYLE` (`bucketConfig.ts`). Litestream copies the database to it, and the server the pasted images ([the image](features/cortex.md#the-image)) |
| `brandEnv("SIGN_IN")`     | `workos`; `local` with `--cortex` | Cortex only: `local` lets in a caller on this computer as the owner and is refused when exposed ([local sign-in](features/cortex.md#local-sign-in)); `passkey`, `tailscale`, `oidc` and `workos` check who is at the browser ([sign-in](features/cortex.md#sign-in-and-devices)); `stand-in` lets anyone on this computer sign in, for the sandbox and tests. `tailscale` needs `PROXY=tailscale` and `BIND` loopback, and is refused on Windows ([Tailscale](features/cortex.md#tailscale)) |
| `brandEnv("PUBLIC_URL")`  | none                        | Cortex only: the https address the owner signs in at. Required by `passkey`, `tailscale`, `oidc` and `workos` ([setting up sign-in](features/cortex.md#setting-up-sign-in)) |
| `brandEnv("COOKIE_SECRET")` | none                      | Cortex only: what the sign-in cookie and [secrets](features/cortex.md#secrets) are sealed with, at least 32 characters. Required by `passkey`, `tailscale`, `oidc` and `workos`; without it `local` and `stand-in` use one the server made at its first start and keeps in its data dir |
| `brandEnv("OWNER_EMAIL")` | none                        | Cortex only: who the owner is, for `tailscale`, `oidc` and `workos` |
| `brandEnv("OIDC_ISSUER")`, `brandEnv("OIDC_CLIENT_ID")`, `brandEnv("OIDC_CLIENT_SECRET")` | none | Cortex only, and required there with `oidc` |
| `brandEnv("WORKOS_API_KEY")`, `brandEnv("WORKOS_CLIENT_ID")` | none | Cortex only, and required there with `workos`. `brandEnv("WORKOS_REDIRECT_URL")` stands in for `PUBLIC_URL` on a server set up before it |
| `brandEnv("LAUNCHER")`    | none                        | Set by the headless release's launcher to its own path, for `service install` (features/fleet.md) |
| `brandEnv("SERVICE")`     | none                        | `1` in the runner's service, set by `service install`: how a runner or Cortex knows something will start it again when it exits to update (features/fleet.md) |
| `brandEnv("RUN_BY")`      | none                        | Cortex only: what starts it (`docker`, `railway`, `desktop`; the background service says `service` in its config), for the steps to a new version (features/cortex.md#new-versions) |
| `brandEnv("HOST_PAGE")`   | none                        | Cortex only: where it is managed at its host, an http(s) address, which the image sets on Railway. Settings links to it (features/cortex.md#new-versions) |
| `brandEnv("IMAGE_VERSION")`, `brandEnv("IMAGE_LEVEL")`, `brandEnv("IMAGE_VOLUME")` | none | Set by the image's entry point for the server it starts, never by hand: the image's version, what it offers a release (`updates/imageLevel.ts`), and `1` when a volume is mounted at the data dir (features/cortex.md#an-update-of-the-image) |
| `brandEnv("COMMAND")`     | none                        | Set by the image's entry point when it passes `sign-in` on to a release on the volume: what the owner typed, for the usage lines |
| `brandEnv("RELEASE_URL")` | the GitHub release          | Where the headless server's release files are. A runner and a Cortex that updates itself update themselves from it. For trying those without publishing a release (features/fleet.md) |
| `brandEnv("DEMO")`        | off                         | `1` registers `/api/demo` (`http/routes/demo.ts`), which sets what a machine, the providers' plan limits and the check for new versions report, so their states show without a machine, a login or a release for each. Only the isolated sandbox sets it |
| `brandEnv("SANDBOX_LIVE")` | off                        | `1`, set by `pnpm sandbox --live`: Vite sends the server its own Host (`changeOrigin`), so a sandbox page can read the user's real Cortex; its Origin still keeps it from writing |
| `brandEnv("DEV_URL")`     | none                        | Desktop only: load this URL (Vite) and attach to this computer's Cortex instead of spawning it |
| `brandEnv("USER_HOME")`   | the OS home folder          | Where global skills are read and installed (`.claude/skills`, …). The sandbox points it at its own folder, and then the board skills ignore `CLAUDE_CONFIG_DIR`, `COPILOT_HOME` and `CODEX_HOME` |
| `brandEnv("SERVER")`, `brandEnv("KEY")` | none                 | The command line: the server commands go to, and a key for that server alone (features/cli.md#where-a-command-goes) |
| `brandEnv("CLI_HOME")`    | `~/.<id>-cli`               | The command line's folder: `profiles.json`, readable by the user only (features/cli.md#profiles) |
| `brandEnv("APP_HOME")`    | `~/.<id>-app`               | Read by the command line only: the folder with the desktop app's socket, to control another app than the installed one (features/desktop.md#commands-from-a-terminal) |
| `brandEnv("RUNNER_URL")`  | `http://127.0.0.1:4318`     | The command line: this computer's runner, which agents' commands go through |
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

Cortex's guard is `http/publicGuard.ts`: every path needs a signed-in browser or a device's credential, except the
health check, the files a browser installs the web app from (`INSTALL_FILES`), the sign-in and passkey pages (`OPEN_PATHS`), the desktop app's sign-in, the ones an app connects through,
`/fleet/join`, and a server move's paths, each of which its route checks itself (`isMoveApiPath`, `OPEN_PATHS`): the
move's hello answers anyone; the allow page asks the signed-in owner there; the key exchange takes the code that page
gave and the old Cortex's secret; a move's own calls (`/server-moves/<id>/…`) take that move's key; and Move back takes
the return key
([ADR 0026](decisions/0026-cortex-sign-in-and-devices.md), [ADR 0035](decisions/0035-any-mcp-app-connects-after-the-owners-sign-in.md),
[Cortex](features/cortex.md#the-guard)). Host must be the server's own address, and so must an Origin, when there is one.
With Tailscale sign-in, a request that came in on `serve/tailscale.sock` is checked by its `X-Forwarded-Host` instead,
which serve always sets there; only on that socket is serve's login header believed (`integrations/signIn/serveSocket.ts`,
[Tailscale](features/cortex.md#tailscale)).

- **`local` sign-in:** a caller on this computer needs no credential and is the owner. Its checks are the localhost
  guard's below: Host `127.0.0.1`, `localhost` or `[::1]` at the server's port or Vite's (`WEB_PORT`), an Origin the
  same or none, and no proxy's forwarding headers. Another computer, with `BIND=private`, needs a device's credential
  ([local sign-in](features/cortex.md#local-sign-in), [ADR 0041](decisions/0041-cortex-is-the-only-server-and-every-computer-is-a-runner.md)).
  `/fleet/join` and `/fleet/connect` take no Host check there, since a machine may come through a proxy the owner put in
  front, but refuse any Origin, and `/fleet/connect` a credential that isn't a `runner`'s.
- **Kinds of credential:** a `browser`'s is the signed-in owner's cookie. A `client`, an agent's, opens the API, `/mcp`
  and `/events`, but not what only the owner's browser writes. A `connector`, a connected app's key among them, opens
  `/mcp` alone. A `runner`'s opens the machine paths alone: `/fleet/*`, with `GET /fleet/connect` where a machine opens
  its connection, `/api/session`, which says whose credential it is, and [the files](features/cli.md#files) its agents' commands send and get
  ([ADR 0027](decisions/0027-runners-connect-outward.md), [Fleet](features/fleet.md#a-machine-that-connects-by-itself)).
  A `cli`'s, the key of a computer's command line, opens the commands and `/api/session` alone
  ([ADR 0061](decisions/0061-one-list-of-commands-and-a-yes-on-the-board.md), [the command line](features/cli.md#signing-in)).
  A machine without one swaps a short code for it at `/fleet/join`
  ([ADR 0031](decisions/0031-a-machine-joins-with-a-short-code.md), [Fleet](features/fleet.md#joining-with-a-code)).
- **Commands** (`POST /api/commands`) are open to every credential but a machine's and a connected app's; a machine's opens [their files](features/cli.md#files) alone. What each caller may run is decided there,
  per command, and some wait for the owner's yes on the board ([rights](features/cli.md#rights)).
- **Which of the owner's devices manage Cortex:** the machines, devices, boards, backups and Sail's automations take a
  browser with that permission, asked at each request (`http/managePaths.ts`,
  [who can manage Cortex](features/cortex.md#who-can-manage-cortex), [ADR 0051](decisions/0051-one-permission-says-which-devices-manage-cortex.md)).
- **What only the owner's browser writes:** `OWNERS_WRITES` in `publicGuard.ts` covers settings, Sail, suggestions,
  skills, the Fleet routes, everything under `/api/backup`, the PR row's Merge
  (`POST /api/links/:id/merge`, which needs no auto-merge flag because it is the owner's own click), and every path under
  `/api/projects/:id` but `recurring`: a project's repository and
  folder decide what its tasks run. Under `local` an agent on this computer is refused these too; only a page of the
  server writes them. A task's own starts are not in it: `POST /api/tasks/:id/t3-thread`, `/session` and
  `/handoffs/:id` are open to any credential, and the task's approval decides
  ([Approval](features/cortex.md#approval)).

A runner's guard is `apps/server/src/http/guard.ts` ([ADR 0003](decisions/0003-localhost-guard.md)), which is how the
agents on its machine reach it. For everything but its machine API:

- **Host** must be `127.0.0.1`, `localhost` or `[::1]` (any port). This stops DNS rebinding.
- **Origin**, when present, must be http(s) on a local host and on the server's own port: a runner serves no web
  app, so not Vite's either. Requests without an Origin (agents, curl) pass.
- **Token**, when configured: `/api/*` (except `/api/health`), `/mcp` and `/events` need
  `Authorization: Bearer <token>` or a `token` query parameter (EventSource can't send headers).
- **Run tools:** `/mcp/run` isn't behind the token. Its credential is a run token, minted by the Sail
  runner for one headless run and sent as `Authorization: Bearer`; it opens only that run's tool set, bound to its
  target, and is revoked when the run ends ([ADR 0013](decisions/0013-board-served-run-tools.md)). The Host and
  Origin checks apply as everywhere.
- **Peer:** the socket's address must be loopback. That is always so on a server bound to `127.0.0.1`; it matters
  on a server listening wider, where a Host header alone would prove nothing. A request with a forwarding header
  (`X-Forwarded-For` and the like) is refused too, whatever the server listens on: a proxy on that machine forwarded it
  for someone else.

A runner's machine API, `/fleet/*` and the two routes kept under `/machine/*` (its descriptor and its update), is what
Cortex calls, over the connection the runner opened to it ([ADR 0027](decisions/0027-runners-connect-outward.md),
[Fleet](features/fleet.md#the-machine-api)). That connection is the credential, and those calls never reach the
listener, which answers only `GET /machine/descriptor`, with no Origin and a Host that is an IP address, a local name or
a `*.ts.net` name. A server with several boards calls it under `/b/<board id>/` for every board but the one the machine
knows it by, and the runner gives each its own store
([ADR 0038](decisions/0038-a-machine-works-for-every-board-of-one-server.md)).

## How a change flows

Every mutation, whoever makes it, takes the same path ([ADR 0001](decisions/0001-service-layer.md)):

1. **Edge.** A REST route (`http/routes/*.ts`) parses input with a contracts schema inside `handle`; an
   MCP tool and a command (`commands/actions/*.ts`) share one action, whose arguments the list of commands checks. A poller calls services directly.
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
`PLAN_REQUIRED` 422, `NEEDS_RUNNER` 409 (Cortex, wherever it runs, was asked for what needs a machine), `NEEDS_APPROVAL`
409 (a start the task's approval doesn't cover, [Approval](features/cortex.md#approval)), `INTERNAL` 500. REST returns `{error: {code, message, details}}`; MCP returns
`CODE: message` as an error result, sometimes with a hint.

An agent on a machine calls its runner, which passes the call on to Cortex over the machine's connection
([ADR 0042](decisions/0042-runners-pass-every-call-through-to-cortex.md), [Fleet](features/fleet.md#asking-the-board)).
Cortex runs it as any other call, so it takes the same path. A machine keeps no copy of the tasks it runs: what it needs
comes with the work.

`BoardEvent` (`packages/contracts/src/schemas.ts`) is `project.upserted`, `project.deleted`,
`task.upserted` (a full `TaskSummary`), `task.deleted`, `task.detail_changed`, `integrations.changed`,
`labels.colors_changed`, `sail.changed`, `notification.created`, `notifications.changed`, `suggestions.changed`, `settings.changed`, `providers.changed`, `skills.changed`, `time_zone.changed`, `stats.changed`, `board.reset`, `fleet.changed`, `machineProviders.changed` (what one machine said of its agent CLIs, models and plan limits), `boards.changed` and `devices.changed` (who is signed in, asks to manage Cortex or can). Every `task.upserted` comes with a `task.detail_changed`.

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

There are two kinds of database: each board's `data.sqlite`, below, and the server's `server.sqlite`
([after it](#the-servers-database)).

### Each board's database

| Table             | Holds                                                                                                                         |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `projects`        | A swimlane: title, `workspace_root` and its normalized `workspace_key` (unique; both null on Cortex), `repository` (its address, the key in Cortex: [cortex](features/cortex.md#projects-by-repository)) or, for a project without one, `machine_id` and `machine_folder` with its normalized `machine_folder_key` (unique together), and `machine_folder_remote`, a remote the folder has gained since ([projects by machine and folder](features/cortex.md#projects-by-machine-and-folder)); `run_on`, `target_branch` (its tasks' default [target](features/github-prs.md#target-branches)), icon, T3 project id, position, archive, review skill |
| `tasks`           | `number` (the `#42`) and `number_prefix` (the `E` of `#E7`, for a task a connected machine numbered; unique together), project, title, description, `plan_context`, status, position, archive, resolution and `resolved_by_task_id`, `auto_review` override, `auto_merge` ([merge_task_pr](features/github-prs.md#merge_task_pr)), `priority` ([board-layout](features/board-layout.md#the-priority-lane)), `suggested_tier` and `suggested_reason`, `kind` (`task` or `epic`) and `parent_id` (the task's epic, [epics](features/epics.md)), `target_branch` ([target branches](features/github-prs.md#target-branches)), an epic's `delivery`, `integration_branch` and `integration_branch_adopted` (it existed before), `origin_json` (which credential made it) and `approval_json` (the owner's approval every start checks, [approval](features/cortex.md#approval)), `run_on` and the `ran_on_machine_*` it last ran on, `working_branch_json` (the branch its work goes on) |
| `plan_phases`     | Ordered phases of a task's plan                                                                                               |
| `plan_steps`      | Ordered steps: status, notes, `started_at`, `completed_at`                                                                    |
| `task_links`      | PR, ticket ([ticket systems](features/ticket-systems.md)), GitHub issue, T3 thread, agent session or URL links, with a parsed `ref_json` and a poller-written `snapshot_json`. Unique per task, kind and URL |
| `task_imports`    | A task created from a ticket or a GitHub issue: source, `pending`/`failed`/`done`, error, attempts, the machine it was sent to (name and id) or why it waits for one ([issue import](features/issue-import.md)) |
| `logbook_entries`     | The Logbook: actor, type, JSON payload                                                                                   |
| `task_attachments` | Images pasted into a task's text; the file is on disk ([pasted images](features/attachments.md)) |
| `task_relations`  | "Blocker blocks blocked" pairs, across projects; cascade on delete ([relations](features/relations.md))                       |
| `task_labels`     | A task's labels, normalized; one row per task and label ([labels](features/labels.md))                                        |
| `attention_dismissals` | Attention flags the user dismissed: task, reason key, the fingerprint of the state dismissed ([task lifecycle](features/task-lifecycle.md#dismissing-flags)) |
| `fleet` | This board's row for each of the server's `machines` (the same id): name, prefix and what the machine last said of itself to this board ([Fleet](features/fleet.md#connecting-a-machine)). Not part of a backup; a machine's credential is a `devices` row of the server |
| `task_holds`, `fleet_sync`, `lost_holds`, `gone_holds`, `task_fences` | Cortex's side of the tasks its machines run: which machine each task runs on, how far each machine's log is read, the tasks a machine lost and hasn't given up yet, those a restore took off the board that a machine is still told to stop, and each task's fence count, which every hold and stop moves on ([Fleet](features/fleet.md#held-tasks), [the dispatch fence](features/fleet.md#the-dispatch-fence)). Not part of a backup |
| `machine_picks`, `machine_uptime` | Cortex's [Any machine](features/fleet.md#any-machine): the machine picked for each task and why; and how long each machine was online each day. Not part of a backup |
| `sail_work`, `sail_machines` | Cortex's side of [work without a task](features/cortex.md#work-without-a-task): which machine may still be acting on an automation's work in a project from before ADR 0044 (legacy: nothing writes a row now, and each is released at the end of a successful, complete read of the machine's log, once the machine has the current config and no run of it is going there); and the machine picked for an automation in a project, over its Runs on. Not part of a backup |
| `machine_reports` | What each machine last said to this board of its agent CLIs, their models and plan limits, one row per machine and part ([plan limits](features/plan-limits.md)). Not part of a backup |
| `machine_commits`, `activity_watermarks` | The commits each machine said were made in its checkout of a project, and where the last read of each machine's activity stopped ([stats](features/stats.md#commits)). Not part of a backup |
| `project_folders` | Cortex's map of each project's folder on each machine, as the machines last reported it and as set up from the board ([Fleet](features/fleet.md#projects-on-a-machine)). Not part of a backup |
| `change_log`, `copied_projects`, `runner_state`, `revoked_fences` | A runner's side: the ordered log of the notifications it raised and settings sync, which Cortex reads (runs its own Sail did come only from before it ran none, until they drain) ([the change log](features/fleet.md#the-change-log)); which of the board's projects each of its projects is, and the folder chosen for it; its log's epoch and the board's settings it works by; and for each task the fence count below which nothing it is sent starts. Not part of a backup |
| `secrets` | Cortex only: credentials one board holds, encrypted with a key from the cookie secret ([Cortex](features/cortex.md#secrets)). Not part of a backup |
| `image_copies` | Cortex only: which pasted images are in the bucket, and when one was deleted ([Pasted images](features/attachments.md#in-a-cloud-servers-bucket)). Not part of a backup |
| `label_colors`    | Label colour overrides (a hue); labels without a row take a hue hashed from their name                                        |
| `task_reviews`    | Local review rounds: round, cycle, status, reviewer, commit and target branch reviewed, summary                                                              |
| `review_findings` | A round's findings: severity, location, status, resolution note                                                               |
| `project_moves`, `moved_tasks` | This board's side of each project, or set of tasks, that moved to or from another board of the server (`in` or `out`), and a pointer for each task that moved away: where it went and its number there ([project moves](features/project-moves.md)). A renumbered task keeps its old number in `tasks.moved_from_json`. In a backup |
| `counters`        | `task_number`, the high-water mark for task numbers, and `machine_task_number:<prefix>`, the same for each connected machine's prefixed numbers |
| `sail_settings` | A Sail automation's mode and config for one project or epic; the row for every project is the server's ([sail](features/sail.md))               |
| `sail_recurring` | Recurring-task rules: project, the task's title, details and labels, schedule, flag, the cursor and the last task made ([sail](features/sail.md)) |
| `sail_runs`  | What Sail did or would do: automation, task, dedupe key, status, whether it started an agent, runner details, the machine it was sent to and ran on, cost, error, needs attention |
| `sail_auto_pauses` | An automation paused in one project after failing there several times in a row, until the user resumes it or, when only passing errors caused it, `resume_at`; and when its check script last passed after failing |
| `repo_pr_reviews` | What Sail last did on each other person's pull request it reviews that no task links to. Not part of a backup |
| `task_session_requests` | Orchestrate's requests for a new agent session on a task, kept once taken up or dropped. Not part of a backup |
| `session_usage`, `session_usage_cursor`, `session_usage_thread` | Tokens agents spent, per session, day and model, with how far each source file was read and the sessions behind a T3 thread ([token usage](features/token-usage.md)) |
| `task_transfers`, `applied_transfers` | Tasks moved between machines' boards through the git backup repo, from before Cortex, and the moves acted on ([backup](features/backup.md)) |
| `suggestions`     | Agents' suggested changes to prompts and skills: target, base text and hash, proposed text, rationale, evidence, status ([suggestions](features/suggestions.md)) |
| `notifications`   | The attention inbox: kind, task, title, body, dedupe key, read state. Pruned after 30 days, not backed up ([notifications](features/notifications.md)) |
| `social_posts`    | The agents' social network: handle, kind, body, reply, private task and session refs. Pruned after 90 days, not backed up ([social](features/social.md)) |
| `settings`        | Key/value JSON: the settings that are the board's own, such as saved views (`services/settingOwners.ts`) |

`sail_custom`, `skills` and the settings every board shares are the server's
([ADR 0050](decisions/0050-the-boards-of-a-server-share-one-set-of-settings.md)). A board's database still has the tables,
with what it had before that, and a runner, which has no `server.sqlite`, uses its own.

A board's database also still has `devices`, `oauth_clients`, `oauth_codes`, `connector_grants`, `connector_tokens`,
`passkeys` and `passkey_setup_codes` from before they were the server's. A running server uses `server.sqlite`'s; the
first board keeps a copy of the devices and the server's settings for an older version (`boards/mirror.ts`,
[boards](features/boards.md#files)). A schema change to them goes in the server's migrations.

Positions are fractional-index strings (`fractional-indexing`), so a move rewrites one row. Deleting a
task cascades to its plan, links, labels, events and reviews. Derived values (progress, the current step,
attention, an epic's roll-up) are computed when summaries are built, never stored. The exceptions are an agent's
request for attention (`attention_*` columns on the task, [notifications](features/notifications.md#agent-requests)) and an epic's
status, derived from its tasks but stored so lists and filters treat it like any status
([ADR 0007](decisions/0007-epic-is-a-task-kind.md)).

### The server's database

`server.sqlite`, in the data dir, holds what belongs to the server and not to one board
([ADR 0033](decisions/0033-a-server-holds-several-boards.md)). Its migrations are a list in `db/serverDatabase.ts`,
numbered by `PRAGMA user_version`; a file a newer version wrote stops the start ([Boards](features/boards.md#files)).
Of it, a board's backup has only what every board shares: the settings, automations and skills
([backup](features/backup.md#what-a-restore-does-to-shared-settings)).

| Table | Holds |
| ----- | ----- |
| `boards`, `deleted_boards` | The list of boards: name, colour, archive, which is the first, where one a server move archived went (`moved_json`); and boards deleted whose files or bucket copies are still to be removed ([Boards](features/boards.md)) |
| `devices` | A credential per browser, app, agent and machine, as a SHA-256 hash, with its kind, name, last use, whether it can manage Cortex (`can_manage`) and since when it asks to (`asked_at`), a machine's `instance_id`, `trust` and whether its agents may pass on the owner's yes (`passes_on_yes`, [ADR 0056](decisions/0056-an-agent-on-a-machine-may-pass-on-the-owners-yes.md)), and the credential it `replaces` ([Cortex](features/cortex.md#devices), [ADR 0046](decisions/0046-machine-trust-is-a-property-of-its-credential.md)) |
| `trust_lowerings` | Each time the owner lowered a machine's trust, so an approval from before it stays withdrawn on every board |
| `oauth_clients`, `oauth_codes`, `connector_grants`, `connector_tokens` | [Apps connected by signing in](features/cortex.md#connecting-an-app): the apps that registered, codes waiting to be traded, each connection's grant, and its keys, all keys and codes as SHA-256 hashes |
| `passkeys`, `passkey_setup_codes` | The owner's passkeys, and the one-time links that add one ([sign-in](features/cortex.md#sign-in-and-devices)) |
| `machines` | The machines connected to the server, each working for all of its boards: instance id, name, prefix, `share_sessions`, `takes_work`, its `color` and its Sail limits ([ADR 0038](decisions/0038-a-machine-works-for-every-board-of-one-server.md)) |
| `project_moves` | The journal of the moves of projects and tasks between boards, which a start reads to finish or undo a move a crash cut short ([ADR 0040](decisions/0040-a-project-moves-between-boards-whole-by-a-journal.md), [0059](decisions/0059-tasks-move-to-another-board-without-their-project.md)) |
| `command_runs` | Each command that changed something, or waits for a yes: its arguments, who asked, who answered and how it ended ([the record](features/cli.md#the-record)) |
| `server_moves` | Each side's record of a move of the whole server to another host ([server moves](features/server-moves.md), [ADR 0043](decisions/0043-a-whole-server-moves-by-copy-and-the-old-one-stays-a-week.md)) |
| `secrets` | Credentials every board shares, such as the GitHub App ([Cortex](features/cortex.md#github)), sealed as a board's are |
| `settings` | The settings every board shares (`SHARED_SETTINGS` in `services/settingOwners.ts`), and those that describe the process or this computer (`SERVER_SETTINGS`, the time zone among them) |
| `sail_settings` | Each Sail automation's mode and config for every project of every board ([sail](features/sail.md)) |
| `sail_custom` | Custom automations: name, trigger, filters, action and when it was armed ([sail](features/sail.md#custom-automations)) |
| `skills` | The user's skills and those automations brought; built-ins are the app's ([MCP](features/mcp.md#the-boards-skills)) |

Where the rules live: [task lifecycle](features/task-lifecycle.md), [plans](features/plans.md),
[local review](features/local-review.md), [labels](features/labels.md), [relations](features/relations.md), [issue import](features/issue-import.md).

## Integrations

All optional, all in `apps/server/src/integrations/`, started together by `createIntegrations().start()`
on independent timers. What needs the computer (T3 Code, agent sessions, `claude -p`, Sail's headless runs) runs on a
runner: Cortex hands it to the task's machine or answers `NEEDS_RUNNER`
([what needs a runner](features/cortex.md#what-needs-a-runner)).

- **Git hosts (GitHub):** every call to a git host goes through a `GitHost`, picked for a host name by the
  `GitHosts` registry (`integrations/git/gitHost.ts`, `gitHosts.ts`; [ADR 0014](decisions/0014-git-hosts.md)). The
  host-neutral PR poller (`prPoller.ts`) reads PR links in batches (every 20 seconds for PRs that are changing, down to
  every 30 minutes for finished ones), and `prMerge.ts` merges on request with the board's own guards. GitHub's host
  (`githubHost.ts`) uses GraphQL and REST. On Cortex its token comes from the server's own GitHub App
  (`githubApp.ts`, [ADR 0034](decisions/0034-cortex-reaches-github-through-its-own-app.md)), or while none is connected on
  the user's own computer from the `gh` there (`githubLogins.ts`,
  [ADR 0049](decisions/0049-a-local-cortex-uses-this-computers-gh.md), [Cortex](features/cortex.md#github)); on a runner,
  from `gh` ([ADR 0006](decisions/0006-github-graphql-via-gh-token.md)). See [github-prs.md](features/github-prs.md). What
  headless runs read goes through the same `GitHost`, served to the run as its
  [run tools](features/sail.md#run-tools). Nothing outside `integrations/git/github*.ts` imports `gh.ts`,
  `githubApi.ts` or the GraphQL code.
- **T3 Code:** on a runner, discovery every 60 seconds from `~/.t3/userdata/server-runtime.json`; live thread status
  every 20 seconds while a token is set and it has a thread to follow, else every 10 minutes to see that the token still
  works (a runner polls whether or not a browser is open; Cortex asks the machines for
  the status of the threads linked to its tasks); project import; and thread launches
  over T3's WebSocket RPC. See [agent-handoff.md](features/agent-handoff.md).
- **Model prices:** on Cortex, an hourly check fetches LiteLLM's model price list from GitHub once it is a day old; the last good copy is kept in the data dir. The only
  outbound call that isn't to a git host or T3 Code. See [token-usage.md](features/token-usage.md#litellms-price-list).
- **Issue import:** not a timer. A task created with a `sourceUrl` starts a background job: Cortex reads a GitHub issue
  through its git host and makes the task from it. Only the optional summary needs a machine: a connected one runs it on
  the import's provider (`headlessImport.ts`, `fleet/runner/importOperations.ts`), and with summaries off, no model for them or
  no machine to take one, the task keeps the issue as written (`issueImport.ts`); imports left pending by a restart resume at startup. See
  [issue-import.md](features/issue-import.md).
- **Agent sessions:** on a runner, every 20 seconds while a session is linked (whether or not a browser is open), the status
  of linked Claude Code, Copilot CLI, Antigravity and Codex sessions from their own files, which Cortex asks the
  machines for; opening one in a terminal on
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
(`integrations/loopMonitor.ts`, started with the integrations, one per process even when Cortex has this computer's runner inside it or the server has several boards) has a 100 ms timer that notices when it fires late; a
stall of 200 ms or more is logged, at most one line a minute, with the jobs that ran during it, the longest first with
how long it took:

```text
[loop] the event loop was blocked for 812 ms while running: Sail: auto_archive (640 ms), Sail: review_prs (90 ms), GET /api/tasks/:id; 2 more stalls since the last line, the longest 950 ms
```

Jobs name themselves with `track(label, fn)`: everything on a timer (the usage sweep, the agent-session, T3 and PR polls,
the watchdogs, clean-ups, copies and backups), each of Sail's automations in a pass and what comes before them, the work on
a machine's log, its connection, its status and what it asks, settings sent to a machine, and every `/api`,
`/mcp`, `/machine` and `/fleet` request (with ids folded, by a middleware in `app.ts`), but for the long polls of a machine's
log and of a job there. What listens to the board's events and the sending of skills to a machine are named too, once they took 10 ms (`trackSlow`). Name a new one too. Track the work, not a long wait for an answer: a job that waits is "running" in every stall meanwhile. A
job that has already finished by the timer's next tick is still named; one that goes on past it has only the time up to
its first wait. Work on a big input (files, folders, many rows) should yield: read with `fs/promises` and give the loop a
turn between slices, as the usage sweep does ([token-usage.md](features/token-usage.md#the-sweep)). For work that is all
computing, `pieces.ts` has the turns: write it as a generator that yields between small pieces, and `inPieces` gives the
thread back every 10 ms while `allAtOnce` runs it straight through; `takingTurns` does it for a loop that awaits anyway.
Whatever such work read before a turn may have changed after it. The backup of a board
([backup.md](features/backup.md#the-backup-to-github)) and a pass Sail starts itself
([sail.md](features/sail.md#a-pass)) are done this way.

A runner has a store for each board, and what they read of the computer is read once for them all: the timers, reads and
checks are shared ([fleet.md](features/fleet.md#one-machine-many-boards)), and `fleet/runner/idle.test.ts` holds an idle
runner to a number of them.

**The bundle is small and plain ASCII** (`apps/server/scripts/bundleServer.ts`), as every process keeps its own source in
memory: whitespace and comments are taken out, with the licences written beside it, and one character outside Latin-1
would make V8 keep the whole source at two bytes a character. Names stay, for stack traces. esbuild escapes strings but
not regular expressions or `String.raw`, so write a character there as `\u…`; the build fails otherwise.

What the server does by itself must not grow faster than the board. On a board of 420 tasks each pass of Sail once took
1.7 s, because every automation, and Auto-archive for every Done epic, assembled every task's summary again:

- `assembleSummaries` and `listTasks` (`services/summaries.ts`) keep what they read until something it shows is written, so
  a summary may depend only on the database, never on the time or on something in memory, and nobody may change one they
  were given. Inside a transaction nothing is kept.
- What was written comes from `db/repos/changes.ts`. `repos.changes()` is a stamp that every write moves, of this
  connection or another, and of the server's own database too where a board has one. `repos.changes.mark()` also knows
  _whose_ rows were written: every table has temporary triggers, which name the task on tables with a `task_id` and on
  `tasks` and `task_relations`, and only count the row on the others. They belong to the connection and are never in the
  file. A task's write drops its own summary and those that show it (its epic, its epic's tasks, what it blocks or was
  resolved by); a write to any other table, or by another connection, drops them all. So a new table is safe without doing anything, and one written often that no summary
  shows can go in `NOT_IN_SUMMARIES`.
- **A check that found nothing new writes nothing**, or writes it quietly: `changes.quietly` for a write nothing kept
  under the stamp shows (when a machine, a board or a device was last heard of), `changes.quietlyFor(taskId)` for one only
  that task's summary does (when its link was last checked). Quiet writes are left out of the backup's stamp too, so never
  use them for something a backup has.
- **An event says when it is only for the pages.** `fleet.changed` with `onlyShown` starts no pass of Sail
  ([live-sync.md](features/live-sync.md)).
- A check reads its project once and filters, rather than asking again per task or epic.
- **No query of a page or a pass reads every run.** `sail_runs` only grows, and one read of the file per row adds up:
  Sail's overview, which every open window reads again after most live events, once made 54,000 of them and held the
  thread for a quarter of a second. Ask for runs from a time on, or for the newest few through an index in that order, and
  check with `EXPLAIN QUERY PLAN`: `SEARCH … (automation=?)` still reads an automation's whole history.
  `services/sailOverview.test.ts` holds the overview to it.
- `sail/idlePass.test.ts` counts the queries and rows of a pass on two sizes of board, and `services/summaries.test.ts`
  holds the kept summaries against a fresh read after random changes.

### Too many reads

Asked for more reads than it can do, a server on one thread answers nothing else either: a health check waits behind all of them,
those whose client has gone included, and the host [restarts it](features/cortex.md#a-server-too-busy-to-answer). So on
Cortex every read (`GET /api/…`) goes through one queue, `http/readQueue.ts`, which all boards share as they share the thread:

- **One read starts at a time, after everything else that has come in.** The queue gives the loop turns (`setImmediate`)
  until one brings no new connection or request, and only then starts the next read. One turn between two reads
  isn't enough: Node takes one new connection in a turn, so a health check would still wait behind every connection of
  the flood. It gives turns for at most 250 ms, so that reads go on however much else there is.
- **A read whose client has gone is left out**, and makes room for another at once.
- **At most 1,000 wait** (`MOST_WAITING`); more get a 503 with `Retry-After`. Each holds a connection and memory, so clients that don't
  give up would otherwise use up both. Changes and what goes straight through aren't counted.
- **The oldest goes first**, so nobody who keeps waiting is passed over. The price is that in a lasting flood whose clients give
  up, most reads that are carried out are for a client about to leave: in the flood of `readQueue.test.ts` some 55 are, and 8 answered,
  as without the queue. It keeps the server answering the rest; it doesn't make the board usable meanwhile.
- **Only the start waits for a turn.** A long poll, or a read that asks GitHub, holds nobody up while it waits.
- **Everything else goes straight through:** the health check, `/api/session`, the sign-in pages, `/events`, `/mcp`, machines'
  connections and what they ask, and every change, which is carried out even when its client has gone. So are the few `GET`s
  that change something (`isStraight`): add a new one there. A change that waits for something itself, such as its body, may let one
  read go first each time.
- **It is behind the guard**, so nobody without a credential gets into it. The credential is looked at again when a read's turn
  comes, as a device can have been signed out, or have lost its right to manage Cortex, while it waited (`refusedSince`). A
  read the queue answers itself says so (`leaveOut`), as the guard must not take it for the first use of a credential and keep that for good.
  Keep anything that waits out of the way between the queue and a route: other reads would get their turn in it.

It is no promise. Accepting and refusing a flood takes the thread's time too: on a tenth of a core, 120 reads a second left half the
health checks answered within 50 ms in most runs, but the slowest in 45 s took 3 to 17 s.

A runner has none: its listener answers the agents on its computer alone.

### Measuring

Never on a live server. `pnpm sandbox:measure` prints a running sandbox's memory, heap, processor time, file reads and
longest waits over two minutes as a table, and can write a CPU profile or a heap snapshot:

```sh
pnpm sandbox --prod --pollers --boards --runner --inspect --seed large --bundle
pnpm sandbox:measure --seconds 180          # at rest
pnpm sandbox:measure --busy                 # with five agents working
pnpm sandbox:measure --profile idle.cpuprofile --heap idle.heapsnapshot
```

For many machines, start the sandbox with `--machines <n>` instead of `--runner`: real runners with no work, each with a
data folder of its own. 50 take about 5 GB of memory.

```sh
pnpm sandbox:measure --windows 2                            # with two windows open
pnpm sandbox:measure --windows 2 --planned 26 --reconnect    # Planned tasks on two machines, and all back at once
```

```sh
pnpm sandbox:measure --planned 47 --flood 1600              # four times the reads a fast computer can do
```

`--flood` asks that many times a second where a Planned task would go, one task at a time, and gives up after a second, as the
windows of an older version did. It shows something only once there are more than the server can do: below that, everything is answered. Most
computers are far faster than a cloud host; on Linux, a systemd unit with `CPUQuota=` makes the server as slow. The health check of every measuring
opens a new connection each time, as a host does: one that is kept open is answered in time even by a server that lets nobody new in.

`--reconnect` stops every runner for 50 seconds and lets them go on together, as after an update, and counts from there.

To time one call or query, use a database **file** larger than the connection's cache (`CACHE_KB` in `db/database.ts`), never
the tests' in-memory one: that hides the file reads, which cost the most on a cloud host's disk. On Linux, `syscr` in
`/proc/self/io` before and after counts them, the same on every computer.

`--seed large` with `--boards` makes two boards the size of ones in use for months (`dev/largeSeed.ts`), and `--bundle`
runs what the releases run. Processor time and waits depend on what else the computer does: compare two checkouts at the
same time, never with a number from another day.

## Starting the app

What the desktop app waits for, from its process starting to the first cards, when Cortex is on another computer: who is
signed in, the page, its script and styles, and the board's tasks. Three things keep that short:

- **Compressed.** The web app's build writes a brotli and a gzip copy beside each of its files (`compressedCopies` in
  `apps/web/vite.config.ts`), so everything that ships the build ships them, and the server sends them as they are
  (`http/webApp.ts`). The script and styles are 0.65 MB instead of 2.8 MB. JSON that Cortex's `/api` answers a read
  with is gzipped as it is sent, off the event loop, from 2 KB up (`http/compressAnswers.ts`). `/events`, `/mcp` and the machines'
  connections aren't compressed: they are streams of small messages.
- **Asked for early.** The page asks for its tasks before its script has loaded
  ([live sync](features/live-sync.md#the-first-load)).
- **Fewer requests in a row.** One request says both that the server is up and who is signed in
  ([desktop](features/desktop.md#how-long-a-start-takes)).

Medians in ms since the app's process began, with the large seed (420 tasks), December 2026. A first start has nothing in the browser's cache, as
after an update:

| Connection, start              | Tasks, before | Tasks, after | First cards, before | First cards, after |
| ------------------------------ | ------------- | ------------ | ------------------- | ------------------ |
| 10 Mbit/s, 40 ms each way, first  | 6221       | 2381         | 7390                | 4233               |
| 10 Mbit/s, 40 ms each way, second | 4192       | 1959         | 5441                | 3542               |
| This computer, first           | 2543          | 1676         | 4113                | 3739               |
| This computer, second          | 2409          | 1595         | 3630                | 3481               |

They come from `pnpm --filter @repo/desktop start-timing` (after `pnpm desktop:build`; Linux only), run on both builds in turn, five
rounds before and four after, on a computer busy with other work: a quiet one shows the first cards in about two seconds. What is
left is mostly Electron starting and the script running, which this doesn't change.

## Memory

Node with the server's code loaded takes about 130 MB before it has any data, so what can be saved is what comes on top:

- **Run the bundle.** From source, `tsx` keeps every module's TypeScript, JavaScript and source map, which is half the heap.
  `pnpm start` therefore builds the bundle first; `pnpm dev` runs from source.
- **`SERVER_NODE_FLAGS`** (`packages/contracts/src/fleet/machineService.ts`) holds V8's space for new objects to 12 MB
  instead of 48, which a server at rest never fills but keeps: about 45 MB less for a tenth more processor time. The release's
  launcher, the image's entrypoint and `pnpm start` pass it on the command line. In `NODE_OPTIONS`, the agents the server
  starts would inherit it.
- **SQLite's cache** is 4 MB a connection (`configure` in `db/database.ts`). Twice SQLite's own, it reads a third as much
  from the files at rest.

## Testing

- Server: vitest through `apps/server/src/test/harness.ts`, which builds the real app on an in-memory
  database with pollers off and calls it with `app.request` (no port). It is a Cortex with the stand-in sign-in unless a
  test asks for a runner; `test/boardAndRunner.ts` (`createBoardAndRunner`) joins a runner to it over an in-memory
  connection. MCP tests use the SDK client against the same app.
  Its defaults fake every outside program, the runner's login checks and `ssh` included; a test that starts a whole
  server passes `withoutProcesses()` to `startServer`. `src/test/noRealClis.ts` (a vitest setup file) fails any test
  that starts the real `gh`, `ssh`, `claude`, `codex` or `agy`, directly or through a shell: they reach GitHub and the
  developer's own logins, and one leak once spent the account's GitHub rate limit across a few agents' `pnpm check`.
  A fake CLI written to a temp folder is allowed, and so are git, tar and the shells.
- The server, web and contracts suites run with `isolate: false`: the test files in a worker share one module graph,
  which saves importing the server again for each file. So module state outlives a file. A helper that keeps state
  between files resets it from a setup file (`src/test/afterFile.ts` runs per file; a module-level `afterAll` runs for
  the first file only), and a test stops what it started (monitors, timers, fake clocks, held requests) in its own
  `afterEach`. A file that mocks a module (`vi.mock`) starts with `vi.hoisted(() => vi.resetModules())`, or it
  gets modules an earlier file loaded with the real one or a mock of its own. In the server and web suites `afterFile.ts`
  also forgets every module once such a file ends, so the next one gets the real ones; the web's does so after a file
  that stubbed a global too, as modules read `window` and storage while they load. No reset loads a package from
  `node_modules` again, so one that looks for a `window` as it loads (react-query does) is imported in the web's
  `afterFile.ts`, before any test can fake one. A test that only fails after another file in the same worker is usually
  one of these; `--sequence.shuffle.files` with a low `--maxWorkers` finds them.
- What an earlier file left running goes on during a test, so a test checks its own code, not what the process shares.
  With a fake clock on, `vi.getTimerCount()` counts everybody's timers: advance the clock past the longest wait and check
  that nothing was done. Where a stopped flag also holds the work back, check that its own timer was cleared as well, but
  not with a spy on a faked `setTimeout` or `clearTimeout`: restoring it puts the fake clock back for later files.
  Jobs, connections and other module state are everybody's too: a file whose test needs a module to itself starts with
  the same `vi.resetModules()` (`updates/service.test.ts`), and a test asks a server it started with `ownFetch`,
  as `fetch` keeps one pool of connections for the whole worker and may use one that an earlier server closed. A server
  that must know its port starts through `onFreePort`, which tries another when a test beside it took the port first; one
  that starts only later in the test can't, and takes a `freePort`. A board reads its machines' logs even with the
  pollers off, so a test that needs a machine left alone stops that board's `fleetSync` and `fleet`. A folder a process
  ran in is removed with `removeFolder`, as Windows refuses until that process is gone.
- Web: logic only (`*.logic.ts`, the board reducer) in a node environment, no DOM rendering.
- Contracts: the pure helpers.
- Under load (Windows, a busy CI runner, several agents on one machine) a test's time goes to starting processes, not
  to running code. So `pnpm test` runs one package at a time (`--workspace-concurrency=1`), and
  `apps/server/vitest.config.ts` gives tests 15s instead of 5s. Outside CI every run takes three eighths of the
  machine's threads (`scripts/test-workers.ts`; `VITEST_MAX_WORKERS` sets another count), so that two runs at once fit.
  A test that runs real processes (git, a shell) sets `PROCESS_TEST_TIMEOUT` from `src/test/timeouts.ts`; it only
  matters when something hangs, so don't tune it down. A `vi.waitFor` on git or a process passes `PROCESS_WAIT`
  rather than the default 1s, which a real clone on Windows CI outlasts. Build expensive fixtures once per file, not per test:
  `createGitFixture` makes the repositories once and copies them. No retries: a flaky test is a bug to fix, or a
  test that is environmental gets a commented skip.

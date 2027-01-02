# apps/server

Hono on Node 24 with `node:sqlite`: REST (`/api`), SSE (`/events`), MCP (`/mcp`) and the GitHub, T3 Code
and review integrations. How it fits together: [docs/architecture.md](../../docs/architecture.md).

## Where things go

- `services/*` holds all business logic. REST routes (`http/routes`), commands and the MCP tools made
  from them (`commands/actions`) and pollers (`integrations`) stay thin: parse, call a service, format
  ([ADR 0001](../../docs/decisions/0001-service-layer.md)).
- Board data SQL lives in `db/repos/*` (thin and typed, no ORM); migrations and transactions are in
  `db/database.ts`.
- `integrations/*` talks to the outside world (`gh`, T3 Code, `claude -p`). Inject process and network
  calls so tests can fake them (see `test/fakeT3Socket.ts`).
- A feature that spans layers and has its own lifecycle (a move, a board's runtime, Fleet) gets a top-level folder;
  its business logic is still a service's, and its routes and tools stay in `http/` and `mcp/`.

### The folders of `src/`

| Folder                                        | What is in it                                                                                                                                                                                                                                                                                                                                                               |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `services/`                                   | Business logic, one service per area; `access/` is sign-in, devices and secrets, `machines/` the machines' records, `backup/` backups                                                                                                                                                                                                                                       |
| `db/`                                         | `database.ts` (transactions, migrations), `repos/` (each table's SQL), `migrations/`                                                                                                                                                                                                                                                                                        |
| `http/`                                       | The Hono app's routes (`routes/`), the two guards, and the server's own pages (`pages.ts`)                                                                                                                                                                                                                                                                                  |
| `commands/`                                   | The commands of the command line and the MCP tools made from them: rights, the owner's yes, the record, and an action for each ([cli.md](../../docs/features/cli.md))                                                                                                                                                                                                       |
| `mcp/`                                        | The MCP server, what makes its tools of the commands, and their text                                                                                                                                                                                                                                                                                                        |
| `integrations/`                               | The outside world: `git/` (gh, GitHub, PR polling and merges), `t3/`, `agents/` (headless drivers, providers, sessions), `acp/`, `usage/`, `backup/`, `bucket/`, `signIn/` (sign-in providers, the Tailscale serve socket); `index.ts` wires them all                                                                                                                       |
| `fleet/`                                      | Machines ([fleet.md](../../docs/features/fleet.md)): `cortex/` is Cortex's side (the connections, the client, sync, sending work), `runner/` a runner's (its connection out, jobs, operations, its per-board stores and call routing), `shared/` what both ends use. Tests of a Cortex and a runner together are in `fleet/` itself. Nothing in `runner/` imports `cortex/` |
| `sail/`                                       | Sail's engine, its automations (`automations/`), its agent actions (`actions.ts`) and room counts (`capacity.ts`)                                                                                                                                                                                                                                                           |
| `boards/`                                     | The boards of a server and their runtimes: the host, each board's store, machines shared between boards ([boards.md](../../docs/features/boards.md))                                                                                                                                                                                                                        |
| `serverMoves/`, `projectMoves/`, `oldBoards/` | The three moves: the whole server to another host ([server-moves.md](../../docs/features/server-moves.md)), a project or tasks to another board ([project-moves.md](../../docs/features/project-moves.md)), and bringing the old board server's boards in ([board-moves.md](../../docs/features/board-moves.md))                                                            |
| `cortexBackup/`                               | The backup of every board to one GitHub repository, restoring from it and bringing boards back ([backup.md](../../docs/features/backup.md)); git and the keys are in `integrations/backup/`, a board's dump in `services/backup/`                                                                                                                                           |
| `updates/`                                    | Cortex updating itself, as a service or from the image, and coming back when the new version doesn't start ([cortex.md](../../docs/features/cortex.md#cortex-updating-itself))                                                                                                                                                                                              |
| `osService/`                                  | The OS background service that runs this computer's Cortex or runner (systemd, launchd, Windows)                                                                                                                                                                                                                                                                            |
| `cli/`                                        | The command-line entry points: `connect`, `sign-in` and `share-sessions`, which `main.ts` dispatches to, and `backup`, a script of its own (`pnpm backup`); `oldBoards/cli.ts` and `osService/cli.ts` are their features' own                                                                                                                                               |
| `dev/`                                        | Seed data for the sandbox and demos                                                                                                                                                                                                                                                                                                                                         |
| `test/`                                       | The harness and fakes tests share                                                                                                                                                                                                                                                                                                                                           |

The root holds the boot path (`main.ts`, `run.ts`, `server.ts`, `app.ts`, `context.ts`, `config.ts`) and small
modules everything uses (`errors.ts`, `bus.ts`, `sse.ts`, `logging.ts`, `privateFile.ts`, `durableFile.ts` for files a power cut may
not lose, `dataFolder.ts` for the lock a server has on its data folder, `releaseInstall.ts` for putting a release in place, `endProcess.ts` for ending the process (never `process.exit` in a
running server: a stuck read holds it up), and `pieces.ts` for work too long to do in one go).

## Rules

- Every mutation runs inside `core.write(fx => …)` (`services/core.ts`). That gives one transaction, a
  `logbook_entries` row for each `fx.log`, and `BoardEvent`s published after COMMIT. Mark what changed with
  `fx.task` / `fx.project` / `fx.detail` so open browsers update.
- Everything runs on one thread: nothing may hold it for 200 ms on a large board, and what runs by itself writes nothing when
  it found nothing new ([architecture](../../docs/architecture.md#event-loop-stalls)).
- Services throw `AppError` codes from `errors.ts` (`NOT_FOUND`, `VALIDATION`, `CONFLICT`,
  `PLAN_REQUIRED`, `NEEDS_RUNNER`, `NEEDS_APPROVAL`, `INTERNAL`). Routes and tools map them; don't build error responses by hand.
- Schema changes are new numbered files in `db/migrations/`. Never edit a shipped migration.
- The server is Cortex (`config.role` `cortex`), on this computer or in the cloud, or a runner (`runner`), which
  serves no web app ([architecture](../../docs/architecture.md#processes-and-ports)). Both bind `127.0.0.1` unless the
  user opts in to `private` (or `public`, Cortex only, behind a proxy).
- Cortex has the guard `http/publicGuard.ts`, where every path needs a credential unless its list names it
  ([ADR 0026](../../docs/decisions/0026-cortex-sign-in-and-devices.md)). With `local` sign-in a caller on this computer
  needs none and is the owner, under the localhost guard's Host, Origin and peer checks
  ([ADR 0041](../../docs/decisions/0041-cortex-is-the-only-server-and-every-computer-is-a-runner.md)). Who is asking
  is `deviceOf(c)`; what only the owner may do goes behind `ownerOnly`, or in `OWNERS_WRITES` when it decides what a
  task is started with; what only a device that can manage Cortex may do is sorted in `http/managePaths.ts`
  ([ADR 0051](../../docs/decisions/0051-one-permission-says-which-devices-manage-cortex.md)); and a connection that outlives its request asks `services.devices.active` again before it sends.
- A runner has the localhost guard, `http/guard.ts`, which is how the agents on its machine reach it. Keep its
  Host/Origin/peer checks intact ([ADR 0003](../../docs/decisions/0003-localhost-guard.md)).
- Machines reach Cortex at two paths: `/fleet/join`, where one swaps a short code for a `runner` device's credential
  ([ADR 0031](../../docs/decisions/0031-a-machine-joins-with-a-short-code.md)), and `GET /fleet/connect`, where it
  opens its connection with that credential ([ADR 0027](../../docs/decisions/0027-runners-connect-outward.md)). A
  runner's credential opens nothing else of the board but `GET /api/session`, which says who it is, and the files its agents' commands send and
  get (`isRunnerPath`, `isCommandFilePath`; [files](../../docs/features/cli.md#files)).
  Cortex's calls go back through that connection into the runner's own app, so a new Fleet call needs nothing for it.
  What a machine asks over it is `ask` frames
  ([ADR 0042](../../docs/decisions/0042-runners-pass-every-call-through-to-cortex.md)): its agents' MCP calls passed
  through (`callTool`), which board such a call is for and which boards there are (`chooseBoard` and `boards`, the server's own to answer, in
  `boards/boardMachines.ts`), and a task's image, a task found by its number, a start's last check, a task's links and a run's
  tools (`attachment`, `findTask`, `startCheck`, `taskLinks`, `callRunTool`, `findRunPr`), and its agents' commands (`runCommand`, `followCommand`). Answer one only through
  `fleetSync.ask` (`answer` in `fleet/cortex/sync.ts`), for a board that lists the machine, never by acting on what
  the frame says itself.
- The runner's side is its machine API, `/fleet/*`, with its descriptor and update routes kept under `/machine/*`, so
  two versions can still tell each other to update ([ADR 0024](../../docs/decisions/0024-sail-fleet-logbook.md)). Its
  listener answers only the descriptor; every other call comes over the connection the runner opened, which is the
  credential (`machinePairingOf(c)` says which board sent it). Register its routes in `http/routes/fleetApi.ts`.
  Its code is `fleet/runner/`. Cortex's side is `fleet/cortex/`: talk to a connected machine through
  `integrations.fleet.request`, which refuses a machine that isn't connected.
- Cortex has no folders, terminals or agents ([Cortex](../../docs/features/cortex.md)), and `project.workspaceRoot`
  is null. Code that uses the user's computer answers `needsRunner(…)` there and runs on a runner: a new method of
  `Integrations` says where it stands in `CLOUD_STANDS` (`integrations/cortex.ts`), a new way to start a process is
  refused in `withoutComputer`, and a service or route that does it otherwise refuses by itself.
- Cortex itself runs `gh` on the user's own computer, and reaches GitHub with it while no GitHub App is connected
  ([ADR 0049](../../docs/decisions/0049-a-local-cortex-uses-this-computers-gh.md)). Go through the `GitHost`, and ask
  `githubLogins.inUse()` at each call for whatever depends on whose login it is; never read it once at start.
- On Cortex nothing starts on a task its owner hasn't approved (with `local` sign-in, an agent on this computer is the owner)
  ([Approval](../../docs/features/cortex.md#approval)). A new way to start an agent on a task calls
  `services.approvals.start` first; one of Sail's checks
  `isUnapproved(task)` (not `needsApproval`, which is what to show and follows the status). Code that changes tasks for somebody other
  than the request it runs in says who with `asRequester`.
- Work that belongs to no task is decided by Cortex, run by run, and sent to a machine as a job
  ([ADR 0044](../../docs/decisions/0044-cortex-decides-every-run-of-work-without-a-task.md)). Ask `workMachine` /
  `taskWorkMachine` (`fleet/cortex/workWait.ts`) where a run goes, `services.workPlaces` what was chosen, never
  `project.runOn`, and settle a run's machine as it is recorded (`sentTo`). An automation is switched on for anyone but the
  signed-in owner only through `services.automationRequests`.
- Print a task's number with `taskLabel`, never `#${task.number}`: a task a machine numbered while the board couldn't
  be reached keeps a prefixed number like `#E7`
  ([numbering](../../docs/features/task-lifecycle.md#numbering)).
- A command is an entry in `packages/contracts/src/commands/` and an action in `commands/actions/`, reached only through
  `createCommands`, which holds it to its `right`. An action never does more than its entry says, and one that gives a key or a code leaves it out in `kept`. A new command that always asks
  goes in the table of `fleet/commandRights.test.ts` too
  ([ADR 0061](../../docs/decisions/0061-one-list-of-commands-and-a-yes-on-the-board.md)).
- MCP results are plain text, never `structuredContent`; only `get_task_image` adds an image block after its text. Tool descriptions are written for agents; read
  [docs/features/mcp.md](../../docs/features/mcp.md) before adding or changing a tool, and update
  `skills/aboard/` when the workflow changes (then `pnpm skill:embed`, which the installed copies sync from).
- `dev` runs through `tsx watch`, because some code uses syntax Node's type stripping can't run (parameter properties);
  `start` runs the bundle its `prestart` makes ([why](../../docs/architecture.md#memory)). `dev` must not use `node --watch`: on NTFS it restarts when a
  file is merely read, which kills Sail runs. `scripts/dev.ts` starts `tsx watch` with stdin ignored:
  under `concurrently` on Windows, an inherited idle stdin pipe hangs the server before it listens.
  `scripts/bundle.ts` builds `dist/server.mjs` for the desktop app, and with `--tarballs` the headless server
  release for remote machines (`scripts/tarball.ts`, [Fleet](../../docs/features/fleet.md)).
- `main.ts` starts Cortex signing in as in the cloud; `--cortex` starts this computer's Cortex (`local` sign-in, its
  runner inside it), which is what `dev` and `start` run; `--runner` starts a runner alone. `/api/health` reports the
  role. Code that only one role should run checks `config.role`.

## Tests

- vitest, files next to the code (`*.test.ts`). When to add one: [Writing tests](../../docs/features/checks.md#writing-tests).
- Outside CI a run takes three eighths of the machine's threads (6 of 16), so that two agents' runs at once
  fit; every package's config, and the root one that `pnpm check` uses, asks `scripts/test-workers.ts`. For a run with the machine to itself,
  `VITEST_MAX_WORKERS=<n>` sets the count.
- Go through `src/test/harness.ts`: it builds the real app on an in-memory database with pollers off,
  calls it with `app.request` (no port) and collects published events.
- MCP tests use the SDK client against the same app (`mcp/mcp.test.ts`).
- No network: fake `gh`, T3 and the CLI. The harness's defaults do (runner logins and `ssh` included), and
  `src/test/noRealClis.ts` fails a test that starts the real `gh`, `ssh`, `claude`, `codex` or `agy`, even when the code
  swallows the error. A fake CLI in a temp folder is fine; a test that starts a whole server passes
  `withoutProcesses()` from the harness to `startServer`.

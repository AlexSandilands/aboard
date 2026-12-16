# apps/server

Hono on Node 24 with `node:sqlite`: REST (`/api`), SSE (`/events`), MCP (`/mcp`) and the GitHub, T3 Code
and review integrations. How it fits together: [docs/architecture.md](../../docs/architecture.md).

## Where things go

- `services/*` holds all business logic. REST routes (`http/routes`), MCP tools (`mcp/tools`) and
  pollers (`integrations`) stay thin: parse, call a service, format
  ([ADR 0001](../../docs/decisions/0001-service-layer.md)).
- Board data SQL lives in `db/repos/*` (thin and typed, no ORM); migrations and transactions are in
  `db/database.ts`.
- `integrations/*` talks to the outside world (`gh`, T3 Code, `claude -p`). Inject process and network
  calls so tests can fake them (see `test/fakeT3Socket.ts`).

## Rules

- Every mutation runs inside `core.write(fx => …)` (`services/core.ts`). That gives one transaction, a
  `logbook_entries` row for each `fx.log`, and `BoardEvent`s published after COMMIT. Mark what changed with
  `fx.task` / `fx.project` / `fx.detail` so open browsers update.
- Services throw `AppError` codes from `errors.ts` (`NOT_FOUND`, `VALIDATION`, `CONFLICT`,
  `PLAN_REQUIRED`, `NEEDS_RUNNER`, `NEEDS_APPROVAL`, `INTERNAL`). Routes and tools map them; don't build error responses by hand.
- Schema changes are new numbered files in `db/migrations/`. Never edit a shipped migration.
- The server binds `127.0.0.1` unless the user opts in to `private`. Keep the Host/Origin guard in `http/guard.ts` intact
  ([ADR 0003](../../docs/decisions/0003-localhost-guard.md)). A cloud server has a guard of its own instead,
  `http/publicGuard.ts`, where every path needs a credential unless its list names it
  ([ADR 0026](../../docs/decisions/0026-cortex-sign-in-and-devices.md)). Who is asking is `deviceOf(c)`; what only the
  owner may do goes behind `ownerOnly`, or in `OWNERS_WRITES` when it decides what a task is started with; and a connection that outlives its request asks `services.devices.active`
  again before it sends.
- A board answers other computers two paths: `GET /fleet/connect`, where a machine opens its connection with a `runner`
  device's credential ([ADR 0027](../../docs/decisions/0027-runners-connect-outward.md)), and `/fleet/join`, where it swaps a
  short code for one ([ADR 0031](../../docs/decisions/0031-a-machine-joins-with-a-short-code.md)). The board's calls go back
  through it into the runner's own app, so a new Fleet call needs nothing for it. The only thing a machine asks over it
  is a Cortex's `ask` frames ([ADR 0042](../../docs/decisions/0042-runners-pass-every-call-through-to-cortex.md)): answer
  one only through `fleetSync.ask`, for a board that lists the machine, never by acting on what the frame says itself.
- The other exception is a runner's machine API, `/fleet/*`, which a board on another machine calls with a paired
  token ([ADR 0015](../../docs/decisions/0015-machine-api-auth.md)). Its descriptor, pairing and update routes stay
  under `/machine/*`, so two versions can still tell each other to update
  ([ADR 0024](../../docs/decisions/0024-sail-fleet-logbook.md)). Register its routes in `http/routes/fleetApi.ts`
  and let the guard check the token (`machinePairingOf(c)`). Only `integrations/fleetClient.ts` sends a machine
  token anywhere, and nothing returns `machine-tokens.json` through the API. The board's side is
  `integrations/fleet/`: talk to a connected machine through `integrations.fleet.request`, which uses the
  route that works and refuses a machine that isn't connected.
- In the cortex role ([Cortex](../../docs/features/cortex.md)) the server has no folders, terminals or agents, and
  `project.workspaceRoot` is null. Code that uses the user's computer answers `needsRunner(…)` there: a new method of
  `Integrations` says where it stands in `CLOUD_STANDS` (`integrations/cortex.ts`), a new way to start a process is
  refused in `withoutComputer`, and a service or route that does it otherwise refuses by itself.
- On a cloud board nothing starts on a task its owner hasn't approved
  ([Approval](../../docs/features/cortex.md#approval)). A new way to start an agent on a task calls
  `services.approvals.start` first; one of Sail's checks
  `isUnapproved(task)` (not `needsApproval`, which is what to show and follows the status). Code that changes tasks for somebody other
  than the request it runs in says who with `asRequester`.
- Work that belongs to no task is decided on a cloud board by the server, run by run, and sent to a machine as a job
  ([ADR 0044](../../docs/decisions/0044-cortex-decides-every-run-of-work-without-a-task.md)). Ask `workMachine` /
  `taskWorkMachine` (`integrations/fleet/workWait.ts`) where a run goes, `services.workPlaces` what was chosen, never
  `project.runOn`, and settle a run's machine as it is recorded (`sentTo`). An automation is switched on for anyone but the
  signed-in owner only through `services.automationRequests`.
- A task a connected machine holds is changed on that machine. Change tasks only through the service methods (they
  are wrapped in `services/heldEdits.ts`, which queues the edit for the machine); a new method that changes a task
  needs a route there, or its change is overwritten by the machine's next log entry. Print a task's number with
  `taskLabel`, never `#${task.number}`: a machine numbers its own tasks `#E7`
  ([Fleet](../../docs/features/fleet.md#held-tasks)).
- MCP results are plain text. Tool descriptions are written for agents; read
  [docs/features/mcp.md](../../docs/features/mcp.md) before adding or changing a tool, and update
  `skills/aboard/` when the workflow changes (then `pnpm skill:embed`, which the installed copies sync from).
- `dev` and `start` run through `tsx` (`tsx watch`, `node --import tsx`), because some code uses syntax Node's type
  stripping can't run (parameter properties). `dev` must not use `node --watch`: on NTFS it restarts when a
  file is merely read, which kills Sail runs. `scripts/dev.ts` starts `tsx watch` with stdin ignored:
  under `concurrently` on Windows, an inherited idle stdin pipe hangs the server before it listens.
  `scripts/bundle.ts` builds `dist/server.mjs` for the desktop app, and with `--tarballs` the headless server
  release for remote machines (`scripts/tarball.ts`, [Fleet](../../docs/features/fleet.md)).
- `--runner` starts the runner role, which serves no web app; `/api/health` reports the role, and `pair` makes its
  pairing codes. Code that only a
  board should run checks `config.role`.

## Tests

- vitest, files next to the code (`*.test.ts`).
- Go through `src/test/harness.ts`: it builds the real app on an in-memory database with pollers off,
  calls it with `app.request` (no port) and collects published events.
- MCP tests use the SDK client against the same app (`mcp/mcp.test.ts`).
- No network: fake `gh`, T3 and the CLI. The harness's defaults do (runner logins and `ssh` included), and
  `src/test/noRealClis.ts` fails a test that starts the real `gh`, `ssh`, `claude`, `codex` or `agy`, even when the code
  swallows the error. A fake CLI in a temp folder is fine; a test that starts a whole server passes
  `withoutProcesses()` from the harness to `startServer`.

# Plan limits

Board tasks: #254, and #E12 for each machine's on Cortex.

How much of each subscription's quota is left: Claude Code's 5-hour and weekly windows, Codex's, and Antigravity's for
each model group. Each machine reads them from each provider's own CLI there, under the user's own login, through what
the CLI documents for its own clients. Cortex, which has no CLIs, asks each connected machine and keeps what it last
said ([Each machine's report](#each-machines-report)); the Stats page's Plan limits section shows them per machine.

> [!IMPORTANT]
> Only documented interfaces are used: `agy usage --json`, Codex's app-server `account/rateLimits/read` and Claude Code's
> `get_usage` control request. The board never reads a login's token, never calls a provider's quota endpoint itself
> and never decodes a CLI's private files.

## How it works

A machine reads its CLIs with `integrations/agents/providerLimits.ts`, which answers `ProviderLimitsResponse`
(`packages/contracts/src/providers/providerLimits.ts`): one `ProviderLimits` per **enabled** provider, in the Providers page's
order, and `refreshAfter`. Cortex gets that as the `limits` part of the machine's report. `GET /api/provider-limits`
(`apps/server/src/http/routes/system.ts`, where `?refresh=1` reads again on a machine) still answers one list: on Cortex, for each
enabled provider the limits of the first machine that could read them (`providerLimits: PARTLY` in `CLOUD_STANDS`,
`integrations/cortex.ts`). The Stats page reads the reports instead, so it can show every machine.

### Sources

| Provider    | Asks                                                                                         | Windows                                                                                                                                  |
| ----------- | -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code | `claude -p --input-format stream-json --output-format stream-json --verbose`, with one `get_usage` control request on stdin | `five_hour`, `seven_day`, each `model_scoped` entry (`Weekly <model>`), and extra usage when it is on (`spend`, with "$x of $y")          |
| Codex       | `codex app-server`: `initialize`, then `account/rateLimits/read`                             | `primary` and `secondary`, told apart by `windowDurationMins` (a 5-hour and a weekly one; Free and Go plans have a monthly primary), and `individualLimit` |
| Antigravity | `agy usage --json` (agy 1.5.22 or later)                                                     | Each model group's buckets (`Gemini Models`, `Claude and GPT models`), its `5h` and `weekly` windows                                      |
| Copilot CLI | Nothing: it reports no quota                                                                 | None (`unsupported`)                                                                                                                     |

Claude Code's request sends no prompt, so nothing is billed and no session file is written; the CLI answers and exits
when stdin closes. It runs with `--strict-mcp-config`, `--setting-sources user`, `--disable-slash-commands` and
`--no-session-persistence`, so no MCP server starts and the project's settings and hooks don't run. Codex's app-server doesn't exit by itself, so it is ended once the answer is in
(`codexAppServer.ts`, shared with the model scan).

Each window is `{ id, kind, label, group, usedPercent, resetsAt, note }`. `usedPercent` is the share of the window's
allowance used, 0 to 100, to one decimal place: Antigravity's `remaining_fraction` is turned around, and Claude Code's
and Codex's percentages are taken as they are. `resetsAt` is null when the window hasn't started: agy then reports a
reset at the Unix epoch, and Claude Code a `five_hour` of null. Windows are ordered by group as the CLI gave them,
then 5-hour, weekly, monthly.

### Statuses

| Status        | When                                                                                                                              |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `ok`          | Read. `windows` has what the CLI reported.                                                                                       |
| `signedOut`   | Codex answers that it needs a login; agy says to sign in; Claude Code has no subscription (`subscription_type` null, which an API key gives too). |
| `unsupported` | Nothing to read: Copilot CLI, or a plan the CLI reports no limits for.                                                            |
| `outdated`    | The CLI is too old to report them: agy without `usage`, a Codex without the method (-32601), a Claude Code that doesn't know `get_usage`. |
| `error`       | Anything else: the CLI isn't on PATH, timed out (20 seconds) or gave an error. `message` says which.                               |

`message` says what to do for every status but `ok`.

### Freshness

Nothing is polled. A provider is read when the route is asked, and its answer is kept for five minutes
(`PROVIDER_LIMITS_CACHE_MS`), keyed by the CLI path set for it, so a changed path reads again. A read still running is
joined, never started twice. `?refresh=1` reads every provider again, at most once a minute
(`PROVIDER_LIMITS_REFRESH_MS`): a refresh asked for sooner is answered from the cache, and `refreshAfter` says when the
next one may read.

A machine reads only its own CLIs; Cortex reads none ([below](#each-machines-report)).

## Each machine's report

Cortex has no CLIs, so what Settings › Providers, the model pickers and Stats › Plan limits show is asked of
each connected machine: `POST /fleet/providers` (`FLEET_PROVIDERS_PATH`, behind the `providerReports` capability,
`packages/contracts/src/fleet/machineProviders.ts`) with the parts wanted, answered by the machine's own readers, each part
caught on its own:

| Part        | What the machine reads                                                                 | Its cache there, and how long Cortex serves it |
| ----------- | -------------------------------------------------------------------------------------- | ---------------------------------------------- |
| `providers` | `createProviders`: each provider's CLI (path, version), MCP entry, T3 Code, model count | 1 minute                                       |
| `models`    | `agentModels.ts`: the models each CLI lists                                            | 10 minutes                                     |
| `limits`    | `providerLimits.ts`: this page's readers                                               | 5 minutes                                      |
| `userMcp`   | `userMcp.ts`: the MCP servers the user set up in each enabled CLI                      | 1 minute                                       |

`fleet/cortex/machineProviders.ts` is Cortex's side, `remoteWork.providerReport` the call (20 seconds):

- **Kept per machine and part.** Each part comes back as `{ok, value | error, readAt}` and is kept in the board's
  `machine_reports` table (migration 089), a row per machine and part, the error too: a limits read that failed shows
  its error, not the limits before it. It is a board table, not the server's, because a machine answers each board
  from that board's own store, whose settings say which providers are on and where each CLI is.
- **Read when asked.** `GET /api/fleet/providers?parts=…` (`&machine=`) answers every machine of the
  board, not replaced, as `MachineProviders`: its state, the parts asked for and the CLI paths set for it. A part kept
  for less than the machine's own cache of it (`PROVIDER_REPORT_FRESH_MS`) is served as kept; an older one is asked of
  each connected machine in parallel, and a read already under way for the same machine and parts is joined. A part is
  kept stamped with when Cortex got it, not when the machine says it read it, so a machine whose clock is off is neither
  asked at every read nor served past its window. A `limits` or `userMcp` part read before a provider was switched on is
  stale however new it is; once the machine has been asked with the providers on now, its answer is fresh for its
  window whatever it lists, so one that can't list a provider isn't asked at every read. Each machine is sent the board's settings before it is asked (nothing goes when it
  has them), so it reads for the providers switched on now; the Ask does the same.
  `POST /api/fleet/providers/rescan` (`machineId`, `parts`) asks again past every cache, the machine's too. Only it
  does, and it is the owner's (`OWNERS_WRITES`): a read past the caches starts each machine's CLIs, so any device that
  can read the board mustn't be able to set that off.
- **On connect.** A machine that connects has its `providers`, `models` and `userMcp` read in the background
  (`PARTS_ON_CONNECT`), at most once in half an hour; not its limits, which start each CLI, so they wait until Stats
  opens.
- **Never failing on one machine.** A machine counted as disconnected isn't asked (`offline`, with when it was last
  seen); one that doesn't answer is `unanswered` with why; one without `providerReports` is `needsUpdate`. Each still
  answers what it last said, and the others answer as usual. A machine whose last read failed is asked again at the
  next read however fresh its parts are, so the refetch that another machine's answer sets off after a Rescan doesn't
  show it as fine, and one that is back says so at once.
- **Live.** Each stored answer publishes `machineProviders.changed {machineId}`, which refetches the reports, the
  model lists in every open page.

`GET /api/providers` and `/api/agent-models` answer on Cortex from the same reports
(`PARTLY` in `CLOUD_STANDS`): a provider as the first machine that found its CLI has it; every model any machine
lists, with `machines` on one only some of them list. The MCP servers set up in each CLI have no such answer, as a run
needs them on the one machine it goes to: the pages read each machine's `userMcp` part. Their `?refresh=1` is
ignored there: any device that can read the board can send it, and reading every machine past its caches is the owner's
Rescan.

**A CLI's path is per machine.** `PUT /api/fleet/:id/cli-path` (`{provider, path}`, owner-only) keeps it in
`fleet.cli_paths_json`, sends it to that machine with the board's settings (`cliPaths` beside them; the settings'
`providers` go as `{id, enabled}` only) and reads its `providers` part again. The map holds only what was set from
here: a path, or null for one cleared (its name on PATH), so a CLI never set from here keeps the machine's own path,
and setting one CLI's path leaves the others alone. A provider the board's list leaves out stays on the machine
switched off while it has a path, its own or one set from here, so it is read and later run by that CLI. A machine that is offline or needs an update can't be given a path
(its card's field is off) until it can take it.

### The section

Stats › Plan limits (`PlanLimitsSection.tsx`) reads `GET /api/fleet/providers?parts=limits` when the page opens and
shows a block per machine, this computer first (`orderMachines`): its name, a dot and word for its state, and a line
under it (`machineLimits` in `planLimits.logic.ts`):

| Machine                        | Its line                                                 | Under it                                  |
| ------------------------------ | -------------------------------------------------------- | ----------------------------------------- |
| Online                         | "Checked 3 min ago"                                      | A row per enabled provider                |
| Offline                        | "Since 2 h ago. Limits as of 2 h ago." (dimmed)         | Its last rows, or "It hasn't reported its limits yet." |
| Didn't answer, needs an update | Why, then "Limits as of …" when it has any               | Its last rows, or why                     |
| Its read failed                | When it was read                                         | The error                                 |

Each provider's row shows the window nearest its limit and opens in place to every window, grouped by model group;
bars turn amber from 75% used and red from 90%. Beside the bar it says which window and when it resets; on a phone,
with no room beside it, when it resets goes under the bar. **Refresh** rescans the limits of every connected machine; it waits
while every machine it can ask is inside its minute (`refreshWaits`), and with none connected it is off. A machine that
didn't answer counts as connected, so Refresh can ask it again.

### The sandbox

The isolated sandbox reads no real login: `PUT /api/demo/provider-limits` (`http/routes/demo.ts`) sets what the route
answers instead, and `apps/server/scripts/sandbox.ts` sets `src/dev/providerLimitsDemo.ts` for the `showcase` and
`stats` seeds, on the Cortex and on each of its runners, whose answers the Stats page shows. `{ providers: null }`
reads the CLIs again.

### Tests

Recorded answers are in `apps/server/src/integrations/fixtures/limits/` (agy 1.5.24, codex-cli 0.174.0 with its ids
replaced, Claude Code 2.1.333 signed in and with an empty home). The probes (`ProviderLimitProbes`) are injected through
`IntegrationOverrides.providerLimitProbes`, and the test harness finds no CLI, so no test starts one.

## Decisions

- **The CLIs' own interfaces, not their endpoints.** T3 Code reads the same three. It copies agy's token file into a
  home of its own; the board runs `agy usage` as the user instead, so it never touches a token.
- **Read on demand.** Limits matter when someone looks; a background poll would start three CLIs every few minutes for
  nobody.
- **Each machine's own, kept.** A login is a machine's, so each machine's limits are shown apart rather than merged,
  and what each last said is kept, so a machine that is off still shows how its quota stood, and when.
- **A quick read, not a job.** The report is a plain request over the connection, like a task's code state, not a
  task-less job: it is a few seconds of reading, and one machine's silence must not hold up the others.

## Code map

| What                     | Where                                                                                     |
| ------------------------ | ----------------------------------------------------------------------------------------- |
| Types and constants      | `packages/contracts/src/providers/providerLimits.ts`                                                |
| Readers, cache, refresh  | `apps/server/src/integrations/agents/providerLimits.ts`                                          |
| Codex's app-server       | `apps/server/src/integrations/agents/codexAppServer.ts` (`codexRateLimits`)                      |
| Route                    | `apps/server/src/http/routes/system.ts`; the sandbox's in `http/routes/demo.ts`; Cortex's answer in `integrations/cortex.ts` |
| Each machine's report    | `packages/contracts/src/fleet/machineProviders.ts`; the machine's answer in `http/routes/fleetApi.ts`; Cortex's side in `fleet/cortex/machineProviders.ts` and `remoteWork.ts`; `GET /api/fleet/providers` in `http/routes/fleet.ts`; `machine_reports` (migration 089) |
| The section              | `apps/web/src/components/stats/PlanLimitsSection.tsx`, `planLimits.logic.ts`                |
| Sandbox data             | `apps/server/src/dev/providerLimitsDemo.ts`                                               |

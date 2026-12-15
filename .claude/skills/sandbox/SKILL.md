---
name: sandbox
description: Run this checkout's board on its own ports with example data, so a change can be tried in the browser without touching the board the user runs from main. Use when asked to preview, try, test, demo or screenshot a UI change in this repo, or to "spin up a server with some data".
---

# Sandbox: preview this checkout's board

The user runs their real board from main (server :4317, Vite :5317, data in their home folder). A
sandbox runs _this_ checkout's server and Vite on free ports with a throwaway data dir, seeded from
code. One command does all of it; don't rebuild it by hand.

## Pick a mode

- **Isolated (default):** `pnpm sandbox [--seed basic|review|threads|showcase|social|stats|dense|huge|sail|crowded|branches|machine|handback|merging|personal|none]`. This checkout's server on
  a temp data dir and its own home folder for skills, pollers off, T3 Code integration off, Vite with hot reload. Use it for anything:
  web, server or contracts changes, and anything that writes.
- **Desktop:** `pnpm sandbox --desktop [--seed ...]`. The isolated sandbox plus the Electron shell attached
  to it, for changes under `apps/desktop` (or to see the board in the shell). The window's title ends in
  "Sandbox" and it keeps its profile in the sandbox's data dir, so it can run beside the user's real app.
  Starts the sandbox if needed; on a running one it only opens the shell. `pnpm sandbox stop` closes it.
  Its log is `desktop.log` in the sandbox home. Not combinable with `--live`.
- **Runner:** `pnpm sandbox --runner [--seed ...]`. The isolated sandbox plus a second server in the runner role
  (the headless server a remote machine runs, no web app) on its own port and data dir, for work on running tasks
  on another machine. The ready line has `runner: {url, port, home}`; `curl <runner.url>/api/health` answers with
  `"role":"runner"`. Not combinable with `--live`, and not added to a running sandbox: stop it first.
- **Cloud server:** `pnpm sandbox --cortex`. The isolated sandbox plus a second server in the cortex role
  ([Cortex](../../../docs/features/cortex.md)), empty, on its own port and data dir. It is a Cortex on this computer:
  `local` sign-in (a loopback caller is the owner, with no token) and this computer's runner inside it, which joins it
  as a machine ([This computer's runner](../../../docs/features/cortex.md#this-computers-runner)), with its home and
  agent-app folders in the sandbox dir. The ready line has `cortex: {url, port, home, signIn, runnerPort}`. It serves
  a build of the web app made at the start (no hot reload: start again after a web change). Open `<cortex.url>`, or
  `curl` its `/api` and `/mcp`, with no credential; the runner shows under Machines. Add `--stand-in` for the
  cloud-like mode instead: everything needs a credential, there is no runner, and you click **Sign in** and pick
  **Sign in as the owner** (a stand-in for WorkOS), adding an agent under Settings → Integrations → Devices for
  `curl` and `/mcp`. The same limits as `--runner`.
- **Several boards:** add `--boards`. Three more boards beside the seeded one: Personal to switch to, Old work
  (archived) and Side projects (its file is missing, so it can't be opened). With `--cortex` the cloud server has them too,
  empty. Not combinable with `--live`, and not added to a running sandbox ([Boards](../../../docs/features/boards.md)).
- **Background work on:** add `--pollers`. The isolated sandbox runs with its pollers off, so Sail's engine, the
  review watchdog and session status never act. With this they do, on the board and on a `--runner`, in the
  sandbox's own data dirs: for trying a Sail run or a board review end to end. Nothing is enabled until you
  switch an automation on, and GitHub is read with your own `gh` login. Not combinable with `--live`.
- **Production build:** add `--prod` to any mode. Builds the web app and serves it with `vite preview` instead of
  the dev server, so no hot reload (restart to pick up edits). Use it to judge performance: React's development
  build renders several times slower, which shows up as dropped frames the real app doesn't have.
- **Live:** `pnpm sandbox --live`. This checkout's Vite on the user's real server and real data. The
  real server rejects writes from the sandbox port (403), so it's for _looking_ at a web-only change
  against real data. Needs the real server running.

Seeds (`apps/server/src/dev/seeds.ts`):

- `basic`: two projects, every column, backlog tasks with and without plans, a blocked step, a handover note,
  more than five Done, closed (duplicate / won't do) and archived cards.
- `review`: a task per local-review state (pending, running, stalled, failed, findings at every
  severity, clean after two rounds, re-review pending).
- `threads`: PR links in each state (open, draft, failing, conflicting, merged, closed, not polled)
  and T3 thread links in each status, plus Jira and plain links.
- `showcase`: a busy, realistic board for screenshots and demos: four projects with icons, labels,
  PRs, T3 threads, review findings, a blocked step and a handover on one screen, and an epic with a
  dependency chain. The README demo is recorded from it (`pnpm demo:record`), using the sandbox-only `/api/demo`.
- `social`: the showcase board with the agents' social network on: threads, SVG and HTML art, and a
  `sandbox-probe` post that prints what a hostile piece can and can't do (open it at `/social`).
- `stats`: the showcase board with twelve weeks of finished tasks and Sail runs, for the stats page (`/stats`).
  No PRs, sessions or review rounds are backdated, so those charts stay flat.
- `sail`: the showcase board with Sail set up for Settings → Sail: five automations on for the board
  in dry run (so no agent ever starts), a failed run, an agent's draft and a custom automation with an empty tool slot.
- `crowded`: the `sail` board plus eighteen empty projects, past the eight Where it runs shows without a search
  box, so its rows scroll and it shows the search.
- `dense`: for checking rendering cost. A project with twenty cards in every column, one with an epic whose children
  span every column, fifteen cards spread across the columns beside the same fifteen in backlog, and a single card.
  Pair it with `--prod`.
- `huge`: six projects of a hundred cards each across every column, each with an epic: the most a snapshot
  transition has to capture, for checking that opening the panel stays smooth and flash-free. Pair it with `--prod`.
- `machine`: for work on a connected machine, with `--runner --pollers`. One project whose repository the sandbox's
  runner already has a clone of (a bare `origin` in the data dir, no network), three planned tasks, and two custom
  automations in Preview: an agent on In progress and a script on Review. Pair the runner
  ([Fleet](../../../docs/features/fleet.md#running-a-runner-while-developing)), hand a task over,
  switch the automations on, and the runs happen on the runner. Agents need a `claude` on the runner's `PATH`, or a
  stand-in set as the provider's CLI path in the runner's settings.
- `handback`: a made-up machine "Engine" holding an In progress and a Done task, and a task it handed back by
  itself, for the card's machine letter (held and "ran on") and the panel's "Ran on Engine". The machine never
  connects, so its held tasks show it as away.
- `merging`: pull requests ready to merge in each way the server's Merge treats them: a plain one, one with an agent at
  work (the merge dialog warns), one taken back by force from a made-up machine "Engine" that hasn't let go (the
  "Waiting for Engine to let go" callout and flag), and one stuck on a conflict and a failing check (a cloud board
  offers to hand it to a machine).
- `personal`: two small projects of things at home; `--boards` uses it for the Personal board.
- `none`: an empty board.

## Steps

1. Start it **in the background** (it keeps running), e.g. Bash with `run_in_background: true`:
   `pnpm sandbox --seed basic`.
2. Wait for the line starting with `SANDBOX_READY`. It carries JSON with `url`, `serverPort`,
   `webPort`, `mode`, `seed` and `home` (and `runner` with `--runner`, `cortex` with `--cortex`). Don't navigate before it appears; it means the server, Vite
   and Vite's proxy all answer. `pnpm sandbox status` prints it again. If a sandbox for this checkout
   is already running, starting again just prints its ready line (stop it first for a fresh seed).
3. Open `url` (the T3 preview browser, or give it to the user). If the preview times out, retry once,
   then hand the user the URL instead of looping.
4. Tell the user what to try: which cards or states show the change, and what to click.
5. Edits hot-reload: web changes apply in place, server changes restart the sandbox server. Seed data
   is only written at start, so restart (`stop`, then start) to reseed.
6. **Always stop it when done:** `pnpm sandbox stop`. It kills the processes and deletes the temp data
   dir. Stopping the background task alone can leave processes behind on Windows; `stop` cleans those
   up too.

## Rules

- Never point a sandbox at the user's real data dir. The script refuses to, and strips the inherited
  home and token env vars; don't work around it.
- Never run `pnpm desktop` from a worktree to try the shell; use `--desktop`. The shell refuses to start on
  the real data dir or ports; don't work around that.
- `--live` shows the user's real board. Don't try to make it writable.
- Need data the seeds don't have? Add or extend a scenario in `apps/server/src/dev/seeds.ts` (it calls
  the services, and `links.setSnapshot` for PR and T3 thread state) and its test, instead of curling
  the API or writing SQL. Payloads are easy to get wrong by hand (`title` not `name`, `phases` not
  markdown).
- One sandbox per checkout. Other worktrees' sandboxes use other ports and dirs; leave them alone.

---
name: sandbox
description: Run this checkout's board (this computer's Cortex) on its own ports with example data, so a change can be tried in the browser without touching the board the user runs from main. Use when asked to preview, try, test, demo or screenshot a UI change in this repo, or to "spin up a server with some data".
---

# Sandbox: preview this checkout's board

The user runs their real board from main: this computer's Cortex (server :4319, its runner :4318, Vite :5317,
data in their home folder). A sandbox runs _this_ checkout's Cortex and Vite on free ports with a throwaway
data dir, seeded from code. One command does all of it; don't rebuild it by hand.

## Pick a mode

- **This computer's Cortex (default):** `pnpm sandbox [--seed <scenario>|none]`. This checkout's server as this
  computer's [Cortex](../../../docs/features/cortex.md), the way `pnpm dev` and the desktop app run it: `local` sign-in
  (a caller on this computer is the owner, with no credential, so open the URL and `curl` its `/api` and `/mcp` as
  they are) and this computer's runner inside it, which joins it as a machine
  ([This computer's runner](../../../docs/features/cortex.md#this-computers-runner)). Its data, the runner's data and
  a home folder for agents' configs and skills are in the sandbox dir; pollers off, T3 Code integration off, Vite with hot reload in
  front. Use it for anything: web, server or contracts changes, and anything that writes.
- **Cloud sign-in:** add `--stand-in`. The Cortex as in the cloud: everything needs a credential, and there is no
  runner. You click **Sign in** and pick **Sign in as the owner** (a stand-in for WorkOS), adding an agent under
  Settings → Sign-in & devices for `curl` and `/mcp`. Its guard answers its own address only, so Vite can't stand
  in front: the Cortex serves a build of the web app made at the start (no hot reload: start again after a web change),
  `url` is the Cortex's and `webPort` is null. Not combinable with `--runner`, `--desktop` or `--live`.
- **Desktop:** `pnpm sandbox --desktop [--seed ...]`. The sandbox plus the Electron shell attached to its Cortex, with
  the runner inside it as this computer's, for changes under `apps/desktop` (or to see the board in the shell). The
  window's title ends in "Sandbox" and it keeps its profile in the sandbox's data dir, so it can run beside the user's
  real app. Starts the sandbox if needed; on a running one it only opens the shell. `pnpm sandbox stop` closes it. Its
  log is `desktop.log` in the sandbox home.
- **A second machine:** add `--runner`. A second server in the runner role (the headless server a remote machine runs,
  no web app) on its own port and data dir, joined to the sandbox's Cortex the way a remote machine joins: the sandbox
  makes a join code as the owner and runs `connect <url> <code>` with the runner's data dir. For work on running tasks
  on another machine. The ready line has `runner: {url, port, home}`; `curl <runner.url>/api/health` answers with
  `"role":"runner"`, and the Cortex lists it under Machines beside this computer. Not added to a running sandbox: stop
  it first.
- **Several boards:** add `--boards`. Three more boards beside the seeded one: Personal to switch to, Old work
  (archived) and Side projects (its file is missing, so it can't be opened). With `--seed large`, Personal is as large
  as the first. Not added to a running sandbox ([Boards](../../../docs/features/boards.md)).
- **Background work on:** add `--pollers`. The sandbox runs with its pollers off, so Sail's engine, the review
  watchdog and session status never act. With this they do, on the Cortex and its runners, in the sandbox's own data
  dirs: for trying a Sail run or a board review end to end. Nothing is enabled until you switch an automation on, and
  GitHub is read with your own `gh` login.
- **Production build:** add `--prod` to any mode. Builds the web app and serves it with `vite preview` instead of
  the dev server, so no hot reload (restart to pick up edits). Use it to judge performance: React's development
  build renders several times slower, which shows up as dropped frames the real app doesn't have.
- **The releases' server:** add `--bundle`. Runs the Cortex and its runners from the server's bundle, started as a release
  starts it, not from source: no restart on server edits, and about half the memory.
- **Measuring:** add `--inspect` (a debugger port on this computer, `inspectPort` in the ready line), then
  `pnpm sandbox:measure [--seconds 120] [--busy] [--profile <file>] [--heap <file>]` prints the Cortex's memory, processor
  time, file reads and longest waits as a table, `--busy` with five agents working
  ([Measuring](../../../docs/architecture.md#measuring)). For numbers that mean something:
  `pnpm sandbox --prod --pollers --boards --runner --inspect --seed large --bundle`.
- **Live:** `pnpm sandbox --live`. This checkout's Vite on the user's real Cortex (`DEFAULT_CORTEX_PORT`, 4319) and
  real data. The real Cortex refuses writes from the sandbox's port (403), so it's for _looking_ at a web-only change
  against real data. Needs the real Cortex running. Not combinable with any other flag but `--prod`.

`--cortex` is gone: the sandbox's server is a Cortex now. The sandbox refuses it and says so.

Seeds (`apps/server/src/dev/seeds.ts`). A Cortex has no folders of its own: projects go by a made-up repository
(`github.com/acme/…`), or by a machine and a folder on it where the scenario shows a folder. Tasks that have a review
round run on this computer's runner (a review runs on the machine its task runs on); with `--stand-in`, which has no
runner, on a made-up machine "Workstation" that never connects.

- `basic`: two projects, every column, backlog tasks with and without plans, a blocked step, a handover note,
  more than five Done, closed (duplicate / won't do) and archived cards. Web shop is this checkout on this computer's
  runner (by machine and folder), for its skills and launching an agent; Billing API goes by repository.
- `review`: a task per local-review state (pending, running, stalled, failed, findings at every
  severity, clean after two rounds, re-review pending).
- `threads`: PR links in each state (open, draft, failing, conflicting, merged, closed, not polled)
  and T3 thread links in each status, plus Jira and plain links, agent sessions in each status, threads and a session
  brought from another server (with `--pollers`, found on this computer when they are there), and threads and
  sessions on a made-up machine "Engine".
- `showcase`: a busy, realistic board for screenshots and demos: four projects with icons, labels,
  PRs, T3 threads, review findings, a blocked step and a handover on one screen, an epic with a
  dependency chain, and a suggested change to a custom automation (one open, one rejected). The README's film and
  screenshots are taken from it.
- `social`: the showcase board with the agents' social network on: threads, SVG and HTML art, and a
  `sandbox-probe` post that prints what a hostile piece can and can't do (open it at `/social`).
- `stats`: the showcase board with twelve weeks of finished tasks and Sail runs, for the stats page (`/stats`).
  No PRs, sessions or review rounds are backdated, so those charts stay flat.
- `large-stats`: a year of use with 500 tasks, for measuring how fast the stats page opens (add `--prod --bundle`).
- `sail`: the showcase board with Sail set up for Settings → Automations: five automations on for the board
  in Preview (so no agent ever starts), a failed run, an agent's draft, a custom automation with an empty tool slot
  and one paused by three checks that couldn't reach GitHub.
- `crowded`: the `sail` board plus eighteen empty projects, past the eight Where it runs shows without a search
  box, so its rows scroll and it shows the search.
- `epics`: for the links on cards and epic headers: cards with one and five sessions, three PRs and one waiting for the
  user, and epics one, two and five columns wide with long titles, up to eight sessions, and an integration branch under
  way, waiting to merge and merged.
- `working`: what makes a card show an agent at work and what doesn't, beside each other: threads and sessions at work, waiting for the
  user, only open, or on a machine that is away, priority tasks for the one-line cards, and epics with work on the epic
  itself or on a task inside (fold that one).
- `dense`: for checking rendering cost. A project with twenty cards in every column, one with an epic whose children
  span every column, fifteen cards spread across the columns beside the same fifteen in backlog, and a single card.
  Pair it with `--prod`.
- `huge`: six projects of a hundred cards each across every column, each with an epic: the most a snapshot
  transition has to capture, for checking that opening the panel stays smooth and flash-free. Pair it with `--prod`.
- `large`: the size of a board in use for months (420 tasks, 27,000 Logbook entries, 4,100 Sail runs, Sail on),
  for measuring what the server does by itself
- `branches`: a task whose work is on several branches, for the hand-off dialogs' pinned "This task" group: a small
  git repository in the data dir with two task worktrees, which the project has on this computer's runner, and links
  that name branches.
- `machine`: for work on a second machine, with `--runner --pollers`. One project by its repository, which the
  sandbox's second runner already has a clone of (a bare `origin` in the data dir, no network), three planned tasks,
  and two custom automations in Preview: an agent on In progress and a script on Review. Set the project up on the
  second runner ([Fleet](../../../docs/features/fleet.md#running-a-runner-while-developing)), start a task there,
  switch the automations on, and the runs happen on that runner. Agents need a `claude` on the runner's `PATH`, or a
  stand-in set as the provider's CLI path in the runner's settings.
- `screenshots`: tasks in Review for the Screenshots section and the card's mark: one with three captioned images (priority,
  above enough cards to scroll), a `ui` task with none, and one with an image whose file is gone.
- `handback`: a made-up machine "Engine" holding an In progress and a Done task, and a task it handed back by
  itself, for the card's machine letter (held and "ran on") and the panel's "Ran on Engine". The machine never
  connects, so its held tasks show it as away.
- `moving`: tasks moving off a made-up machine "Engine" that may still start them (ADR 0048): one reassigned to
  "Laptop", one taken back. The card's and panel's moving line shows until Engine's grants run out, a little over two
  minutes after the start, so look straight away.
- `merging`: pull requests ready to merge in each way the server's Merge treats them: a plain one, one with an agent at
  work (the merge dialog warns), one stuck on a conflict and a failing check (the Cortex offers to hand it to a
  machine), and three GitHub holds back (a required check not reported, a rule, unresolved threads). And tasks that never
  check with the user, for why each isn't merging (under **Check with me** in its Sail section), one in an epic with its
  own branch, and a Mockup first task waiting for the pick. In Accounts, tasks a PR reviewer asked the user about, with
  **Sign off**, one signed off already.
- `starting`: the showcase board with 19 planned tasks an agent flagged for Sail, waiting for the owner's yes in "Start
  these tasks?" (Needs attention): one changed after an earlier yes, two that never check with the user, one Mockup first, some on a made-up
  machine. Add `--pollers` for its notification, 30 seconds after the start.
- `not-starting`: planned tasks flagged for Sail, one for each reason it isn't starting (under **Sail may start it** in the
  Sail section): the chat it was planned in still works or can't be read, its one try failed, a blocker, a machine that is
  away, Start planned off in its project. One has nothing in the way, until this computer's Agents at once is 1: keep `--pollers` off, or an agent starts on it.
- `planning`: tasks to plan together with **Plan tasks**: Shop on this computer's runner, a made-up machine "Engine" that
  never connects and holds one of its tasks, and Shop API, which is set up on no machine.
- `personal`: two small projects of things at home; `--boards` uses it for the Personal board.
- `none`: an empty board.

## Steps

1. Start it **in the background** (it keeps running), e.g. Bash with `run_in_background: true`:
   `pnpm sandbox --seed basic`.
2. Wait for the line starting with `SANDBOX_READY`. Don't navigate before it appears; it means the Cortex, the runners,
   Vite and Vite's proxy all answer. `pnpm sandbox status` prints it again. If a sandbox for this checkout is already
   running, starting again just prints its ready line (stop it first for a fresh seed). Its JSON:

   ```jsonc
   {
     "url": "http://127.0.0.1:<webPort>/", // open this; the Cortex's own with --stand-in
     "serverPort": 41913, // the Cortex: /api, /mcp, /events
     "webPort": 46731, // Vite; null with --stand-in
     "mode": "isolated", // "live" with --live
     "seed": "basic", // null with --live
     "home": "/tmp/<id>-sandbox-<checkout>", // the sandbox dir: data/, local-runner/, runner/, user/
     "signIn": "local", // or "stand-in"; absent with --live
     "localRunner": { "port": 44649, "home": "…/local-runner" }, // this computer's runner, with `local` sign-in
     "runner": { "url": "http://127.0.0.1:45467", "port": 45467, "home": "…/runner" }, // with --runner
     "prod": true, // with --prod
     "boards": true, // with --boards
     "bundle": true, // with --bundle
     "inspectPort": 43767, // with --inspect
     "pid": 1868424,
     "childPids": [1868513, 1868514],
     "startedAt": 1797424061124,
   }
   ```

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
- `--live` shows the user's real Cortex. Don't try to make it writable.
- Need data the seeds don't have? Add or extend a scenario in `apps/server/src/dev/seeds.ts` (it calls
  the services, and `links.setSnapshot` for PR and T3 thread state) and its test, instead of curling
  the API or writing SQL. Payloads are easy to get wrong by hand (`title` not `name`, `phases` not
  markdown).
- A sandbox runs from source, so Settings → Cortex says nothing of new versions. To see that section as on each kind of
  host, name an example of `apps/server/src/dev/cortexUpdateDemo.ts` (`service`, `docker`, `railway`, `desktop`,
  `up-to-date`, `not-ready`, `next-not-ready`, `no-answer`, `service-updates-itself`, `service-waiting`, `service-came-back`, `docker-waiting`, `docker-needs-image`, …; `null` for none) and reload:
  `curl -X PUT -H 'content-type: application/json' -d '{"example":"docker"}' http://127.0.0.1:<serverPort>/api/demo/cortex-update`.
- One sandbox per checkout. Other worktrees' sandboxes use other ports and dirs; leave them alone.

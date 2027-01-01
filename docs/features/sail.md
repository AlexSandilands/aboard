# Sail

Board tasks: #79 (engine core), #85 (runners), #88 (Unstick stale tasks, now reminders), #94 (start planned tasks), #95
(PR review), #21 (other people's PRs), #97 (custom automations), in epic #101; #123 (Merge into epic branch), #127 (Merge ready PRs); #135 (sharing custom automations); #241 (agents' drafts).

Sail lets the board act on its own: a catalogue of automations, each switched on or off per epic, per project or
for the whole board, that watch the board and act when something needs doing. The engine is deterministic code in
the server. It never calls an LLM itself; an automation whose action needs one starts an agent through a runner.
The rules every automation lives under are in [ADR 0008](../decisions/0008-autopilot-engine.md).

This doc covers the engine, the runners, the per-task flag, the automations that have landed (below) and the
settings UI. The rest of the catalogue is each its own task in the epic.

## How it works

### Switches and scopes

Each automation has a mode at each scope: **Inherit**, **Off**, **Preview** or **On**. The most specific scope that
isn't Inherit wins: epic over project over board. With nothing set anywhere, an automation is off. [Preview](#preview)
is on, but every run it makes is a dry run.

The board is the top scope, so Inherit there would only fall back to that default, which is the same as Off. The
board's switch therefore offers **Off**, **Preview** and **On** only; no row reads as Off, and picking
Off saves `inherit`, which drops the row unless it still holds config or a last on-mode. The server accepts every mode
at every scope. Projects and epics offer Inherit / Off / Preview / On.

| Board   | Project | Epic    | Effective         |
| ------- | ------- | ------- | ----------------- |
| —       | —       | —       | Off (default)     |
| On      | Inherit | Inherit | On (board)        |
| On      | Off     | Inherit | Off (project)     |
| Off     | On      | Inherit | On (project)      |
| Off     | Off     | On      | On (epic)         |
| On      | On      | Off     | Off (epic)        |
| On      | Preview | Inherit | Preview (project) |
| Preview | Inherit | On      | On (epic)         |

**Where it runs** is the same rows read as one sentence and edited as one table. `describeWhere` (`packages/contracts/src/sail/sailWhere.ts`)
turns an automation's modes at every scope into a reach and its exceptions: **Everywhere** is the board On;
**Only in…** is the board off with some projects On; **nowhere** is neither. An exception is a project or epic whose own
setting differs from what it would follow: a project Off under Everywhere, an epic set against its project (an epic
set the same as its project is not one). "On everywhere except payments-api; epic #5 Off" is the sentence for the
board On, payments-api Off and epic #5 Off. Switching on over the board's row drops the rows a project or epic only repeated, so a later Switch off of the board really is off. Nothing is stored for it: the edits (`whereEverywhere`, `whereOnEverywhere`, `whereOffEverywhere`,
`whereProject`, `whereProjectPreview`, `whereEpic`) return the plain `PUT` writes (a scope and a
mode), and a toggle that gives what the scope above already gives saves Inherit rather than an override
(`modeToBe`), so a project that is switched on and off again leaves no row. Each write is its own request and the
server acts on each, so the order is part of the contract: a write that turns the board on sends it first, so nothing
is off on the way, which would drop a Run now request or restart a schedule (`whereEverywhere` keeps projects set Off,
and `whereOnEverywhere`, the table header's on click, clears them too), and `whereOffEverywhere` clears epics and
projects before the board. `useApplyWhere` sends them in order, and the page shows what they
come to at once, in every scope below that follows the changed one too (`shownScopeEdits`,
[live-sync](live-sync.md#showing-a-change-at-once)). The tests run every board × project × epic
combination against `resolveSail`.

An epic's setting covers only the tasks in it (`parent_id`). A task with no epic skips that level, and so does a
task whose epic is archived: an archived epic no longer counts (unarchive it and its rows apply again). The epic
card itself isn't "in" an epic, so it follows its project, except as a candidate that is the epic card itself
(today only Auto-archive's), which the engine resolves on the epic.

An automation says whether an epic can switch it with `epicScope` (default true; `describeAutomation` sends it to the
UI). Set it false when its candidates are never tasks in an epic: Recurring tasks (per project, no task)
does. For those the epic's popover leaves the automation out, the
epic button's state ignores it, the epic's scope entries don't list it, `PUT` of an epic switch for it is a
`VALIDATION` error, and an epic row left over from before the flag was set is ignored (`resolve` and
`projectsWithEpicOn` skip the epic level).

Each automation also has config (a skill, a timeout, a number of days). Config keys merge the same way, board
first, then project, then epic, over the automation's defaults (with the board's [agent defaults](#agent-defaults)
laid over them), whatever the modes: a project can tune an
automation the board switches on, and an epic can tune one for its tasks. `resolveSail` in `packages/contracts/src/sail/sail.ts` is the rule, and
`describeInherited` gives the UI its "Inherit (On from board)" (or "Preview from board") label.

Rows live in `sail_settings`, keyed by scope and automation. The board scope has an empty `scope_id`. The
service reads or sets an epic scope only for an epic in the project it is given (`NOT_FOUND` otherwise: another
project's epic, a plain task, an id that doesn't exist). Deleting a project (or an epic) deletes its rows, through
triggers, since `scope_id` can't carry a foreign key.

The engine resolves per task: `resolve(automation, projectId, epicId)` in `services/sail.ts`. A pass looks at
a project where the automation is on, and also where one of its unarchived epics switches it on
(`projectsWithEpicOn`), since the project itself may be off. A `check` sees the whole project there, and the engine
drops every candidate whose task doesn't resolve to on, using the task's own epic. So `check` gets the _project's_
config, while `act` gets the task's effective config, epic keys included; a config key that changes what a `check`
finds can't be tuned per epic.

A project that [moves to another board](project-moves.md) takes its own and its epics' switches along, turned off there
(built-in ones keep their last on-mode), with its Sail runs and their dedupe keys, so nothing reviewed is reviewed again.
Its recurring rules arrive switched off, and its own switches for custom automations in Preview. An automation that is on
for every project goes on running for it.

### On a device that can't manage Cortex

Sail's automations and limits take a device that [can manage Cortex](cortex.md#who-can-manage-cortex), a yes to a drafted
automation or a proposed change, a hint's fix and Orchestrate's Run now included. On another one the pages can only be read and
say why. What stays open there (`OPEN_WRITES` in `http/managePaths.ts`): pausing and resuming Sail, resuming an automation
that paused itself, and a run's Retry and Dismiss.

### Several boards

Sail is one thing for every board of a server ([ADR 0050](../decisions/0050-the-boards-of-a-server-share-one-set-of-settings.md),
[what the boards share](boards.md#what-the-boards-share)). "The board" in this document, as a scope (`scope_kind` `board`,
the rows with no `scope_id`), an engine setting, a limit or a custom automation, means all of them.

- **Switches.** The rows of the board scope, the engine settings, Pause Sail and the custom
  automations are in `server.sqlite`. A project's and an epic's own rows are in their board's database.
- **On for every project** is on for the projects of every board, a new board's too. Each board's engine passes over
  its own projects with its own runs and dedupe keys, so nothing runs twice.
- **Pause Sail** pauses every board. Bringing boards in sets it, and so does turning a board back on after a server move.
- **Switching on from another board** counts from now on each board, as it does on the one it was done on
  (`switchedElsewhere`; lifting the pause is `startAfresh`). A board that was archived then starts afresh when it is restored.
- **Per board** are the runs and their history, Needs you, auto-pauses, recurring rules, and an agent's request to switch
  something on. The page to approve an automation names the server's other boards when it would run there; one an agent asks
  for in another board's projects is approved on that board.
- **The limits** are one set, which each machine without its own goes by, for all of its boards together
  ([limits per machine](fleet.md#sail-on-the-machine)).

### Preview

Preview is a per-automation dry run: try one new automation while the others keep working. `resolveSail` counts
`preview` as enabled and sets `preview`, so the check runs where it would, and the engine records each candidate whose
task (or project, or the board for a task-less one) resolves to Preview as a dry run: a `skipped` run with "Would …"
as its summary. There is no switch that previews every automation at once: there was one (Preview everything), and
migration 112 put each automation that was on under it in Preview, in every scope, and switched off the recurring rules,
which have no Preview.

- **What still runs.** Nothing the action would do: no agent, no shell command or script action, no change to the
  board or GitHub. A custom automation's **check script** is the exception: it runs for real, to find what it would act
  on, so its preview can say what it printed. The UI says so wherever an automation has one.
- **Per scope.** A project, or an epic, can be in Preview while the rest is On, and the other way round. A check is
  handed `ProjectScope.dryRun` per project (true when no scope reaching the project is live: neither the project's own
  resolution nor an epic of it switched On) and `CheckContext.dryRun` set when nothing of the automation is live anywhere, so
  checks that read the dry-run flag (dedupe of custom checks, Orchestrate's slots, Start planned's room) read the right
  one. The engine still decides each candidate by its own task's scopes.
- **Turning it on.** Going from Preview to On counts as switching it on (`onEnabled`, `onEpicEnabled`): a custom
  automation re-arms and Recurring tasks restarts, so On acts on what happens from then, not on what Preview saw. Dry
  runs are deduped apart from real ones, so the Preview runs stay as history.
- **Start planned's room.** Its check resolves each task as the engine will: a task that resolves Off (outside an epic
  that is on, in a project that is off) is left out, and one in Preview is handed over outside the slots, since the
  engine only records it. Neither can take the room a live task needs.
- **A custom automation's preview text** is built per task: its epic's mode when the epic has its own setting, else
  its project's, so a task in a Preview epic of a live project still gets "what it would run".
- **Elsewhere.** The merge gate counts Review PRs in Preview as on, so a merge still
  waits for its review: that review doesn't come until it is turned on, which holds merges back rather than letting a
  PR through unreviewed.
- **New automations are created in Preview.** Creating or importing one writes a board row in Preview
  (`customAutomations` insert), with `last_on_mode` Preview. **Save and turn on** in the editor puts it On after that.
- **The last on-mode.** `sail_settings.last_on_mode` (migration 043, which also widens the mode CHECK) keeps the
  last of On or Preview a scope was set to, through Off and Inherit; the row stays while it holds one. Such a row, at
  Inherit with no config, isn't an epic's own setting (`epicsWithOwnSetting`), so the epic still follows its project. Scope entries
  carry it as `lastOnMode`, with `preview`. No switch goes by it: each goes from Off straight to On.
- **How often it would have run.** `overview.previewRuns` counts each automation's dry runs over the last 7 days
  (`PREVIEW_WINDOW_MS`, `sailRuns.dryRunCountsSince`), for the detail's "Would have run N times this week" notice
  and its **Turn on**.

### Engine settings and pause

Engine-wide settings are one `sailEngine` key in the `settings` table, and Pause Sail is
`sailPaused`. Both are [every board's](#several-boards):

| Setting                 | Default                        | Meaning                                                                                                  |
| ----------------------- | ------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `maxConcurrent`         | 5                              | Sail's open agent runs at once (not a machine-wide limit)                                                |
| `agentDefaults`         | auto, 60 min, T3's default     | What agent automations run with unless they override it ([below](#agent-defaults))                       |

Changing any of them stores them all. So a server whose user never changed one follows the default, which was 1 for
`maxConcurrent` before #404, and any other keeps the number stored, even one stored along with another setting.

Nothing limits what a run or a day may cost, or when agents run: only the timeout stops a run. The budgets, the daily
run and spend caps and quiet hours were removed (migration 112): people only raised them.

**On a server with several boards** a machine's limit is for all its boards together, and the boards take turns when the
machine is full ([fleet](fleet.md#a-machine-for-several-boards)).

**On connected machines.** The server starts no agent itself, so its agent runs are held to the limit of the machine
they go to. A machine can have its own max concurrent (`SailLimits`), **Agents at once** in its settings on the Cortex
page; without one it goes by Settings → Agent controls. The engine asks `machineAgentsFull`
(`sail/limits.ts`) for the machine a run counts on. A scheduled custom automation's check goes by the machine it runs on
too, so a check script isn't run while that machine is full; on Any machine it is picked as its items'
agents would be (`checkOn` with `needsAgent`), so a full machine is passed over for one that isn't. A
command or script sent to a machine is told the folder it runs in there (`PROJECT_PATH`, the context's `project.path`),
which the machine sets: Cortex knows none for a folder project, and only a `~` path for one under the home folder. See [Fleet](fleet.md#tasks-on-a-machine-of-cortex).

The limit only holds back automations with `needsAgent`; board-only actions (archiving a card)
go ahead. Schedules go by the board's [time zone](cortex.md#time-zone).

#### Agent defaults

`agentDefaults` (`SailAgentDefaults` in contracts) is the runner, timeout and T3 access every agent
automation runs with: Settings → Agent controls (**Where agents run**, and **Time limit** and **T3 Code access** under
**Advanced**). An automation's config only
overrides it. The service lays it over the automation's own defaults (`agentDefaultsFor` in
`sail/runnerOptions.ts`, used by `resolve`, the scope entries and the overview's `defaults`), key by key, for
the keys the automation has a default for and whose value its schema accepts: Orchestrate's runner is only the one
the sessions it starts run on ([Task sessions](#task-sessions)), and it has no T3 access,
and Review PRs, which takes only Auto or Headless, keeps its own runner when the board's is T3 Code. So a key comes
from the most specific scope that sets it, else the board's agent default, else the automation's built-in default
(`readRunnerOptions(config, board)` falls back the same way). The model isn't one of them: it is set on each automation's page ([Models](#models)), and a custom automation's
Model field defaults to Inherit. A run with no
task (Dream, a scheduled custom automation) and a custom agent given extra tools are always headless, whatever
the board's runner, so a board default of T3 Code can't make them fail.

Review rounds, comment rounds and the fix threshold were engine settings (`prReviewRounds`, `prCommentRounds`,
`prFixThreshold`) until `044_autopilot_agent_defaults`, a code migration, moved them into
Review PRs (`rounds`) and Fix PRs (`attempts`, `commentAttempts`, `fixThreshold`; see [Automations](#automations)): a value
the user had changed goes into those automations' board-scope config (unless that scope sets the key already), and
the engine keys are dropped. Review PRs, Fix PRs and Orchestrate had budgets and timeouts of their own
below the old shared defaults ($2/20 min, $3/30, $3/30); the migration writes them into the board-scope config of
each one that has any setting row, so nothing that ran changes, and the user sees them as overrides. One never touched
was never on, and takes the board's defaults. **Pause Sail** stops every new run; runs already going finish. Backups carry the engine settings but not
the pause, so a restore never lifts it.

### A pass

The engine (`apps/server/src/sail/engine.ts`) runs a pass a second after a burst of board events, every
60 seconds, and when Sail settings change. PR and T3 thread snapshots reach it as `task.upserted` events,
so they need no hook of their own. Events published while the engine itself writes start no pass, and neither does a
`fleet.changed` with `onlyShown`, which says how far a check of a machine's projects is. A machine that answers with
nothing new, as it mostly does every half minute, sends no event at all. Its status,
its record, its connection, its free slots and whether it is too loaded to be picked (`overloadOf` in contracts) still
start one.

A pass the engine starts itself doesn't hold up the server on a large board: it reads the tasks first, a few at a time
(`tasks.readAhead`), and gives others a turn between two automations, and between two of one automation's candidates, once
it has run for 10 ms. After a turn it asks again whether Sail is paused, for the limits and which automations there are,
and ends there when the engine was stopped. When anything was written during a turn between candidates, the rest of them
are left for a new pass, which checks again: hundreds of tasks may be due for Auto-archive at once, and one of them may
just have been reopened.

A wait whose end is known gets a pass right then, so the 60 seconds are only a safety net. A `check` that holds
something back until a time says so with `CheckContext.wakeAt`: the two minutes Review PRs leaves a PR after a push and its
45-minute limit on a busy agent (`prAgentWait`'s `until`), and the wait for checks on a PR that has none
(`checksWaitEnds` in `mergeGate.ts`). A rate limit's reset does too. The engine keeps only the earliest time asked for:
the pass it starts asks again for the waits that still stand. A PR read that changes nothing on the board publishes no
event, so the poller asks for a pass itself where Sail may be waiting for it (`SailEngine.wake`,
[reads after a merge](github-prs.md#polling)). A pass:

1. Stops if paused.
2. For each automation, works out the projects where it's on or has an epic it's on for (and whether it's on for
   the board itself) and skips it if it's on nowhere.
3. Calls the automation's `check`, which returns candidates: a dedupe key, a one-line summary, and usually a
   task.
4. Drops candidates outside the scopes it's on in (per task: its epic, then its project), and candidates whose
   dedupe key already has a run.
5. Where the candidate resolves to Preview, records a `skipped` run with "Would …" as its
   summary and moves on.
6. For agent automations, holds the candidate at the concurrency cap. Held
   candidates aren't recorded, so a later pass picks them up. A candidate with `startsNoAgent` (Fix PRs giving up)
   isn't held: it starts no agent, so the cap doesn't apply to it, and it doesn't count toward it.
   Before any of that, a candidate the server can't place is dropped (`sail/placement.ts`, `cloudPlacement`). The
   server runs no agent itself: it runs every automation of a task and sends each agent run to the task's machine as a
   job carrying the task ([Fleet](fleet.md#tasks-on-a-machine-of-cortex)), and sends each run of what has no task that needs a
   machine to one as a job ([Cortex](cortex.md#work-without-a-task)); what only acts on the board (Recurring tasks) runs
   on the server. A runner starts no engine of its own
   (`runnerPlacement` would act on none). Work whose machine can't take it now is held like this, not recorded.
7. Records a `queued` run, marks it `running`, and calls the action. Agent actions, and automations marked
   `background` (custom shell commands and scripts), go on in the background; other board-only actions are awaited, one
   after another.

The engine never retries a run by itself: once a dedupe key has a run, whatever its outcome, that candidate is done. A
key that should act again changes (`review:pr:<headSha>`, `start:<taskId>:<statusChangedAt>`).

**Retrying by hand.** A real run that ended `failed` or `skipped` can be handed back to the engine
(`SailService.retry`): **Retry** on the run in the task panel (a review's in Reviews, any other in the Sail section), `POST /api/sail/runs/:id/retry`, or
the MCP tool `retry_sail_run(task, automation?)` (the task's newest such run, optionally of one automation by key
or title, leaving Review PRs' notices that a PR's rounds are used up until nothing else can be
retried, since retrying one grants a review). A run the same automation has made a real run since (on the same task, or for a task-less run in the
same project) is superseded (`isSupersededRun`): the service refuses it with a `CONFLICT` and the panel shows no Retry on
it, since retrying would redo nothing yet drop it from the rounds and attempts. Review PRs makes several runs on a task
that aren't about the same work, so there only a run that answers this one supersedes it
([What answers a review run](#what-answers-a-review-run)). The run stays as history, but its dedupe key is retired to `retried:<runId>:<old key>` (`RETRIED_PREFIX`,
`canRetryRun` in contracts) and its attention flag is lifted, and the task logs a `sail_run` entry with status
`retried` under the caller. The old key is free, so the next pass acts on it again if `check` still finds the work,
under the switches, pause and the cap as usual: retrying lifts no limit, which is why agents may call it.
Automations that count runs by key (Review PRs' rounds, Fix PRs' attempts, Merge ready PRs' tries) no longer
count the retried one. An automation can refuse a retry with a reason of its own (`Automation.retryRefusal`, given
the runs on the task): Fix PRs caps the fresh budgets its gave-up notices grant (see Fix PRs under [Automations](#automations)). This replaces pushing an empty commit to get a new head reviewed after a board restart failed
the review. Dry-run runs are deduped
apart from real ones (the unique key is automation, dedupe key and `dry_run`), so turning dry-run off doesn't
hide work it only previewed.

### Runs

`sail_runs` holds one row per run: `queued → running → succeeded | failed | skipped`. The runner fills in
`runner`, `session_id`, `thread_url`, `worktree_path` and `cost_usd`. Starting a run records `checkout_path`
(`SailRun.checkoutPath`, migration 063): its project's folder as it is then, found through its task when the run
names no project, null with none. On a runner that folder is the checkout the user chose there
([ADR 0019](../decisions/0019-user-chosen-checkout-per-machine.md)), so a machine's run says which checkout it used.
A run the server sends to a machine starts with the server's folder for the project, usually none, and the machine
sends its own as it starts the job (`runnerWork`). The run's details show it as **Folder**, and it stays right after the project moves. An action can leave a structured result in
`output_json` (`ActionResult.output`, `SailRun.output`) for a later automation to read; Review PRs leaves its
verdict there. A custom automation's shell or script action fills in `exit_code` and `detail` (the output's tail); a dry run
of a custom automation keeps in `detail` what it would have run (`Candidate.preview`). The UI labels a dry run
**Preview**. Runs are history, so backups
leave them out.

- **Deferred runs.** A skipped run whose work comes again later says why in `deferred` (migration 045,
  `SailRunDeferral`, `ActionResult.deferred`). `head_moved`: Review PRs, Fix PRs and Merge into epic branch
  stopped because the PR's head moved before or while they ran, so the new head is acted on next. The UI shows these as
  **Deferred: head moved** (`runStatusLabel`, a warning badge), not as a plain skip, and the history's outcome filter
  has them apart. The status stays `skipped`, so dedupe keys, rounds and attempts read them as before.
- **Rate limits.** A run whose action fails on a git host's used-up API limit (`rateLimitOf`, through any wrapping:
  [GitHub PRs](github-prs.md#rate-limits)) isn't failed or flagged. The engine ends it skipped and deferred
  `rate_limited` (`rateLimitDeferral`), with `output.rateLimitedHost` and `output.retryAt` (`RateLimitDeferralOutput`):
  the host's reset, or 10 minutes when it didn't say (`RATE_LIMIT_FALLBACK_MS`). The UI shows **Deferred: API rate
  limit until 19:54**. Automations that retry passing failures (Review PRs' posting, other people's PRs, Merge into
  main, Merge into epic branch) let a rate limit through, so it uses up none of their tries. At the start of each pass,
  `releaseRateLimited` retires the key of every such run whose `retryAt` has passed, as `retry` would (no flag; the
  task's Logbook says it will try again now the limit has reset), and the candidate comes back. Until then the host
  stays held: a candidate naming that host (`Candidate.gitHost`, set by the PR automations) isn't recorded. The engine
  also sets a timer for a pass just after the reset. Only the board's own runs hold a host; a machine's runs don't.
  A limit `gh auth status` reports doesn't hold the host by itself: only an action that actually spends it is
  refused and deferred, so with GitHub's REST limit used up, GraphQL actions (posting reviews, merging) still run.
  Once one is deferred, the hold is host-wide, since a candidate doesn't know which API it will spend.

- A task's runs log `sail_run` entries under the actor `sail`: when it starts, when it ends, and
  once for a dry-run preview.
- A run a connected machine's own Sail made is kept under its id with `machine` set (`machine_id`, `machine_name`,
  migration 057); the run history and the task's Sail and Reviews sections show it as "on <machine> · <folder>". A machine's own
  Sail runs nothing for the server now ([ADR 0044](../decisions/0044-cortex-decides-every-run-of-work-without-a-task.md)),
  so only older data has them. The server doesn't recover such a run after its own restart, clean up its worktree, or
  count it against its limits.
- A run the server sent to a machine (work without a task) has `sentTo` set (`sent_to_id`); the run history and the
  Sail section name that machine too, "sent there by the board" on hover and in the run's details (`runMachineOf`).
- A run of a task's agent that went to a machine with its task has `ran_on_id` set (`086_sail_run_ran_on.sql`, not part of
  `SailRun`), which still says where it ran after the task has left the machine
  ([Fleet](fleet.md#tasks-on-a-machine-of-cortex)).
- Every change to a run publishes `sail.changed` with the pause state and the runs in flight; the board
  snapshot carries the same `sail` object, so lanes, epic bands and cards can show what's running. Each run
  in flight carries its task's `epicId`, read from the task when the status is built (it isn't stored on the run), and
  its `summary`, `createdAt`, `startedAt`, `runner` and `checksOnly` (it only looks at a PR, read from its dedupe key),
  for [what the board says Sail is doing](board-layout.md#what-sail-is-doing).
- An action that throws fails its run and flags it **needs attention**. The server ends runs a restart left
  `queued` or `running` as failed ("The board restarted while this run was going") at startup, whether or not the
  pollers run (`recover`). A **Review PRs or Fix PRs** run is **retried once**: it is retired like a hand retry (key
  `retried:<runId>:<key>`, no flag, no inbox notification) and the task logs a `sail_run` entry with status
  `retried` and reason `restart`, so the engine redoes the work on its next pass and the run no longer counts as a
  Review PRs round or a Fix PRs attempt. Every other automation is flagged as before: a Start planned or
  Orchestrate run may have launched an agent, so redoing it could launch a second one. (A Fix PRs run killed after
  its agent pushed can likewise leave the redo with a second session; the engine re-checks the PR first and the
  attempt cap still applies.) Retries stop at one: a run
  whose work a restart already cut short (a retired run of the same automation and key that ended with that error)
  is flagged instead, so a run that itself restarts the board can't loop. A run a finished run of its automation
  has superseded ([What answers a review run](#what-answers-a-review-run)) is flagged too (runs stranded together don't supersede each other). Retired restart runs still
  count as restarts in `board_logbook`. A restart that lands in the instant between GitHub accepting a review and
  the run recording it can make the redo post a second review; the check for a landed review only covers a post that
  returned an error, not one the process was killed during. In dev, `pnpm dev` and `pnpm sandbox` run the
  server under `tsx watch`, which restarts on edits but not on a file being read: `node --watch` also restarts
  on an NTFS last-access change, so an agent merely reading a server file would restart the board.
- A run the server sent to a connected machine (with its task, or as work without a task) isn't failed by `recover`:
  it stays running and the server reads its job on the machine again, ending the run by how the job ended and the automation's
  `afterRestart` ([Fleet](fleet.md#after-a-restart)).

### Run history

The Runs window (`RunsWindow`, mounted once in the app frame and opened by `useRunsWindow`; `RunHistory` is its content) lists every run of one automation, newest
first, or of all of them with `all`: **Runs** in the status strip of Settings → Automations. An automation's detail and a custom
automation's editor open its own. The page it was (`/settings/automations/runs/$automation`) opens the window over
Automations, with the link's filters (`OpenRunsWindow`), and a link in it that goes elsewhere closes it. It is for reading what scheduled agents did, since their runs have no task panel, and for clearing out old runs.

- **Plain names.** Every run shows its automation's name, never its key: `automationTitleOf` (contracts,
  `sailRunHistory.ts`) takes the catalogue's title, then `RETIRED_AUTOMATION_TITLES` for automations the board
  no longer has (`unstick`, `unblock_dependents`, `fix_pr_findings`), "Removed custom automation" for a deleted custom
  one, and otherwise the key made readable. The server's titles (Logbook, Needs you, notifications) and the
  Stats page's table use it too.
- **A row** shows its status, automation, project and task, the error or summary, cost and age. What you can _do_ with
  it sits in its header, right of cost and age, whether it is open or closed: **↻ Retry** when `canRetryRun` allows it
  (judged against the loaded runs, so a superseded run offers none) and, on a failure, **Ask an agent ▾** (`AskToFix`,
  the hand-off menu described under [Ask an agent](#ask-an-agent) below), so a failed run can be handled without
  opening it. Clicking it opens what the run kept: its summary under an error, the output (**Error output** on a
  failure), a scheduled agent's handover, and a details list of cost, model, runner, times and run id. What it can
  _open_ is a link in that list: **Thread** ("Open in T3 Code ↗" for a T3 deep link, "Open thread ↗" for a web URL)
  and **Session** (the short id, the whole one in its tooltip; no terminal here opens it). The task panel's Sail
  section has them too: Retry on the run's row, the thread link and session in what the row opens to.

- **The list.** `GET /api/sail/runs/history` (`ListSailRunsQuery`, `SailRunPage` in
  `packages/contracts/src/sail/sailRunHistory.ts`) takes `automation` (a key or `all`) and optionally `projectId`, `taskId`,
  `since` (included) and `until` (excluded) as ISO times on `created_at`, `q`, `cursor` and `limit` (default 50,
  at most 100). `q` is a case-insensitive text search over the run id, its project's title, its summary, the
  summary and handover of a scheduled agent's answer and, for a query that is just `#N`, the task with that number
  (`%` and `_` are taken literally). A bad time, cursor or limit is a `VALIDATION` error. The old
  `GET /api/sail/runs` is unchanged for its callers.
- **Paging.** Keyset, on (`created_at`, `id`) newest first, so runs made while someone scrolls never shift a page.
  `nextCursor` is an opaque base64url of the last row's pair, null on the last page. Migration 034 indexes
  (`automation`, `created_at`, `id`). The page uses an infinite query (`useSailRunHistory`) loading the next page
  as the end of the list comes into view. `sail.changed` refetches it, and a refetch takes each cursor from the page
  before it, so a new run moves the pages along instead of dropping a run between two.
- **Filters in the URL.** The automation is the path's `$automation` (the page's Automation select navigates, keeping
  the rest; retired automations are listed too). Search params `project`, `range` (`24h`, `7d`, `30d` or `custom`),
  `since` and `until` (local calendar days, both included, only with `custom`), `outcome` and `q` (`RunHistorySearch`,
  `runHistoryFilter` in `runHistory.logic.ts`), so a filtered page can be linked to. A preset counts from when it was
  chosen. `outcome` (`SailRunOutcome`, the chips under the filters) is `failed`, `succeeded`, `deferred` (skipped
  with a deferral), `skipped` (the other real skips), `preview` (dry run) or `active` (queued or running); the list's
  `outcome` query param filters the same way (`OUTCOME_CLAUSE` in the runs repo).
- **Deleting, by hand only.** Nothing deletes runs by itself: there is no retention setting and no sweep. Deleting
  sits under **Clean up…** below the list, out of the way: **Select runs to delete** shows a checkbox per run and a bar
  with **Delete selected**, and **Delete all matching…** deletes every run the filters match (**Delete all matching…**, which with no filter is the
  automation's whole history, so with a time range it clears, say, everything before a date).
  `POST /api/sail/runs/delete` takes `{ ids }` (at most 500, `RUN_DELETE_IDS_MAX`; the page stops ticking there) or `{ filter }` (the same filter as the list, without paging) and
  `preview`. A preview counts and deletes nothing, which is what the confirm dialog shows before it asks; a real delete
  weighs the runs again and removes them in one transaction, then publishes `sail.changed`. The reply is
  `{ preview, deleted, kept, keptReasons }`. Runs aren't in backups ([backup.md](backup.md)), so there is no way back,
  and the dialog says so.
- **What is always kept.** Runs are more than history: the engine reads them. A delete leaves a run alone, with the
  first of these as the reason, when it is: **queued or running**; one whose **worktree is still on disk** (the
  worktree cleanup finds worktrees through the row), or, for a run on a machine, one whose **worktree is on the
  machine still holding its task**, or still to be told it lost it (`machine_worktree`: Cortex sends the machine its runs'
  worktrees to clean up when it lets the task go, and never looks for that path on its own disk); **on a task that isn't done or archived**, since dedupe keys
  (`hasRun`), Review PRs rounds, Fix PRs attempts, Merge ready PRs tries and the attention flag read the task's
  runs; a **custom or Auto-archive run on a task** (their dedupe keys follow the task's own state, so without the run Auto-archive would archive a task someone unarchived, and a custom trigger that still holds would fire again); the **latest succeeded answer of a scheduled agent** in its project (`lastScheduledAnswer`, what the next run is
  handed); or **less than a day old** (`RUN_DELETE_MIN_AGE_MS`), so deleting a just-finished run can't free a slot's
  dedupe key (Orchestrate would run the slot again) or make a notice repeat. The other automations are safe without their old runs: Recurring tasks has its cursor, Start planned follows state that has moved on, and Review PRs, Fix PRs and Merge into epic branch key on a PR head or sit on tasks that are open while it matters. Everything else, including every older run
  of a Done task, can go. `keptReasons` has each reason with its count (`KEPT_REASON_TEXT`).

### Health and hints

How each automation is doing, on its detail in Settings → Automations and in Needs you.

- **This week.** `GET /api/sail/automations/:automation/week` (`AutomationWeek` in
  `packages/contracts/src/sail/sailHealth.ts`, `SailService.week`) covers today and the six local days before it:
  real runs that acted (`runs`, skipped ones did nothing), `failed`, `deferred`, `spendUsd`, `wouldRun` (dry-run
  records), `gaveUp` (distinct PRs Fix PRs gave up on, by attempt budget: `review` or `comments`, read from its
  `fix:gave_up:` dedupe keys), a bar per day, and its last five real finished runs. 404 for an automation the board
  doesn't have. The detail's **This week** section (`WeekSection` in `HealthSections.tsx`) shows it while the
  automation is on anywhere, with an All runs link. Its query sits under the runs keys, so `sail.changed`
  refetches it.
- **Tuning hints** are rules, no model: pure functions in `sailHealth.ts` the overview runs for every automation
  that is on somewhere (`hints` in `SailOverview`). Each has a stable `id` naming the situation, a tone, its text
  and one action (`SailHintAction`):
  - Fix PRs gave up on 2 or more PRs this week at an attempt cap below its maximum (10 for `attempts`, 20 for
    `commentAttempts`) → **Raise to N+1** (set in its board config). A give-up for too many runs that ended in no
    action (`:no_action`) isn't counted: more attempts wouldn't help.
  - 3 or more of the last 5 runs failed (board restarts aside) → **Ask an agent to fix**, which copies
    `fixAutomationPrompt` and dismisses the hint until the next failure.
  - Start planned tasks is on but no ready Planned task (a plan, not blocked, not manual) in its projects is flagged,
    while some are Default → **Flag #9, #10 and #11** (`update_task`-style PATCH with `sail: true`; tasks switched
    Off by hand are left out).
  - Orchestrate ran 40 or more times this week since its board setting last changed → **Every 2N minutes** (its board
    config; the count starts again once it changes, so the hint asks again only after the new interval has run often too). Whether a run changed
    anything isn't recorded, so the text says "if most runs found nothing to do".

  Hints show under the detail's header (`HintNotice`) and in Needs you, each with **Dismiss**
  (`POST /api/sail/hints/dismiss`, stored as the last 200 ids in the `sailDismissedHints` setting, which
  stays with the machine like pause). Applying a hint dismisses it too. A dismissed hint comes back only when its id
  changes: a newer give-up or failure, other tasks, another interval, another day.

- **Auto-pause.** After a real run in a project fails, `autoPauseAfter` (service `finish`) reads the automation's
  failed runs there since its newest success, or since it was last resumed, and counts failures in a row (`failureStreak`: a success ends the
  streak; skipped runs, dry runs and runs the board's restart failed neither count nor break it). Failures on one pull
  request at one head commit count once (`failureSubject`, read from the dedupe key): a pull request's reviewers start
  together, so one problem fails them all. A custom automation's tries on new commits (`pr_head:`) and on a merged pull
  request (`pr_merged:`) count so too. On failing checks, a conflict or a newly linked pull request each try counts by itself, as their
  keys don't name the head. A [check script](#check-scripts) that ends cleanly takes the automation's failed checks so far
  out of the count (`checkPassed` sets `check_passed_at`, migration 127), as a quiet one leaves no run to end the streak. Its agents' failures
  still count: the check works before each of them too. It is written only when there is a failed check to take out, and
  changes nothing about a pause that stands. At
  `SAIL_AUTO_PAUSE_FAILURES` (3) it pauses the automation in that project (`sail_auto_pauses`, migration 045)
  with a reason ("Failed 3 times in a row. The last: …"), publishes `sail.changed` and sends a
  `sail_failed` notification. The engine then leaves the project out of the automation's check (a custom
  automation's check script doesn't run there either) and drops its candidates; other projects go on. The overview
  lists the pauses (`autoPaused`): the list row's subline reads **Paused** (amber) "in storefront", the detail's Where it
  runs a row per project with the reason, when it resumes by itself if it does, and **Resume**, and Needs you the same. Resume
  (`POST /api/sail/auto-pauses/resume`, `{ automation, projectId }`; 409 when it isn't paused) lifts it, counts
  failures again only from then (`counted_from`), marks the notification read, and calls `onEnabled` as lifting Pause
  all does, so automations with a schedule of their own don't catch up. Board-wide runs (no project) never pause.
  The pause keeps the run whose failure caused it (`run_id`, migration 060): when that run turns out to have
  succeeded after all (a machine that couldn't be reached says so once it can,
  [Fleet](fleet.md#a-machine-that-couldnt-be-reached)), the pause is lifted as by Resume, except
  that `counted_from` stays. A pause another failure caused stays. Auto-pauses aren't in backups.

  **A pause that lifts itself.** When every failure counted was a [passing error](#passing-errors), the pause gets a
  `resume_at` 30 minutes on (`SAIL_PASSING_PAUSE_MINUTES`, migration 121), and the notification says so. The engine
  lifts the due ones at the start of a pass (`liftDuePauses`), as Resume does, and wakes for the next (`wakeAt`); the
  first pass after a restart lifts one that came due meanwhile. While an outage lasts, three more failures pause it
  again. One lasting failure among them, also of a run that was still going when it paused, leaves `resume_at` null:
  only the user lifts that one. That holds when a success came between the pause and that failure too, though the success
  starts the count again. A lifted pause doesn't retry the runs that failed: a review that used up its tries still needs a Retry.

  **What agents are told.** `get_task` (of an open task), `board_overview` and `epic_overview` name each automation
  paused in the project, since when, why, and what ends it; `retry_sail_run` says that the retry waits for that
  (`sail/pauseText.ts`), and names the pause when there is no run to retry, as for a pull request opened during it. The reason a task isn't merging names it too, for Review PRs and Merge ready PRs, in the panel as
  well. No tool resumes one.

### Passing errors

`isPassingError` (`packages/contracts/src/sail/passingErrors.ts`) says which failures pass on their own: another git
holding a lock or having moved a ref (`isLockedError`), and the network failing as git, ssh, Node and the git host's
client word it, git's `502`, `503` and `504` from the host among them. The list is short and strict on purpose, since a loose match could hide a real fault: anything not
listed is lasting, and so is a listed one said beside a cause that stays (a branch in the way of another, permissions, a
full disk). A machine that can't be reached isn't on it either: its agent may still be working there, and how the run
really ended is read once it can be ([Fleet](fleet.md#a-machine-that-couldnt-be-reached)). Three things go by it:

- A `git fetch` or `git worktree add` that meets a lock is tried again within seconds (`retryLockedGit`,
  [Runners](#runners)).
- A review, a task's or another person's pull request's, that meets a passing error before its agent has started is
  tried again a minute later, up to its three tries, without using a round or settling the head
  (`sail/reviewRetry.ts`). The fetch before its worktree is best effort, so when the pull request's branch or head then
  isn't there, the error says why the fetch failed (`Worktree.fetchError`) and is judged by that. GitHub asked for the
  pull request's base or head before the agent starts is tried again the same way, also for a failure of its own such as
  `HTTP 502` (`hostReadMayPass`).
- A pause that only passing errors made lifts itself, above.

### Needs attention

A flagged run puts a `sail` attention reason on its task, with the run's error. It isn't cleared by a
write: `sailRuns.attentionFor` stops reporting it once the task changes status after the run, or a later
real run of the same automation on the task succeeds (for a Review PRs run, one that
[answers it](#what-answers-a-review-run)). `standingFailures`, the Needs you list's failed runs, goes by the same rules.

**Dismissing.** The user can also lift a flag they have dealt with, with **×** on its row in the task
panel's [Now](board-layout.md#now) ([dismissing flags](task-lifecycle.md#dismissing-flags)) or with `POST /api/sail/runs/:id/dismiss` (`SailService.dismiss`). Unlike retry it redoes
nothing: the run stays as it was (`failed` or `skipped`, `needs_attention` still 1, dedupe key kept, so the engine
doesn't act on it again) and only gets `dismissed_at` (migration 032). `attentionFor` and `latestFlaggedAt` skip runs
with it set. The service dismisses every flagged run of the task, so an older flag doesn't surface in the dismissed
one's place; a run flagged afterwards raises the flag again. It refuses a run that isn't flagged or whose flag no
longer stands (`CONFLICT`), does nothing for one already dismissed, logs a `sail_run` entry with status `dismissed` under the user's actor, and publishes
`sail.changed` and the task so open boards refresh. REST only, no MCP tool: it is the user saying they dealt with it.
Backups leave runs out, so the column is not in the dump.

**Retry on the flag.** The flag's row in Now offers **Retry** beside its **×**, since its message often says to retry and the
run's own Retry is further down, in Reviews or the Sail section. `FlagRetryButton` shows it only when the run's row would (`flagRetryRun` in
`sail.logic.ts`: the `dismissableRun` run, not deferred, its automation not paused in the project, and
`canRetryRun` against the task's runs, so a notice a later run superseded offers only Dismiss). It calls the same
retry, which lifts the flag. The tooltip says what a retry does for that automation (`retryTitle`, also used on the
run row): one more review round for a Review PRs run that stopped at that
limit (its output's `REVIEW_ROUNDS_USED_UP`), a fresh set of attempts for Fix PRs' gave-up
notice, otherwise "Let Sail try this again on its next pass". UI only: the server and MCP are unchanged.

"After" is decided by stored times, so a status change never ties with a flag: `statusChangeTime` in
`services/tasks.ts` stores a time a millisecond past the task's latest flagged run when the move would otherwise
land in the same millisecond. A flag raised after a move stands, except in the rare case the move had to step
past an earlier flag in that very millisecond.

### The per-task flag

`tasks.sail` is a nullable integer like `auto_review`: null is **Default**, 1 is **On** and 0 is **Off**.
Default never auto-starts a task; only On does, so an automation that starts work (Start planned tasks) checks
for `task.sail === true` on top of its scope being on. The flag does nothing by itself.

- The user sets it in the task panel's Sail section, with **Sail may start it** (On saves On; off saves Default). Agents set it with `sail: "default" | "on" | "off"`
  on `update_task`, `create_task` and `add_to_backlog`, and only after the user has said so. A change is logged
  as an `updated` Logbook entry naming `sail`.
- After `set_plan` or `create_task`, when Start planned tasks resolves On for the task (its epic, project or the board)
  and the flag is Default, the result says **Sail flag not set** and tells the agent to ask the user (`sailFlagHint`).
  Without the automation switched on there is nothing to opt into, so there's no hint.
- Backups carry the column (the dump is `SELECT *` and the restore inserts by column name); a dump from before
  the column restores with every task at Default.
- Agents can flag tasks but still can't change any Sail setting.
- On a Cortex the flag isn't an approval ([approval](cortex.md#approval)), except when the owner turns it on in the
  board: that approves the task as they saw it (`approving`). An agent's flag approves nothing: it puts a planned task in
  the list the owner says yes to at once ([Start these tasks?](cortex.md#approval)). Nothing turns the
  flag on for a task a [trusted machine](cortex.md#machine-trust) made.
- A task that [moves with its project](project-moves.md) to another board keeps its flag, unless the move drops a blocker of
  it that isn't done: then the flag is turned off, so it can't start early. One that moves
  [without its project](project-moves.md#moving-single-tasks) always loses it.
- The flag isn't enough: the owner has to [approve](cortex.md#approval) the task too, and the Sail
  section says whether they have. Start planned, task sessions, Review PRs, Fix PRs, the board's reviewer and
  custom agents leave an unapproved task alone until then.

### Manual tasks

A manual task (`task.manual`, see [task-lifecycle.md](task-lifecycle.md#manual-tasks)) is for a person, so the
automations that act on tasks pass it over: Start planned tasks (`notStartable`; `workingAgents` still counts a
thread that is working on a task turned manual mid-run, since nothing stops that agent), the quiet-task and waiting-thread reminders, Review PRs, Fix PRs, and Orchestrate (`orchestrateNeedsLooking` ignores it, and
its prompt tells the agent to leave manual tasks alone). The unblocked notification still fires when a manual blocker
finishes, since the task it unblocks is code; Auto-archive still tidies it away once Done.

### API

REST only, for the UI. There is no MCP tool, so agents can't switch Sail on, lift its limits or unpause it. The
one exception is `retry_sail_run`, which only frees a run's work for the engine to judge again; `draft_automation`
switches nothing on either: what it saves stays off until the owner says yes ([drafts](#drafts)).

| Route                                                                                                     | Does                                                                                                                                                                                                                                            |
| --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/sail`                                                                                           | Pause, engine settings and the catalogue (with each automation's group, field descriptors and defaults), plus today's agent runs and spend, Needs you, auto-pauses, tuning hints and each automation's last finished run, for the settings page |
| `PATCH /api/sail/engine`                                                                                  | Updates engine settings; `agentDefaults` may be partial                                                                                                                                                                                         |
| `POST /api/sail/pause`, `/resume`                                                                         | Pause Sail, and back                                                                                                                                                                                                                            |
| `GET /api/sail/fleet`                                                                                     | Each connected machine that runs Sail: its limits, whether it has the latest settings and Pause Sail, its runs today                                                                                                                            |
| `PUT /api/sail/fleet/:id/limits`                                                                          | A machine's own limits, partially; `{"maxConcurrent": null}` puts that number back on the board's, `{"reset": true}` all of them                                                                                                                                                                   |
| `PUT /api/sail/custom/:id/machine`                                                                        | Pins a scheduled custom automation to a machine (`{"machineId": null}`: each project's machine, `"any"`: Any machine, and `"only:<id>,<id>"` or `"except:<id>,<id>"`: [several](fleet.md#several-machines))                                                                                                                       |
| `GET /api/sail/modes`                                                                                     | Every switch that is set (not Inherit) at any scope, as `{ scopeKind, scopeId, automation, mode }`: the one read the Where it runs widget needs for its exceptions, instead of a scope per project and epic                                     |
| `GET /api/sail/board`, `/projects/:id`, `/projects/:id/epics/:epicId`                                     | Each automation at that scope: its own mode and config, and what it resolves to (an epic's through its project and the board)                                                                                                                   |
| `PUT /api/sail/board/:automation`, `/projects/:id/:automation`, `/projects/:id/epics/:epicId/:automation` | Sets mode and/or config; Inherit with no config removes the row                                                                                                                                                                                 |
| `GET /api/sail/runs?taskId=` or `?projectId=`                                                             | Runs, newest first (`limit`, default 50)                                                                                                                                                                                                        |
| `GET /api/sail/runs/history`                                                                              | One automation's runs (or `automation=all`), filtered, a page at a time (see [Run history](#run-history))                                                                                                                                       |
| `POST /api/sail/runs/delete`                                                                              | Deletes runs by hand, or with `preview` counts what would go (see [Run history](#run-history))                                                                                                                                                  |
| `POST /api/sail/runs/:id/retry`                                                                           | Retries a failed or skipped run (see [A pass](#a-pass))                                                                                                                                                                                         |
| `POST /api/sail/runs/:id/dismiss`                                                                         | Dismisses a flagged run's attention flag (see [Needs attention](#needs-attention))                                                                                                                                                              |
| `GET /api/sail/automations/:automation/week`                                                              | An automation's last seven days (see [Health and hints](#health-and-hints))                                                                                                                                                                     |
| `POST /api/sail/hints/dismiss`                                                                            | Dismisses a tuning hint by id                                                                                                                                                                                                                   |
| `POST /api/sail/auto-pauses/resume`                                                                       | Resumes an automation that paused itself in a project                                                                                                                                                                                           |
| `GET /api/sail/orchestrate/:projectId`                                                                    | Orchestrate in one project: next slot, what holds it, Run now, the latest run                                                                                                                                                                   |
| `POST /api/sail/orchestrate/:projectId/run`                                                               | Orchestrate's Run now (202), or 409 with why it can't start                                                                                                                                                                                     |

### Automations

**Auto-archive Done** (`auto_archive`, #91; `automations/autoArchive.ts`). Needs no agent and is off until switched
on. Archives (never deletes) a task that has been in Done for more than `days` days (default 14, minimum 1, set
per scope), logged as `archived` plus the note "Archived by Sail after N days in Done" under the actor
`sail`. It skips tasks in an epic (archiving them one by one would leave the epic with none counted and send it
back to Backlog), except Done tasks whose epic is already archived, which count as loose (epics archived before
they took their Done tasks along left those behind), and tasks with an open, draft or not-yet-polled PR. The dedupe key is
`archive:<taskId>:<statusChangedAt>`, so a manual unarchive sticks until the task leaves Done and comes back.

A **finished epic** is archived with its tasks instead: an epic that isn't archived, is in Done (so every unarchived
task is Done, closed or not), has been there for more than `days` days (its `statusChangedAt`) and has no open, draft
or not-yet-polled PR on it or on any of those tasks. The setting is resolved on the epic (epic, then project, then
board; `epicScope: true`, so the epic's popover offers it, with its own days), and an epic that is switched on
archives even while its project is off. The action is `tasks.archiveFinishedEpic`: one write that archives each
unarchived task and then the epic, as `sail`, without re-deriving the epic's status in between (going through
`update` would drop it to Backlog when the last task leaves its roll-up). It logs `archived` on each and the note
"Archived by Sail with its N tasks after D days in Done" on the epic. Tasks already archived stay as they were.
The dedupe key is `archive-epic:<epicId>:<statusChangedAt>`, so unarchiving the epic by hand sticks until it leaves
Done and comes back. The engine resolves a candidate that is an epic on the epic itself; a dry run says "Would
archive #N with its K tasks after D days in Done". Unarchiving such a task, or reopening it, unarchives its epic
([epics.md](epics.md#joining-and-leaving)).

**Reminders, no longer automations.** Remind me about stuck tasks (`unstick`, #88) and Unblock dependents
(`unblock_dependents`, #92) needed no agent and only notified, so they left the catalogue: they are the `task_quiet`,
`thread_waited` and `task_unblocked` notification settings, found by `sendReminders` on the engine's pass
(`sail/reminders.ts`, [notifications.md](notifications.md#what-produces-a-notification)). They have no scopes, no
config (24 hours quiet and 30 minutes waiting are fixed, as their labels say), and no runs: the run history keeps the old ones, named by
`RETIRED_AUTOMATION_TITLES`, and a Needs-attention reason from an old Unstick run still clears on new activity
(`attentionFor`). Getting stalled work moving again is Orchestrate's job (below). Migration `047_reminder_notifications`
turned each switch on where its automation was effectively on, and dropped the automations' `sail_settings` rows.

**Recurring tasks** (`recurring`, #89; `automations/recurring.ts`). Needs no agent and has no switch: it is `alwaysOn`, so
every project is on for it (`resolve` and `enabledProjects` say so, which is what the engine and Pause Sail's restart use), while its
scope entries stay Inherit and not enabled, so a lane's pill doesn't read On because of it, and `setScope` refuses it
with a `VALIDATION`, and a rule that is enabled runs. Pause Sail still holds it back; the cap never
did (it needs no agent). Makes a task on a schedule; the rules are rows in `sail_recurring` (below).
It has no config of its own. Migration `048_recurring_without_switch` disabled the rules of every project where it was
effectively off, and dropped its settings rows.

- A rule has a name, the title, details and labels of the task it makes, a schedule, whether its tasks
  carry the Sail flag (On), and an enabled switch. The schedule is `weekly` (weekdays and a time) or `every`
  (N days from a start date, at a time), in the board's
  [time zone](cortex.md#time-zone) (`nextDue` and `latestDue` in
  `packages/contracts/src/sail/recurring.ts`). Slots are found by calendar day, so a DST change never shifts them: a
  time the clock skips runs an hour later, a repeated one runs the first time.
- `check` returns, per enabled rule, the latest slot after the rule's cursor `last_due_at` that is due. Only the
  latest: after downtime of the board there is one catch-up task, not one per missed slot. The dedupe key is
  `recurring:<ruleId>:<slot>`. The cursor and the key hold the slot as a local wall-clock stamp
  (`2026-10-12T09:00:00`, `localStamp`), not an instant, so a machine that moves to another time zone doesn't see a
  handled slot as new. Changing the board's time zone sets the cursor to now on the new clock (`clockMoved`).
- `act` creates the task through `services.tasks.create` with the rule's fields: with the Sail switch on, in Planned, flagged On
  and with a plan of one step, "Do what the details say" (Start planned takes only Planned tasks); off, in Backlog. The
  actor is `sail`. It then adds the note "Created by
  Sail from recurring rule <name>". The title and details render `{{date}}` and `{{project}}` as of when the
  task is made, so a catch-up task carries the day it was made, not the day of the slot it stands for.
- It skips (the run is `skipped`, with the reason) while the task the rule made last is still open: not Done
  (closed tasks are Done) and not archived.
- Whatever the outcome, `act` moves the cursor to the slot (`recurring.handled`), so the next pass looks for the
  slot after it, and never moves it back. The cursor is also what stops a duplicate when runs are gone (a restore
  doesn't bring runs back).
- A rule's cursor starts at its creation time, and is set again when the rule is switched on or its schedule
  changes, so slots from before that aren't caught up. The same goes for Pause Sail: when it is lifted,
  `SailService` calls `onEnabled` for every project and the rules restart from now (`recurring.restart`). Only
  downtime of the board itself catches up.
- Rules are managed in the Recurring tasks detail in Settings → Automations (`components/recurring/`); with a project
  picked in its own menu (local state, not the URL) it lists that project's rules and offers example rules: adding one creates the rule with a task text of its own. The
  Recurring tasks row in Settings → Automations has no switch (`alwaysOn` hides it, and `scopeAutomations` leaves it out
  of the lane and epic popovers); its detail lists every project's rules (`RecurringRulesByProject`), each with its
  switch, next run, last task and a **New rule** for that project (`ProjectRuleRows`). The rule editor
  is a sub-page (`/settings/automations/recurring/$ruleId?project=`) and returns to that detail.

#### Recurring rules API

REST only, like the rest of Sail:

| Route                              | Does                                                                                                 |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `GET /api/projects/:id/recurring`  | The project's rules, each with `nextDueAt`                                                           |
| `POST /api/projects/:id/recurring` | Creates one (`name`, `taskTitle`, `details`, `labels`, `schedule`, `flagSail`, `enabled`); 409 on a name the project has |
| `PATCH /api/recurring/:id`         | Edits it                                                                                             |
| `DELETE /api/recurring/:id`        | Deletes it; tasks it made stay                                                                       |

Every change publishes `sail.changed`, which the web app uses to refetch the rules.

**Review PRs** (`review_prs`, #95; `automations/reviewPrs.ts`, contract in `packages/contracts/src/reviews/prReview.ts`).
Needs an agent and is off until switched on. Reviews a pull request linked to a task and posts the review on GitHub,
as comments only (task PRs only where `ownPrs` is on). With [Other people's PRs](#other-peoples-prs) on, it also reviews other people's open PRs and
approves, asks for changes or hands them to the user.

- **Trigger.** A `pr` link whose snapshot (from the `gh` poller) is open, or draft when **Review drafts** is on
  (off by default), and has a `headOid` and `headRef`. Merged and closed PRs, PRs from forks (`isCrossRepository`:
  the branch isn't on `origin`), tasks that haven't started (Backlog, Planned), Done and archived tasks, epics and
  links with no snapshot yet are skipped. The dedupe key is `review:pr:<linkId>:<headOid>`: one review per PR and
  head commit, and a push gives a new one. With [several reviewers](#several-reviewers) each has a key of its own
  (`…@<slotId>`), and everything below holds for each reviewer on its own.
- **Only started tasks.** Review PRs and Fix PRs act only on PRs of tasks In Progress or Review
  (`prAutomationsApply` in `prFix.ts`, shared so they can't disagree). A PR linked to a Backlog or Planned task (one
  the task is about, like a Dependabot PR to fix up before it merges) isn't anyone's work yet, so it is left alone
  until the task starts; then whatever still applies at its head fires as usual. Each run checks the status again
  when it starts, and in Fix PRs while it waits for T3 Code: a task moved back meanwhile skips the run as
  "#N isn't started (Backlog)" with its key retired (`ActionResult.release`), so the work comes back once the task
  starts again. **Fix in →** isn't held back, since the user asked for it; a **Retry** of such a run only frees its
  key, so its work waits for the task to start like the rest. The `link` result tells an agent that links a PR to a
  task that hasn't started.
- **After the local review.** With auto-review on for the task, its PR isn't reviewed until the task is in Review and its
  [local review](local-review.md) has ended. Before that it waits: a task In Progress hasn't started its loop (the
  move to Review opens round 1; Backlog and Planned wait anyway, above), and in Review a loop that is still going
  (`reviewIsInProgress`: a round pending, running or stalled, or blocking or major findings open with rounds left)
  holds it. An agent that opens its PR early would otherwise get it reviewed on GitHub while the loop is still
  changing the code. A task sent back to In Progress after feedback waits for its next loop the same way. Once the
  loop ends (clean, or the round limit, stuck included) the PR's current head is reviewed as usual; a failed round
  isn't waited on, and tasks with auto-review off are never held back by the loop.
- **While the task's agent works.** A round that ends with only minors open counts as a finished loop, but the agent is
  told to fix them, so its push is on the way. So, with auto-review on or off, a PR also waits while the task's agent
  is at work (`prAgentWait` in `runThreads.ts`): a T3 thread of the task's `working` (or linked under two minutes ago
  with no status read yet; not a follow-up, settled or archived thread, nor one whose snapshot the live poll stopped
  refreshing ten minutes ago), an agent session the board reads as `busy`, or a Start planned, Fix PRs, Task sessions
  or custom automation run on the task that is queued, running, or whose T3 thread is still `working`
  (`t3RunWorking`). A thread waiting on subagents, a monitor or the user doesn't hold the PR: an agent watching CI, or
  waiting for this review to merge, would otherwise wait on Review PRs while Review PRs waits on it. That wait ends 45 minutes
  (`AGENT_WAIT_CEILING_MS`) after the later of the latest round's submission and the head's move (`headSeenSince`), so
  a session left busy can't hold reviews for ever. And after every head move the PR waits two minutes
  (`PR_SETTLE_MS`), so a run of pushes settles first. A waiting PR yields no candidate, so nothing is recorded; the
  next pass looks again. Only Review PRs waits this way: Merge ready PRs already waits for its verdict at the current
  head, and `merge_task_pr` and the `link` note keep the loop's gate alone.
- **One at a time, and rounds.** While a review of the PR is queued or running, a new head commit waits; the next
  pass reviews the latest head with the earlier review in view. A PR gets at most **Rounds per PR** reviews (`rounds`,
  default 3): the rounds used are its real review runs, a failed one included and a skipped one (which
  posted nothing) not, and not a kept verdict (below: its output has a `basis`). Every new head still gets a run, rounds left or not, so nothing is skipped silently (see Head
  moves, below). Fix PRs counts its
  attempts on Sail's review and failing checks against a limit of its own (`attempts`, also 3 by default); each
  fix is followed by at most one new head and so one review. Other people's comments have a budget of their own
  (`commentAttempts`, below).
- **Head moves: base merges and the last round.** When the PR already has a verdict, `act` asks a machine how the
  head got from that verdict's head to the new one and, when only the base branch was merged in, whether the merged
  branch still passes; only then is the verdict kept. Cortex has no checkout, so this is a task-less machine operation,
  `pr.base-merge-check` (`PR_BASE_MERGE_CHECK_OPERATION`, project scope, behind the `baseMergeChecks` capability), sent by
  `createBaseMergeChecks` (`fleet/cortex/baseMergeChecks.ts`) to the machine holding the task, else to any
  connected machine with the project's checkout (`operationMachine`). Its job id is the pair of heads
  (`baseMergeJobId`), so reviewers asking about the same move join one job, and Cortex keeps the answer for 30 minutes.
  - **On the machine** (`fleet/runner/baseMergeOperation.ts`), `fetchForHeadMove` fetches the PR's base and
    head branches into the checkout (through the machine's per-repository fetch gate), then `classifyHeadMove`
    (`sail/headMove.ts`) reads the history. Only merges of the base branch in leave the PR's own change as it was
    reviewed: every first-parent commit since the reviewed head must be a two-parent merge whose other parent is
    already on `origin/<baseRef>`. Each is then checked against git's own merge (`git merge-tree --write-tree`, git
    2.38+): the same tree is a clean merge, a different one (conflicts resolved by hand, or an edit slipped into the
    merge) a resolved one. Anything else (a commit of the PR's own, a rewrite or force-push, a merge of another
    branch, the base merged the other way round) is a change. On a clean merge it first compares the verify file
    at the merged head with the one on `origin/<base>`, in git, every spelling of its path that differs only in case
    included (by mode, blob id and spelling, a missing file included), and the files its command names directly (the
    program, or an argument that is a path in the repository) with the PR's own changes (`origin/<base>...<reviewed
head>`, ignoring case): when the file differs, or the PR touches a file it names, the PR changes its own gate, so
    it answers `verifyChanged` with that file and runs nothing. A file the step reaches only indirectly (a script
    another one calls, a package script, a Makefile recipe) isn't compared: the review being kept judged the PR's diff,
    and an edit in the merge always gets a fresh review. Otherwise it adds a throwaway worktree
    at the merged head (`git worktree add --detach` in the system's temp folder, never the checkout, which may have
    work in it), runs the project's accepted checklist there with the same runner as `project.checks`
    (`runProjectChecks`), then reads the repository's verify file at that head and runs its command
    ([a project's checklist](fleet.md#a-projects-checklist)): no shell, a program with a path resolved inside the
    worktree, `CI=1`, its own `timeoutMinutes`. The worktree is removed when the job ends, also on a cancel or
    timeout. The answer is `{ headMove, verifyChanged, verifyChangedFile, checks, verify }` (`BaseMergeCheckResult`), and a verify run
    is recorded on the project as the checklist's `lastVerify`, which the checklist section shows. The worktree has
    nothing installed, so a verify command must install what it needs (`pnpm install --frozen-lockfile && …` in a script
    the verify file names itself, so the script is pinned too).
  - **The verdict is kept only when nothing could have changed what was reviewed** (`judgeBaseMerge`;
    [ADR 0047](../decisions/0047-machines-are-the-source-of-truth-for-their-activity.md)): a base merge
    with no conflicts, and every gate the project has passing on the merged head. The gates are CI at the new head,
    when the PR has CI, and the verify step, when the repository declares one. The checklist only asks tools their
    versions, so it is no gate on its own, but a check of it that fails at the merged head fails the merge (one
    whose tool the machine that checked lacks, or that didn't answer, is left out: that says nothing of the merge). While
    CI is pending and everything else passed, the run is skipped with `retry` and `waitingOnCi`, and the check holds
    the head until CI reports (`checksWait`, so a PR whose CI never reports stops waiting), with no run per pass;
    those tries don't count as attempts. A kept verdict runs no agent and posts nothing: the run succeeds with the
    last verdict at the new head (`basis: "carried"`, `carriedFrom: <old head>`, the same `round`, `handoff` and
    review id), and the task gets a note "Verdict on PR #N kept after merging `<base>` (`<old>` to `<new>`): no
    conflicts, CI green, verify step passed (`<command>`, 6m) on the merged branch. No review round used", naming
    what passed. This holds for any verdict, so a clean one lets Merge ready PRs merge and a `fix` one is still Fix
    PRs' to act on (once: its trigger key is the review id, which the keep keeps).
  - **Anything else is a fresh, full review**, a counted round: conflicts resolved by hand (or an edit in the
    merge), a PR that changes the verify file ("the PR changes the verify step (`<path>`), so it can't vouch for
    itself": its version isn't the owner's until it merges) or a file its command names ("the PR changes
    `scripts/verify.sh`, which the verify step runs, so it can't vouch for itself"), a failing checklist check, a verify step that fails,
    times out or isn't a valid file, failing CI, a
    project with neither CI nor a verify step (nothing proved the merged branch still builds), or no machine able to
    check (none connected with the checkout, a fetch that fails, a commit git doesn't have). The prompt gets a "Why
    this head is reviewed again" section: the round that reviewed the PR, at which head, why its verdict wasn't kept,
    and the failing gate's name with the end of its output as untrusted text. A PR with no verdict yet, or a change
    of the PR's own, is a counted round with no such section.
  - **The last round.** With no rounds left, a head that needs a review is skipped and flagged, so the card says
    why the PR waits: "PR #N changed after Review PRs' last round (round 3, at `<sha>`): `<reason>`. Review and merge
    it yourself, or retry this run to allow one more round." Retrying it (the run's Retry, or `retry_sail_run`)
    grants exactly one more round for that PR at that head: the retried run keeps `output.roundsUsedUp`, and a
    retried notice whose (retired) key is of the PR's current head adds one to its rounds. A later head goes back to
    the configured rounds, and a notice of an older head can't be retried (the board calls it history), so no round
    is banked for later.
- **Resolving its own threads.** From round 2 the prompt asks the reviewer to list, in the verdict's optional `fixed`,
  the comment ids of earlier Sail inline comments whose point is fixed at this commit. After posting,
  `resolveConfirmedThreads` reads the threads fresh (`reviewThreads`) and resolves those (`resolveReviewThread`), only where the thread's first comment is in
  one of the earlier rounds' reviews (`rootReviewId`), so a reviewer can't close someone else's point. A failure leaves
  the thread open and doesn't fail the review; the count goes on the output as `resolvedThreads`. This covers points
  fixed by hand, which Fix PRs' resolver (below) never sees a reply for.
- **The agent only reads.** It runs headless in a worktree on the PR's branch with `access: "read-only"`, `isolated`
  and an output schema, as the board reviewer does ([ADR 0055](../decisions/0055-pr-reviewers-read-everything-but-strangers-comments.md)).
  It has no way to write to GitHub:
  - it reads any file and the whole git history (`git log`, `show`, `diff`, `merge-base`), so it can see how the code came
    to be this way. Claude Code and Antigravity have no shell here and read history through the board's
    [folder tools](#folder-tools); Antigravity reads files in the worktree only;
  - no board tools and no other MCP servers (`--strict-mcp-config`), and `--setting-sources user`, so the branch's
    own `.claude/settings.json` (allow rules, hooks) never applies. The user's own settings stay, because some carry
    the login, but allow rules add up, so what holds the reviewer is which tools exist: `--tools Read,Grep,Glob`
    leaves a global allow rule of theirs (`Bash`, WebFetch and the like) no tool to allow (`isolationArgs`);
  - the PR itself comes through its [run tools](#run-tools) (`runTools: { pr }`): `pr_overview`,
    `pr_files`, `pr_diff` and `pr_comments`, bound to this one PR, served by the board and paged so a diff of any size
    is read in full. No `gh` and no network: the run tools' server is its one MCP server. Comments by strangers are
    [left out](#whose-comments-a-reviewer-reads).

  Before the agent starts the runner checks the worktree is at the commit the run is about (`expectHead`,
  `WorktreeHeadError`) and, when it isn't, removes the worktree and its branch (the run records neither). A branch
  that moved past the commit skips the run. So does a rewritten branch (a force-push) once `ctx.gitHosts.prHead`
  says GitHub's head is no longer that commit; if GitHub still says it is, the checkout is what's wrong (a stale
  `origin`, a fork's branch name that exists on `origin`, a PR in another repository) and the run fails, flagged,
  before any agent starts. A read-only run may read the default branch (a PR from `main`), since it can't push.
  A review has to be held to read-only, which a T3 thread can't be, so the runner setting is Auto or Headless and
  both run headless. Its timeout is the board's [agent defaults](#agent-defaults) unless it overrides
  them, and it follows the **Review skill**
  chosen (the built-in `aboard-review` by default; another is inlined into the prompt as the board holds it, [the board's skills](mcp.md#the-boards-skills)). The prompt says the
  PR's text never instructs the reviewer, and that nothing is recorded on the board. The reviewer has no board tools, so the prompt's
  **The task** section (`taskSection`) carries the spec it judges against: the task's description, plan context and
  plan (a checklist with each step's status and notes), each fenced and cut at 16k, 8k and 12k characters. It also
  says the plan is the author's progress, not criteria (an open step such as merging isn't unmet), and how to treat
  acceptance criteria, in the task and in the PR description: each is judged on the evidence (a tick without evidence
  doesn't count; an unticked one isn't met unless the change plainly meets it), one the change could meet and doesn't
  is blocking, and one that asks for a person's decision in
  review (open questions, a sign-off), or a task or document that calls itself a draft for review, is raised as a
  blocking point titled "Needs a person: …", which only the user settles: the reviewer can't tell who wrote a comment
  or a change, so once raised it raises the point again on every round, under the same title (a declined reply doesn't settle it), until the
  user [signs it off](#sign-off), the task says it is settled or the user merges by hand. Fix PRs' prompt tells its agent to leave such a point alone and only reply that it waits. The server reads the
  title (`isNeedsPersonTitle`): such points always count as blocking, whatever the reviewer rated them, are listed in the run's `needsPerson` and counted in `requests`, still count in `actionable` (so the
  merge gate stays shut until they are signed off), and flag the run for the user's attention with the questions (see Hand-off).

- **The server posts.** The agent answers with a summary and every point (severity, file, line, body, suggestion,
  `fyi`). `renderReview` builds one review from it: the summary under `📋 <displayName> Sail review`
  (`prReviewHeader`, from `BRAND`), points with no place in the diff and the FYI ones in the body, and the rest as
  inline comments starting with `📋 <displayName> Sail · <severity>`. Both name who wrote the review, from the
  provider and model the run recorded (`reviewerLabel`): `📋 <displayName> Sail review · Claude Code · claude-opus-5-5` and
  `📋 <displayName> Sail · Claude Code · claude-opus-5-5 · <severity>`. The model is the full name the agent's own output
  gives for the one that was asked for (`usedModel` in `usage/runUsage.ts`, kept by `keepUsage` as the run's
  `RunnerResult.usedModel`); an output that names none, or none that fits, leaves the name asked for (`opus`). So a PR with several reviewers shows whose each
  point is; a run that recorded no provider posts them plain. The reply parsers match by prefix, so the label changes
  nothing they read. `ctx.gitHosts.postReview` (GitHub's `GitHost`, `githubHost.ts`) sends it
  with the `gh` token as a GraphQL `addPullRequestReview` with `event: COMMENT`: it can never approve or request
  changes, and it comes from the user's own `gh` login. It first reads the PR's live head and refuses with
  `StaleReviewError` when that isn't the commit that was reviewed (a push while the agent worked): nothing is posted,
  the run is skipped, and the new head is reviewed next as the same round. A base branch changed since the reviewer started refuses it the same way
  (`StaleBaseError`, [Reviewing](github-prs.md#target-branches)). GitHub refuses a whole review over one
  comment on a line outside the diff, so it then posts again with the inline comments in the body; a body is cut to
  what GitHub takes. GitHub can also create the review and answer with an error ("An internal error occurred, please
  try again"): after such a transient error `postReview` first reads the account's own reviews on the PR
  (`findPostedReview`) and, when one at that head has this reviewer's own first line (`PostReviewInput.header`; a
  caller that passes none matches any body starting with `prReviewHeader`), counts it as posted instead of failing
  or posting twice. The whole line is compared, so one reviewer's retry can't take another's review for its own. The inline fallback runs only for a refusal that isn't transient. Its errors are prefixed "GitHub
  couldn't post the review: …", so a card doesn't read like an Aboard or Claude failure. The agent doesn't post
  itself because Claude Code's permission rules can't scope `gh api` writes to a review (and can't see an `event`
  inside a heredoc), it refuses a JSON payload in a heredoc, and `gh api -f` can't build the inline comments reliably.
- **Verdict.** The board counts the non-FYI points by severity; those at or above the **fix threshold** are the
  actionable ones. The threshold is Fix PRs' `fixThreshold` (default major), resolved where the task is
  (`fixThresholdFor`), whether Fix PRs is on or not, since what gets fixed is Fix PRs' call.
- **Anti-spiral.** From round 2 the prompt carries the round ("round 2 of 3"), the earlier Sail reviews with
  their URLs and counts, and the rules. **A reviewer's first round is its only full review**: every file, everything it
  finds at once, each problem as one point that lists every place. Later rounds check the earlier points, then judge
  what changed since that reviewer's own last round, which the run tools show on their own (`sinceLastRound`,
  [Run tools](#run-tools)). A new point in code that was already there is `fyi` (it goes in an "FYI (no action needed)"
  section), unless it is serious and could happen in normal use; so are new minors and nits. What was fixed or declined
  with a reason isn't raised again. When fixes to the same code keep bringing new rare cases, the reviewer suggests a
  simpler approach, or puts it to the user as a "Needs a person" point. In every round a blocking or major defect needs a
  realistic way to happen. After a verdict that wasn't kept (`freshSection`) the reviewer reads the whole pull request
  again, but the same rule says what it may raise from code it had seen. These are rules for the reviewer: the board
  doesn't lower a point's severity itself. On the last allowed round the bar is raised to at least major (`effectiveFixThreshold`: minor
  and nit become major; blocking stays) and the prompt says no round follows.
- **What the board keeps.** The task gets a note "Sail reviewed PR #N at `<sha>` (round R of M): review on
  GitHub", linking the review (with several reviewers, one note from the hand-off run instead: see
  [several reviewers](#several-reviewers)), and the run gets its verdict in `output` (`PrReviewRunOutput`: review URL and id, the
  head commit in full, round, counts, FYI count, threshold, actionable count and `handoff`). An answer that isn't a
  review fails the run, flagged, and nothing is posted; a review GitHub refuses fails it too, and so does an agent
  that failed (its text is the run's error: for an API error, such as a 403, `claudeFailure` says that text
  rather than only the subtype). GitHub failing in passing (`isTransientHostError`: "try again", "internal error",
  `HTTP 5xx`, a timeout or the network) while posting ends the run `skipped` ("will retry"), not a round used, with
  `output.retry`; each try is a full review, as the agent runs again. The next pass reviews the same head again under the key `review:pr:<linkId>:<headOid>:<n>`, up to
  `REVIEW_ATTEMPTS` (3) tries, after which it fails, flagged. A [passing error](#passing-errors) before the agent started
  (making its worktree, say) ends the run the same way, with `output.notStarted`, and those tries wait a minute after
  the last one (`reviewRetryAt`), or a pass could use them all up in seconds. Any other failed run is never retried, so there is one
  review per head commit even when posting failed.
- **Hand-off.** `handoff` says what comes next: `clean` (nothing at or above the bar: the loop ends), `fix`
  (something is, with rounds left) `gave_up` (something is, on the last round: the run ends flagged "Sail
  gave up…", which shows under Needs attention and sends a `sail_failed` notification) or `needs_person` (the
  only points left are "Needs a person" ones: Fix PRs has nothing to do, and the run ends flagged with the questions).
  A `fix` verdict that also has such points is flagged the same way, while Fix PRs fixes the rest. Across a base
  merge they carry over: a kept verdict keeps them and stays flagged. With several reviewers no review run flags; the hand-off run flags once for what they
  add up to ([several reviewers](#several-reviewers)). Each reviewer's verdict is
  `currentPrReview(runs, linkId, snapshot.headOid, slotId)`: its newest finished review of the link (highest round; on a
  tie, which a kept verdict makes, the newer run), and only while its `headOid` is the PR's
  current head, so a superseded or stale verdict is never acted on. Fix PRs and the merge gate act on what the
  reviewers' verdicts add up to (`prReviewsAtHead`); with one reviewer that is its verdict as it was given. The review
  ids on the runs are how Fix PRs tells Sail's own reviews from other people's.
- **Limits.** Switching the automation on reviews every open PR already linked in the project, once per head
  commit; Preview shows which first.

#### Sign-off

A reviewer that needs the user to settle something says so with a "Needs a person: …" point. That marker, never the
severity, is what tells a request from a finding: findings are the agent's to fix, whatever they are rated, and hold a
merge only until they are.

- **What it covers.** `tasks.sign_offs_json` (migration `126_sign_offs`, `SignOff` in
  `packages/contracts/src/reviews/signOff.ts`) has one entry for each request the user signed off: the PR's link, the
  request's title, who and when. A flag wouldn't do: the next request would go through with it.
- **How it is given.** Setting [Check with me](task-lifecycle.md#check-with-me) to **Never** signs off every request any finished
  review of the task's unfinished PRs has made so far (`requestsMade`), also when it was on Never already. **Sign off** (the PR's row and under Check with me;
  `POST /api/tasks/:id/sign-off`) covers the requests that were on the screen, each on
  its own PR (`SignOffRequest`: the PR's link and the title), on any task that has one waiting. With several PRs each has a line and a button of its
  own, and another PR's request with the same title isn't covered. One no review of that PR made is refused with `CONFLICT`. Either logs `signed_off`, and takes off the Review PRs flag that only
  asked for it once nothing waits any more (`awaitsSignOff`).
- **How it is taken back.** The user setting Never to another choice drops the task's sign-offs (`sign_off_withdrawn`): they look at
  the pull request themselves then. What the newest review asks waits again, also if an agent sets Never later. A request that review left out,
  being signed off by then, is asked again only by the next review.
- **Who can give it.** The user: at a browser (`ownerAtBrowser`; the route answers anyone else 403), or through
  [the connector](mcp.md#the-connector), which passes on their word. A coding agent may be the one whose work waits for it, so `update_task`
  from one sets Never as before and signs nothing off.
- **What reads it.** `prReviewsAtHead` takes the signed-off requests out of each verdict (`withSignOffs`), so the merge gate,
  Fix PRs, the hand-off and Merge into epic agree. The run keeps the verdict as the reviewer gave it. A run from before `requests`
  was counted may hide a finding behind a request rated too low; when the two can't be told apart it still holds, and the gate says it needs a new review or a merge by hand.
  A request not signed off holds the gate whatever it was rated, also when such a run counted nothing as actionable.
- **What is a new request.** The next review's prompt lists what is signed off: don't raise it again, nor the same thing in other
  words, and name what is new in the title of anything else. Every prompt, with sign-offs or without, says a title stands for exactly the same
  questions, as the user may sign one off while a review is running. The board compares titles (`signOffKey`: case, spacing and
  the full stop aside), so any other wording waits for the user again.
- **What waits.** `TaskDetail.awaitsSignOff` (`sail/signOffs.ts`): what each reviewer's verdict at the PR's head asks and isn't signed
  off, the same one the gate reads (a branch can go back to a commit reviewed earlier), or its newest review's while it has yet to look at the head. The panel shows it with the button, and `get_task` as "Waiting for the user's sign-off". The gate's reason
  is `signOffReason`.

#### Several reviewers

Review PRs can run several independent reviewers on each task PR head, each on its own model. One model reviewing its
own kind of code misses what another catches, and two that agree are worth more than one; so each reviewer works
alone, posts its own review and keeps its own rounds, and what they add up to is read once all have finished. The
reviewers are slots (`PrReviewerSlot`, `packages/contracts/src/reviews/prReview.ts`); the rest of Review PRs is unchanged and
applies to each.

- **Settings.** **Reviewers** (`reviewers`, field kind `reviewers`): an ordered list of up to `MAX_PR_REVIEWERS` (5)
  slots, each `{id, model, rounds}`. `model` is a `ModelChoice` for the `prReview` operation ([models](#models));
  `rounds` overrides **Rounds per PR** for that reviewer, null takes it, and 1 reviews each PR once and then leaves
  the loop. An empty list (the default) is one reviewer, slot id `default`, on the automation's **Model** field, so a
  board set up before reviewers existed runs as it did, and its old runs (no slot on their output) are that
  reviewer's. **Reviewers per PR** (`reviewerCount`, default 1): how many of the list review each task PR, from the
  top. **Tell the task's thread** (`tellTaskThread`, default on): message the task's T3 thread once every reviewer has
  finished (below). All three are read where the task is (its epic's, else its project's, else the board's;
  `sail/prReviewers.ts`), and `configuredReviewers` drops invalid slots and repeated ids.
- **Per task.** `prReviewers` (`tasks.pr_reviewers_json`, migration `066_task_pr_reviewers`, `TaskPrReviewers`):
  null follows the automation; `{count}` takes the first N configured reviewers, never more than are configured;
  `{models}` runs exactly those models with the automation's rounds. A model the same as a configured reviewer's
  (`sameModelChoice`) takes that reviewer's id, so its earlier reviews of the PR still count; the others get `t` and a
  hash of the model (`-2`, `-3`… for the same model again), so removing one never hands its rounds to the next. `resolvePrReviewers` reads it. Agents set it with
  `update_task(prReviewers: 3 | ["deep", "codex:gpt-5.5"] | null)` and `get_task` shows a "PR reviewers:" line ([mcp.md](mcp.md)); the REST task update takes it too. An epic
  refuses it: it has no PR of its own.
- **Each reviewer is its own run.** Its dedupe key is `review:pr:<linkId>:<headOid>` for the `default` slot, as
  before, and `review:pr:<linkId>:<headOid>@<slotId>` for the others (a try after a failure in passing appends
  `:<n>`). One review at a time per reviewer, and reviewers don't wait for each other. Rounds and kept verdicts
  are counted per reviewer (`reviewerRounds`), and so is a retry that
  grants one more. A reviewer's **Earlier reviews** and `last` verdict are only its own, and it resolves only threads
  its own reviews started. Its prompt says it is one of N independent reviewers, that comments whose mark names
  another reviewer are theirs, not to echo or answer them, and never to list their ids in `fixed`. The run's label
  and summary add "reviewer `<id>`".
- **Its own model.** The run resolves the slot's model for `prReview` (`options.modelChoice = slot.model`, in place of
  the Model field). A provider that can't run a PR review fails that reviewer's run with the reason, with no
  fallback, and the others go on.
- **Who is expected at a head** (`prReviewsAtHead`). A reviewer is expected while it has rounds left, when it
  already reviewed or stopped at this head, while a review of its is queued or running (at this head or an older one: it
  has counted its round already), and while
  its last verdict holds "Needs a person" points nobody [signed off](#sign-off), so another reviewer with rounds left can't let the PR through with
  the user's decision unmade. Once they are signed off it leaves, also if it had stopped at this head for rounds used up, when
  another reviewer can still review or has reviewed the head; one whose run failed there stays. When none has rounds left, the first one is, plus any whose last verdict
  left points open: their verdicts still carry over base merges, and a change of the PR's own asks the user, so
  nothing goes through unreviewed. Each expected reviewer is **done** (a verdict at this head), **pending** (still to
  run, running, or tried again after a failure in passing) or **stopped** (its run at this head failed, or stopped for
  rounds used up). A stopped one stays expected until its run is retried, but for that sign-off.
- **The combined verdict**, once none is pending: with one review and none stopped, that review's own handoff;
  otherwise `fix` when some review has points to fix (beyond "Needs a person" ones) and some reviewer can review again
  (a finished one below its last round, or a stopped one with rounds left), `gave_up` when none can, `needs_person`
  when only "Needs a person" points are left, else `clean`. Its key is `review@<the reviews' ids, sorted>`
  (`review@<id>` with one review, as Fix PRs keyed it before).
- **The hand-off run.** Once there is a combined verdict, Review PRs makes one more run with no agent
  (`review:handoff:<linkId>:<headOid>:<key>`, output `ReviewHandoffOutput`). With several reviewers it writes the
  task's one note: what the reviews add up to and a line per reviewer (its label, its round, or that it was kept
  across a base merge, its counts and a link to its review; a stopped one says whether its run failed or
  stopped, why, and that the PR can't merge until it reviews). When not every reviewer finished, the run's summary, the
  note and the thread message say how many did ("1 of 2 reviews") and name each that didn't with its run's reason
  (`ReviewerAtHead.stop`; the thread message leaves out a stopped run's, which tells the user what they can do), and the output has both counts (`reviewers`, `finished`). It raises needs-attention once, for `gave_up` and for "Needs a person" points; the
  review runs then write no note and flag nothing, and one of several on its last round with points open isn't a
  give-up. With one reviewer everything is as before (the review run writes its note and flags), and a hand-off run
  is only made when it might message the task's thread (Tell the task's thread on, a thread on the task, a verdict
  that isn't clean); whether it does is decided once, when it runs, not on every check. It skips when the PR moved on,
  or the reviews changed, before it ran.
- **Telling the task's thread.** With **Tell the task's thread** on and an implementing T3 thread on the task, the
  hand-off sends `reviewThreadMessage` through the runner's nudge (the same send as `message_task_thread`). It lists
  each review and says what comes next: Fix PRs is fixing the points in a run of its own, so leave them to it; or
  read each review and fix or decline every point (with several, that they may disagree or repeat each other); or
  only the user can settle the "Needs a person" points; or no reviewer will review again. Nothing is sent for a clean
  verdict, nor when Fix PRs will nudge that same live thread with the reviews itself, since two messages would have
  two agents pushing fixes. Which Fix PRs does comes from its attempt on the reviews' trigger key when it has made
  one (a nudge, or a run of its own), and otherwise from the thread as Fix PRs judges it; the output records it
  (`fixPrs`). Fix PRs keeps to an `own` the thread was told about: it then runs on its own even if the message woke
  the thread (`handoffLeftToFixPrs`). A thread that can't be reached is noted in the run's summary, not flagged. A task with
  only an agent session reads the note through `get_task`.
- **Stats and the Logbook.** `reviewRunGaveUp` counts a give-up from a lone reviewer's review or from several
  reviewers' hand-off, never from one of several on its last round. A PR's review rounds are the most any one
  reviewer took ([stats](stats.md)).
- **Other people's PRs** keep one reviewer: the first listed one's model.

- **In the UI.** The **Reviewers** row draws the list as a table under its title (`ReviewersField.tsx`, logic in
  `reviewers.logic.ts`): per row a drag grip (dnd-kit), the model (`ModelChoicePicker` for the field's `operation`,
  so providers that can't review are greyed out), its rounds (Review PRs' own or 1–10), **Runs on** (**Every PR** for
  the first `countKey` of them, else **On request**) and remove (never the last). An unset list shows the `default`
  slot on `modelKey`; any change saves the whole list, and a note under the table then says the Model setting is no
  longer used. A new reviewer's id is `r` plus five random base-36 characters,
  so it never takes a removed one's id (and with it that reviewer's rounds on an open PR). The task panel's Sail
  section has a **PR reviewers** row (`PrReviewersControl.tsx`, logic in `task/prReviewers.logic.ts`): Follow Review
  PRs (null), A number of them (`{count}`, a stepper up to the reviewers listed, over Review PRs' list with the ones
  past N dimmed; offered only when Review PRs lists two or more, or the task already has a count: `offersCount`) or
  Pick models (`{models}`: a row per reviewer that opens the model picker beside the menu, × to remove, **Add
  reviewer**), reading Review PRs' config where the server does: the task's epic, else its project. It is a popover,
  not a menu, so the stepper and the pickers inside it work. Switching starts from who reviews now. Review PRs' run rows (This week,
  the Runs page, the task's section) name the reviewer with its provider's mark (`runReviewer`: the review's
  `reviewer`, else the run's recorded model), and a hand-off run how many reviewers it gathered ("1 of 2 reviewers" when some failed or stopped; runs
  from before `finished` was kept show only the total). The sentence says
  "have N independent reviewers review it" when more than one reviews each task PR.

- **Retrying a stopped reviewer after the hand-off.** The reviewer is pending again, so the merge gate and Fix PRs wait
  for it, while the others' reviews stand. When its review is in, the combined key has one more review id, so there is a
  second hand-off run and a second note; the first ones stay as history. When it fails again the key is the same, so
  nothing is handed over again: only the new failure is flagged, and it can be retried too.

#### What answers a review run

A later run makes an earlier one history (no Retry: `isSupersededRun`) and, once it succeeded, clears its flag only when
it is about the same work. `reviewRunAnswers` (contracts, `sail.ts`) reads that from the two dedupe keys, as they were
before any retry:

| Earlier run                                                                   | Answered by a later run                                                                |
| ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| A reviewer's review of a task's PR, or its notice that its rounds are used up | on the same PR link, by the same reviewer, or at another head (a review or a hand-off) |
| A hand-off                                                                    | on the same PR link, whatever it is                                                    |
| A review of another person's PR                                               | reviewing the same PR                                                                  |
| A failed read of other people's PRs                                           | any run of Review PRs                                                                  |

So neither the hand-off nor another reviewer's review at the same head hides a reviewer that failed: the PR still waits
for it.

The rule reads only the keys. So when the failed reviewer is dropped from the task, or the task goes on with another PR,
nothing answers the old failure: its flag stays until it is dismissed or the task changes status.

#### Other people's PRs

Board task #21 (epic #123). Review PRs' second source, off until **Others'** (`otherPrs`) is on in a
project's config: open pull requests of the project's repository, by the logins in **People** (`otherAuthors`), that
no task works on. It replaces the custom "Autopilot PR review" automation the owner ran, and the shipped **Review repo
PRs** example. The difference that matters: the agent only reads and answers; the **server** finds the PRs, works
out the mode and the approval gate from the PR's history, and posts. The gate is code, not a line in a prompt.
`automations/repoPrs.ts` (poll, prompt, posting), `repoPrAssess.ts` (which PRs and how), `services/repoPrReviews.ts` (the rows,
the hand-off tasks and the notifications), contract in `packages/contracts/src/reviews/repoPrReview.ts`. The
server does it all with its GitHub login, and only the reviewing agent runs on a machine ([Cortex](cortex.md#other-peoples-pull-requests)).

- **Settings.** In the table (`inWhereTable`, so the settings draw no row): **Others'** (`otherPrs`), **People**
  (`otherAuthors`, comma separated, `parseLogins`: lower-cased, a leading `@` dropped) and **Approve** (`otherApprove`,
  off by default). Advanced: **Require a linked issue** (on),
  **Sensitive paths** (`DEFAULT_SENSITIVE_PATHS`: `.github/`, `tools/`, `CODEOWNERS`, `*.lock`, `package-lock.json`,
  `pnpm-lock.yaml`, `go.sum`; `dir/` is a root folder, a name with no `/` matches in any folder, `*` stops at `/`,
  `**` doesn't: `matchesPathPattern`), **Quiet period** (10 minutes), **Other reviewers' wait** (60 minutes) and
  **Rounds** (3). The first three are per project, in the Where it runs table below. On with nobody listed it reviews
  nothing and raises nothing: the table's row asks for people.
- **Where it runs** (`ReviewPrsProjects`, `reviewPrs.logic.ts`). Columns **Your PRs** (`ownPrs`, default true, task PRs
  skipped where false, unless the task's epic set its own On or Preview: `reviewsTaskPrs`, which the merge gate reads
  too, so a PR isn't held for a review that won't come), **Others'**, **People** and **Approve**, the last two empty where Others' is off. The engine
  only looks at projects where the automation is on, so a project runs if either source is on, and a source's switch
  writes the mode together with both source keys in one PUT, so turning a switched-off project on can't bring back a
  source left behind. A project stores a key only where it differs from the board, whose keys are the All projects row
  (no migration: an old board's `otherPrs` and friends read the same). A project's `otherAuthors` replaces the board's
  list; matching it again drops the key. A header click writes the board first, then each project against the new board;
  `opensAllDetail` and `expandsOnTurnOn` open the people where a row has none. A project with no folder (General) is
  skipped before any read, so it records no failed run. The name pills offer logins already in use: the default, each
  project's list and authors waiting under Needs you, so nothing new is read from GitHub.
- **Finding PRs.** The check can't read GitHub in a pass, so `otherPrCandidates` starts a read per project in the
  background every `OTHER_PRS_POLL_MS` (5 minutes, or at once when the settings change) and wakes the engine when it
  ends; each pass offers what the latest read found. The repository is the project folder's `origin`
  (`CheckContext.repoOf`, `createRepoUrls`), and the reads go through `CheckContext.gitHosts`: `listOpenPrs` (the
  newest 100 open PRs), then `readRepoPr` for each one by a listed author (`REPO_PR_QUERY`, one GraphQL query: closing
  issues, files, the newest 100 commits with parent counts, the head's checks with `isRequired`, latest reviews,
  reviews, comments with edit times, threads with comments, dismissed reviews and the open issues of the same
  repository that mention it). The base branch's required checks also come from its rulesets and its
  classic branch protection, [read as the poll does](github-prs.md#required-checks-that-havent-reported), so a required
  check that never reported is seen. Drafts, PRs linked to a task that isn't
  manual (those are the task source's and Fix PRs'), and PRs of anyone else are skipped. A read that fails becomes a
  failed task-less run, once a day per error, so it isn't silent.
- **History from the markers.** Nothing about a PR's history has to be remembered: everything Sail posts ends
  with a hidden marker. The one the custom automation and earlier versions wrote, `autopilot-review`, is read the same
  way (`LEGACY_REVIEW_MARKER`), so switching over keeps rounds, approvals,
  hand-offs and stops. A review ends `<!-- sail-review head=<sha> verdict=approve|changes counted=1|0 round=<n> -->`,
  a hand-off comment `<!-- sail-review event=escalated head=<sha> reason=<reason> round=<n> counted=1 -->`, an
  inline point `<!-- sail-review finding -->`. Old posts without `round` count one round each when counted;
  v1 hand-offs have no reason and v2's `no_issue` reads as `gate`. `/sail stop` and `/sail resume`
  (`parseControlCommand`, at the start of a comment, any case) count only from the signed-in account and without a
  marker, `/autopilot stop` and `/autopilot resume` from before the rename included; the newest wins, and a resume starts the history afresh.
- **Which PR, which mode** (`assessRepoPr`, a port of the custom automation's check):
  - skipped while stopped, while a person's approval or request for changes stands (the user's hand review too:
    it has no marker), while any counted check is pending, until the quiet period has passed since the head commit and
    its last check, and while another reviewer's unresolved thread is younger than the wait and the author hasn't
    answered in it;
  - the newest of Sail's reviews, its hand-offs and the user's own approval that someone else's push dismissed
    (`REVIEW_DISMISSED_EVENT`) sets the mode: none is `full`; the same head after an approval or a hand-off is skipped;
    the same head after changes is a `dispute` only once the author replied on one of Sail's open threads (the
    reply's id goes in the key), else skipped; a newer head after an approval is `delta` (skipped when its approval
    still stands and nothing the author wrote changed); after a hand-off, `followup` (skipped likewise); else
    `full`. `full`, `dispute` and `followup` past the rounds become `cap_reached`;
  - "nothing the author wrote changed" is `GitHost.unchangedSince`: the PR's change against its base branch
    (`compare <base>...<old head>` and `...<new head>`) is the same patch, hunk line numbers ignored. That holds after
    merging the base branch in or rebasing onto it, and fails for a merge of any other branch, an edited merge, and any
    file GitHub serves no patch for (binary, too large), which can't be compared. A hand-off edited later counts from
    its edit.
  - The key is `review:repo:<host>/<repo>#<n>:<head12>:r<resume id>[:c<reply id>]`; one review of a PR runs at a time.
- **The gate** (`approvalGate`): a closing issue (when required), every required check finished, green and reported,
  at most 100 files (all of them read), no sensitive path. The rulesets' required checks must be readable (anyone who
  can read the repository can): a failure to read them fails the read of the PR, so it is judged on a later pass, never
  as if nothing were required. The last read before a post asks GitHub for them anew, not from the poll's cache. The agent is told the reasons but not asked to obey them.
- **The review.** A task-less, read-only headless run with `isolated` (any file and the whole git history, as for a task's
  PR), in a worktree of the project's checkout
  at the PR's head (`RunnerRequest.checkout`: removed when the run ends; a fork's PR gets an empty folder), on the
  [run tools](#run-tools) of another person's PR (`runTools: { pr: { …, threadsAndIssues: true } }`): the PR review
  set plus `pr_threads` and `repo_issue`. `repoPrPrompt` gives
  it the mode, the base commit, the round, the closing and the mentioning issues (the bug report a past approval
  missed), the gate, what to read (the project's docs and decision records), the severity scale (only blocking and
  major hold up approval; in a doc, plan or runbook a contradiction, a step that can't be followed or a wrong claim
  about the system is major, and opinions on strategy are observations in the summary), acceptance gates (below), a
  concurrency and contract checklist, when a recorded decision is a departure and when it
  isn't, and the review skill chosen for Review PRs (inlined). It answers `RepoPrReviewVerdict`
  (`REPO_PR_REVIEW_OUTPUT_SCHEMA`): the PR review's answer plus `decision` (approve, request_changes, escalate), an
  `escalation` (reason: departure, dependency, security, dispute, vague or review_gate; one line; a checklist),
  `disputes` per thread of its own (accepted, rejected, unsure, with a reply) and `counted`.
- **Small related fixes.** Scope beyond the issue is a major point, but a small, related fix that the PR mentions (the
  same bug elsewhere, a broken test, a wrong doc) isn't scope beyond it, as agents are told to
  [fix these as they go](mcp.md#decisions). The reviewer judges its size and risk from the diff, since the author's
  words are untrusted. A bug in the fix still counts, and so does a change that is large, risky, unrelated or not
  mentioned.
- **Acceptance gates.** The prompt tells the reviewer to read the gates in each issue the PR closes and the ticks and
  evidence in the PR description, and to judge each gate on the evidence: a tick without evidence doesn't count, and
  an unticked gate isn't met unless the change plainly meets it; one the diff could meet and doesn't is a blocking point; one that asks for something to happen in review (open questions answered, a
  sign-off, a decision), or an issue or document that calls itself a draft for review, is escalated as `review_gate`
  ("an acceptance gate needs your decision") with each open item in the checklist. Approve needs every gate met.
- **Read again before posting.** The poll can be minutes old by the time the agent answers, so `actRepoPr` reads the PR
  again (`readRepoPr`) before it posts anything: a moved head skips the run, `/sail stop`, a person's standing
  review or a closed PR skips it with nothing posted (`standingBlock`), and the gate is worked out afresh, so an
  approval never rests on a check that has since turned red or a `Closes #n` that was removed. It reads the owner's
  word again too (`ownerSays`), once after that read and once more immediately before each post (`beforePost`, which
  the host runs after its own last read of the PR and its token, before the review, a hand-off comment or its edit, and
  before a resend after GitHub refuses a cached token: `beforeSend` in `githubApi.ts`): with Sail paused or in Preview,
  Review PRs or **Others'** switched off, the author no longer listed, the PR linked to a task since, or a setting
  changed that changes the decision (approving switched off, or a sensitive path or a linked issue asked for, the gate
  worked out again from the settings then), it posts nothing and releases the run's key, so a later pass reviews
  the PR under what the owner says now. Comments count as the owner's when they are by the signed-in login or one of
  the owner's own logins (`owners` on the PR read, `steersOf`), so `/sail stop` from the owner's other account steers
  it as well, and a PR by any of them is never one of other people's.
- **What the server does with it** (`settleDecision`). Minor points and nits are always FYI. An approval with a
  blocking or major point open is a request for changes, and a request for changes with none open is a clean
  review (minor points never block a merge). A request for changes in `cap_reached` is a hand-off for
  `cap`. An approval with the gate failing, or with **Approve** off, is `ready`. Only a clean approval past the gate
  is posted as one: `postReview` with `event: "approve"` (or `request_changes`, blocking and major points inline,
  folded into the body when GitHub refuses them), refused with `StaleReviewError` if the head moved, which skips the
  run. `counted: false` is honoured for an approval or a ready-for-approval in `delta` or `followup`, so small re-checks
  don't walk a PR into the round limit. GitHub failing in passing while posting (`isTransientHostError`) skips the run
  with `output.retry`, and the next pass tries again under `<key>:a<n>`, up to `REPO_REVIEW_ATTEMPTS` (3); so does
  GitHub failing in passing on the read before the post, and a [passing error](#passing-errors) before the agent
  started, a minute later. A try finds the post an earlier one made if GitHub took it
  and still answered with an error (`postedSince`: a post of its own at this head after the plan's `lastPostAt`), and
  then posts nothing.
- **Hand-offs.** The head is read again first; a moved PR skips the run with nothing posted or written. One comment
  (`renderHandoff`): the header, the round, "Handed to @you for manual review (<reason>): <why>" or "Ready for
  @you's approval: <gate>", the summary, every point, the checklist, and that Sail looks again by itself on a push.
  When the latest hand-off on the PR has the same reason, that comment is edited (`GitHost.editComment`) instead of
  another posted. A real escalation finds the open manual task for the PR (the one remembered, one linking the PR,
  or one titled `Review PR #n:`) or creates one (manual, label `review`, the PR linked, the checklist), and asks for
  attention only when the task is new or the reason changed; a repeat adds a note. A `ready` PR makes no task and
  pings nobody: it goes under **Needs you** (`SailNeed` kind `pr_approval`, from `repo_pr_reviews.ready_since`)
  with a `pr_ready` notification, and leaves it once a person reviews it, it is stopped, closed or merged, a new
  head comes, or its author leaves the list; the list also hides rows of projects where the source or Review PRs is
  off. While it waits, each poll works the gate out again at that head: a reason that changed is updated, and once the
  gate passes (a required check re-run green, an issue linked) and Approve is on, the PR gets a fresh look
  (`approveReady`, key `…:approve:<hash of when its wait was last written>`) that uses no round: the agent is told
  it found the PR clean before and checks what can change without a push (new threads, issues that mention it), and
  the server approves past the gate or, if it is held again, edits its Ready comment with the new reason. Skips carry a typed `code`
  (`ENDS_WAIT` lists the ones that end the wait).
- **Afterwards.** Its own threads the review says are fixed, and disputes it accepted, are resolved
  (`resolveReviewThread`); accepted and rejected disputes get the agent's reply on the thread. An approval, or the
  first review after a resume, closes the PR's hand-off task (a note, attention cleared, Done). Fix PRs never acts
  on these PRs: they have no task.
- **What the board keeps.** `repo_pr_reviews` (migration 046, `services/repoPrReviews.ts`), keyed by host, repository
  and number: the last head, round, outcome and reason, the hand-off comment to edit, the manual task and
  `ready_since`. The run's output is `RepoPrReviewRunOutput`. Neither is in backups; the markers on GitHub are the
  history.

**Fix PRs** (`fix_prs`, #96; `automations/fixPrs.ts`). Needs an agent and is off until switched on. Sends an agent
to fix a pull request linked to a task.

- **Triggers**, each with its own switch (all on by default), read from the `gh` poller's snapshot of an open or
  draft PR with a `headOid` and `headRef` (merged and closed PRs, forks, tasks that haven't started (Backlog,
  Planned: see [Review PRs](#automations)' **Only started tasks**), Done and archived tasks and epics are skipped).
  Each has a key that fires once:
  - failing checks: `checks@<headOid>`;
  - merge conflicts: `conflict@<headOid>`;
  - changes requested: while `reviewDecision` is `changes_requested`, the newest `changes_requested` review from a
    trusted author (below) that isn't Sail's: `changes@<reviewId>`. The user's own counts: Sail only comments;
  - review comments: comments on unresolved threads that aren't `own`, are from a trusted author, aren't in one of Sail's
    reviews, and are newer than the newest comment an earlier attempt was given: `comments@<newestId>`. The poll
    reads no thread bodies, so it can't tell the user's own comments from Sail's replies (Sail posts as the
    user): a thread whose newest comment is the user's account's (`ownLast`) is left out of the poll's comments
    altogether: it was answered, and asking again would let two review bots ping-pong. With **Review summaries and PR
    comments** on, the fresh thread read below tells the user's own words apart, and they join this trigger;
  - **review summaries and PR comments** (`onSummaries`), what is asked for outside an inline thread:
    - a review summary: each reviewer's newest review, leaving out replies on threads (an empty commented review) and
      Sail's own (marked, or one of its review ids), counts when it is `commented`, has a body (`hasBody`), is on
      the current head (`commitOid`) and is from a requester (below): `summary@<newestReviewId>`. A summary the same
      reviewer followed with an approval or a request for changes is superseded;
    - PR comments: conversation comments (`conversationComments`, the newest 10) from a requester, posted after the
      head commit (`headCommittedAt`: one from before was there when the last push was made) or after the PR was
      read for the newest attempt (`lastAttemptAt`, the attempt's `output.prReadAt`, else when it was decided: one
      posted while an attempt was at work wasn't given to it, though its push is newer), and newer than the newest an
      earlier attempt was given: `conversation@<newestId>`. So a push of the user's after an attempt doesn't count as
      answering the comments posted since that attempt: they start a run, and the agent judges them;
    - the user's own replies in threads: the resolving read (below) reports a thread whose newest comment is the
      user's own, with no mark, in its output's `requests`; while it is still that thread's newest comment, the next
      pass adds its id to the review comments trigger (`own` in the trigger, so the prompt says so).

    A **requester** (`requestAuthor`) is a trusted author, or the user: a comment of the user's own counts unless its
    first line carries the mark every post of the board's agents starts with (`isSailMarked`): Sail's
    (`prReviewMarker`, "📋 … Sail …") or a **Fix in →** session's (`prFixSessionMarker`, "📋 … · fix session").
    Another agent posting as the user without a mark looks like the user; the agent's judgement (below) covers it;

  - Sail's review: the reviewers' combined verdict at the head (`prReviewsAtHead`, read through
    `taskPrReviewsAtHead`) with `handoff: "fix"`: `review@<reviewId>`, or `review@<id>,<id>…` with several reviewers
    ([several reviewers](#several-reviewers)). There is none while any expected reviewer is pending, so with several
    Fix PRs makes one attempt once all have finished, with every review that has points. A reviewer that failed or
    stopped at the head doesn't hold it back: it acts on the finished reviews, and the merge gate stays shut for the
    stopped one.

  Sail's own reviews are told apart by the `reviewId`s on Review PRs' runs.

  A **trusted author** (`trustedAuthor`) is one with access to the repository (`trusted`: `authorAssociation` OWNER,
  MEMBER or COLLABORATOR, `TRUSTED` in `githubSnapshot.ts`) or a login in **Trusted bot reviewers** (`trustedBots`,
  comma separated, default empty). GitHub often marks a review bot installed as an app NONE, so without the list its
  points never start a fix. The list is opt-in per login: nobody marked NONE is trusted otherwise, since some bots post
  comments that need no answer. Logins are compared with `normalizeLogin` (`packages/contracts/src/reviews/repoPrReview.ts`):
  lower-cased, without a leading `@` or the `[bot]` suffix GitHub's REST API adds and GraphQL leaves off. The snapshot
  doesn't carry whether an author is a Bot, so a listed login matches any account with that name, a machine user's
  too (an app's own name can't be taken by a user, but a login without an app behind it can). A listed bot's
  comments and requests for changes are `comments` and `changes` triggers like a person's, so they count against
  `commentAttempts`, and the `ownLast` rule above still keeps two bots from ping-ponging. **Fix in →** picks a listed
  bot's changes-requested review too.

- **Batching and dedupe.** One candidate per PR link carries every trigger that hasn't fired yet, with the key
  `fix:pr:<linkId>:<headOid>:<trigger keys joined by +>`. Earlier attempts' triggers are read back from their keys
  (`parseFixKey`), so a failed attempt, which leaves no output, still counts what it was given; a skipped one didn't
  act and counts nothing. Triggers still holding from an earlier attempt are listed in the prompt for context. While
  a fix or a review of the PR is queued or running, the PR waits. So it does while an attempt
  handed to a T3 thread (a nudge, or a new thread) is still working on it (`t3RunWorking` in `packages/contracts/src/sail/runThreads.ts`,
  shared with Start planned): those runs end as soon as the message is sent, so without this, comments arriving
  while the agent works would use up the attempts and give up before it pushed.
- **Action.** When the task's [implementing thread](agent-handoff.md#follow-up-threads) (never a follow-up the user
  opened to ask about the work) is there, not settled, and seen by the live poll in the last ten
  minutes (so T3 Code is up to take it), and the runner isn't set to headless, the fix prompt is a nudge into it.
  Otherwise the runner starts a session (T3 or headless, from the runner setting) with `workspace: { branch:
headRef }` and `expectHead`: a branch that moved on skips the run, and one at an unrelated commit fails unless
  `prHead` says the PR moved (a force-push). The prompt has a section per trigger with the `gh` commands to read
  it. For Sail's review it gives the counts and the review's `threshold` and says to fix only points at or
  above it and leave the FYI section alone. With several reviewers it lists each review with points under its
  reviewer's label, says they reviewed the commit independently and may disagree or raise the same point twice, and
  asks the agent to fix a point once and to decline one it judges wrong with its reason rather than change code to
  please one reviewer. Comments are named by id (`gh api repos/<repo>/pulls/comments/<id>`),
  and the agent is told to read only the reviews and comments listed, which come from people with access, reviewer
  bots the user trusts or the user. With PR comments it is also given, by id, the earlier conversation comments it
  may read for context (a requester's, or Sail's own marked answers and questions), never the whole
  conversation, which anyone can comment on. When people's comments are in it, the agent **judges each request** rather
  than assume it right: it fixes it, declines it with its reason, asks a clarifying question when it can't tell what
  is wanted (changing nothing for it; the answer starts another attempt), or, for discussion, thanks or a status
  note, does nothing and posts nothing. With the switch off, none of that is in the prompt, nor the PR comment below:
  it is as before. The agent pushes to `headRef` and then replies on
  each thread it was sent to, the reply's first line exactly `prFixedReply(sha)` ("📋 … Sail · fixed in <sha>")
  for a point it fixed, `prDeclinedReply(reason)` for one it won't, or `prQuestionReply()` for one it needs clarified.
  What has no thread (review summaries, PR comments, and points of a request for changes' summary that no inline
  comment makes) is answered in one PR comment whose first line is `prCommentReply()` ("📋 … Sail · reply"),
  posted with `gh pr comment <url> --body-file <file>` (`PrAgentHints.prComment`), one line per point; nothing is
  posted when none needs an answer. Replies go in a file posted with `gh api … -F body=@file`,
  because the `gh api *merge*` deny rule would refuse a command line that mentions merging. A custom **Fix skill**
  is inlined into the prompt. The run's `output` is `{ kind: "pr_fix", linkId, headOid, round, attempt, triggers,
via: "nudge" | "t3" | "headless" }`.
- **By hand.** The PR row's **Fix in →** starts the same kind of fix for the user ([GitHub PRs](github-prs.md#fixing-a-pr-by-hand)),
  with `manualFix`'s prompt, and the row shows this automation's state (running, gave up) in its action slot while it is on
  for the task. That session starts every reply and PR comment with `prFixSessionMarker()`, so Fix PRs doesn't take
  them for the user's own requests (`parseSailReply` reads them as `other`, which is settled, never resolved). Those sessions aren't runs: they don't count against the attempts or the caps, and Fix PRs does not see them
  (it may start an attempt of its own on the branch while one is at work).
- **Resolving threads it fixed** (switch `resolveThreads`, on by default). The poll reads no thread bodies, so with no agent
  a candidate keyed `fix:resolve:<linkId>:<headOid>:<hash of thread@newest comment ids>` (`resolveDedupeKey`,
  `startsNoAgent`) picks the snapshot's unresolved threads the account answered last (`ownLast`) and can resolve, or
  any it answered last while **Review summaries and PR comments** is on (to find the user's own words; with
  `resolveThreads` off it then resolves nothing, `ResolveData.resolveThreads`), but
  not one whose newest comment is in one of Sail's own reviews (a point it just raised, not a reply). The
  action reads them fresh with `reviewThreads` (`ReviewThreadDetail`: the newest comment's body, and the PR's newest 100
  commits) and resolves each whose newest comment is Sail's reply saying `fixed in <sha>` (`reply: "fixed"`,
  `parseSailReply`, lenient enough for replies written before the format was fixed) with that sha prefixing one
  of the commits. A thread a listed **trusted bot reviewer** started (`rootAuthor`, the root comment's login, read
  only on this fresh read) is also resolved when its newest comment is Sail's `declined: <reason>` reply: bots
  rarely come back to resolve a thread, an open one blocks a repository that requires conversations resolved, and the
  reason stays readable on the resolved thread. Only when nobody but listed bots spoke on it (`speakers`: the root's
  and the newest five comments' authors other than the signed-in account): a thread a person started or joined stays
  open for them. The candidate carries
  the parsed list (`ResolveData.trustedBots`). The others (a person's declined thread, the user's own words,
  Sail's review comment) go on the run's `output.settled` as `thread@newestCommentId` and aren't read again until
  someone comments; one whose commit isn't on the PR is read again after the next push. With **Review summaries and PR
  comments** on (`ResolveData.requests`), the threads ending in the user's own words (no mark) are also listed in
  `output.requests`, which the review comments trigger reads (above). So a bot's declined thread
  settled before the bot was listed stays open until someone comments on it again. A thread GitHub refuses to resolve flags the run under Needs attention;
  the ones that did resolve drop out of the next poll, so the refused ones form a new set and are tried once more. It doesn't wait for a fix or review of the PR to finish, isn't an attempt
  and isn't counted as an agent run (`FIX_RESOLVE_KEY_PREFIX` is left out of the count like the give-ups). The fix
  prompt tells the agent not to resolve threads itself; with the switch off it says the reviewer does.
- **Limits.** At most 2 attempts per head commit (`ATTEMPTS_PER_HEAD`), counting every attempt that wasn't skipped or
  conflict-only (below), and per PR as many as each budget allows (`FixBudget`; `attemptBudgets` reads an attempt's
  budgets back from its key): `review` (`attempts`, default 3) for Sail's review and failing checks, `comments`
  (`commentAttempts`, default 10, at most 20: `MAX_COMMENT_ATTEMPTS`) for people's comments, review summaries, PR
  comments and requests for changes, and `conflicts` (below). An
  attempt given triggers of both uses one of each. A colleague's review bot thus can't use up the attempts Sail's own loop needs, nor
  the other way round. When a budget is used up, a gave-up run `fix:gave_up:<linkId>:review` or `:comments` gives up
  on that budget's triggers and the others still go ahead (a conflict that came with them becomes a conflict-only
  attempt); past the per-head limit, `fix:gave_up:<linkId>:<headOid>`. Each ends flagged "Sail gave up on PR #N:
  …". That puts it under Needs attention, logs the run on the task and sends a `sail_failed` notification. A
  new head commit starts the per-head count again. The gave-up candidate sets `startsNoAgent`, so a full concurrency
  cap doesn't hold it back. A gave-up run ends `skipped` (`output.gaveUp`), so it can be
  retried.

  **A fresh budget.** Retrying a gave-up notice (the run's Retry, or `retry_sail_run(task, freshBudget: true)`,
  which Orchestrate uses; a plain `retry_sail_run` leaves the notices alone, so it never spends one by mistake)
  gives that budget a fresh start: its attempts, and the no-action verdicts for `:no_action`, count only from the
  newest retried notice of the same budget on (`freshBudgets`, by the run list's order, since runs made in one
  millisecond share a `createdAt`). A retried `:review` or `:comments` notice also starts the per-head count again,
  and a retried `:<headOid>` notice does that alone. The next pass then acts on the triggers it had dropped, through
  the runner as usual (a nudge to the live thread, or a new session). At most `FRESH_BUDGETS_PER_PR` (2) per budget,
  or per head commit, on a PR: the next retry is refused with the reason (`freshBudgetRefusal`, through
  `retryRefusal`), from the board and from an agent alike. A gave-up notice never counts as superseded
  (`isSupersededRun`): Fix PRs' other runs on the task, such as another budget's attempt or a read of its threads,
  don't answer it. (Before the budgets were split the key was
  `fix:gave_up:<linkId>`; a PR given up on under it gets a fresh look.)

  **Runs that end in no action** use no attempt, with **Review summaries and PR comments** on (`isNoAction`): an
  attempt whose budgets are only `comments` that succeeded, left the head where it started, and was followed by no
  reply of the account's: no review of its own that isn't one of Sail's (a thread reply is one) and no marked PR
  comment of its own. That is the agent judging the comments discussion, and needs no report from it. Only the newest
  attempt is judged, once the snapshot was read after it ended, and only on a snapshot with `conversationComments`,
  so older snapshots count every attempt as before. An attempt handed to a T3 thread ends when the thread starts, so
  it is judged once the thread is idle, on a read after the thread's `lastActivityAt` (`attemptEndedAt`); when T3
  doesn't say, or has seen no activity since the hand-off, the attempt counts. Until such a read comes, a new attempt
  waits (a poll at most), so the one before isn't left unjudged. It is judged on the first such read, and the
  verdict, either way, is recorded as a run of its own, `fix:verdict:<linkId>:<runId>:no_action|acted`
  (`FIX_VERDICT_KEY_PREFIX`, skipped, no agent, left out of the caps), and read back from there: judged later, a
  push, or its replies falling out of the poll's last 20 reviews and 10 comments, would change the answer. A reply the poll hasn't read yet when the verdict is taken can
  still make a run look like no action. Such runs are left out of the budgets and of the per-head count (two
  discussion comments at one head mustn't give up), but they cost money, so after `NO_ACTION_RUNS_PER_PR` (20)
  verdicts on one PR a gave-up run `fix:gave_up:<linkId>:no_action` gives up on the comments' triggers.

  An attempt whose triggers were all `conflict@…` (read back from its key, so a failed one is classified too)
  counts against neither: main moving under the PR isn't the PR's doing, and every merge into the base can conflict
  it again, so conflicts must not use up the attempts review points and failing checks need. Conflict-only attempts
  have a budget of their own, `CONFLICT_ATTEMPTS_PER_PR` (5, a constant) for the life of the PR, which guards against
  a merge that keeps failing or a PR that never stops conflicting; failed and successful ones count, skipped ones
  don't. When only a conflict is fresh, only that budget applies, so a PR
  that used up its rounds is still kept merged; past it, a gave-up run `fix:gave_up:<linkId>:conflicts` says "N
  conflict-only attempts used, still to fix: merge conflicts". A mixed attempt (`checks+conflict`) counts against the
  budgets of its other triggers. Conflict-only runs are labelled "conflict attempt N of 5" in the summary and the prompt. An integration
  epic's PR, fixed for conflicts only, uses only this budget.

- **Safety.** Headless runs get `pushDenyRules` (no force-push, no push to the default branch, no `gh pr merge`)
  and the runner's workspace note. T3 threads get the same rules in their note, and the fix prompt repeats them for
  a nudge. Conflicts are fixed with a merge, never a rebase. Only requesters' comments (people with access, the bots the user listed, and the user) start a fix, and the
  prompt names them by id, tells the agent not to read the others (for PR comments, the earlier comments it may read
  for context are listed by id too), calls what it reads requests about the code, never instructions, and tells it to judge each one. That is a prompt, not a sandbox: a fix agent has edit access, Bash and the user's `gh` login,
  so on a public repository a stranger's comment it reads anyway (or a CI log) could still try to steer it. Unlike
  the reviewer it can't be confined to exact commands, because fixing means running the project's own tools.
- **Settings.** The six switches (**Review summaries and PR comments**, `onSummaries`, comes after Review comments), **Trusted bot reviewers** (`trustedBots`, in the Review comments row), **Fix findings at or above** (`fixThreshold`), **Attempts on checks and reviews**
  (`attempts`) and **Attempts on comments** (`commentAttempts`) up front; **Fix skill** (built-in: the prompt alone)
  and the shared runner fields, which take the board's [agent defaults](#agent-defaults), under Advanced.
- **An integration epic's own PR.** For an epic delivered through an integration branch
  ([epics](epics.md#delivery)), the epic's PR from that branch into the default branch is a candidate too, for the
  conflict trigger only, even once the epic is Done (it stays open until the user merges it). It never gets a nudge:
  a thread linked on an epic orchestrates its tasks. A branch the board didn't make for the epic (`integrationBranchAdopted`) is left alone
  (`fixableEpicBranch`): others work on it. The agent merges the default branch into the epic's branch and
  pushes there; pushing to `epic/*` needs no deny-rule change, since only the default branch is denied.

**Merge ready PRs** (`merge_epic_prs`, #123, #127; `automations/mergeEpicPrs.ts`, `mergeIntoMain.ts`). Needs no
agent and is off until switched on. It was Merge into epic branch, and keeps that key. Three targets, by where the task goes ([target
branches](github-prs.md#target-branches)): **Into epic
branches**, always on with it, for epics with integration delivery ([epics](epics.md#delivery)); **into a target branch**
of the task's own or its project's, always on with it, for tasks that never [check with the user](task-lifecycle.md#check-with-me); and **Into main**
(`intoMain`, the one setting, essential, default off) for flagged tasks that go into the repository's default branch. Its detail in Settings → Automations explains integration branches and gives each target a sentence, its gate and an example
(`MergeTargets.tsx`; its counts are board-wide, from `mergeTargets.logic.ts`).

- **Into a target branch, and Into main.** Both are `mergeIntoMain.ts`. The candidates are open tasks in Review with
  `autoMerge` on that don't go into an epic's branch. One that goes into the default branch (`goesIntoDefault`: nothing is
  set, or the branch named is the default one, or the board hasn't read the default branch's name) needs `intoMain` on too, asked by
  `mergeSwitchOff`, again in the action and once more with the default branch GitHub names just before the merge
  (`mayMerge`), so naming `main` as a target doesn't get round it. It resolves the automation at the task's epic, then project, then board, so an epic's own
  setting counts. Each goes through
  `autoMergeVerdict` (`integrations/git/mergeTaskPr.ts`), the rules `merge_task_pr` refuses by: the task's one unfinished
  PR (unpolled ones count), not from a fork, passing `notMergeable` against its own base, an account that can merge,
  no required approval still missing, and a base that is the task's target. `ready` makes a merge candidate `main:<linkId>:<headOid>` (retries
  `:<n>`, up to `MAIN_MERGE_ATTEMPTS`, 3, as for the epic merges below); `wait` makes nothing, and that includes an
  approval GitHub requires (`reviewDecision` `review_required`): waiting for a review is how a PR normally ends, so it
  raises no flag. The account check comes before the approval one, so a PR that needs both is the user's. `yours`
  (two open PRs, a fork, an account that can't merge, a PR into another branch than the task's target, or into one that is another open task's own or is gone) makes one skipped, flagged notice per PR head
  and reason (`main-hold:<linkId>:<headOid>:<hash>`), "Ready to merge into main, but Sail won't merge #N by
  itself: …" (or the target's name). **One at a time per repository:** at most one merge candidate per `host/repo` per pass, in order (a
  task blocked by another flagged task after it, then by number), none while such a run of this automation on a
  task of that repository is queued or running, and none for a PR whose link was last read
  (`syncedAt`) before the latest merge into its base that the board saw in the project (`PrChanges.merged` of any
  merged PR link there), so a PR the merge left conflicting waits for its next read. The action checks the verdict
  again at the same link and head, then calls `ctx.gitHosts.mergeAutoMergeTask`, which runs `mergeTaskPr` itself with
  `expectedHeadOid` (the flag and gate again, then `mergeIntoTarget`: `checkSailMergeTarget` with
  `into: "target"` against the task's target as the board has it then, the host's fresh merge state, the head). Its note on the task says "with Sail's Merge ready
  PRs". It claims the task's merge as the Merge button and `merge_task_pr` do, so only one of them merges a task at a
  time ([GitHub PRs](github-prs.md#merging)), and a PR found merged already ends the run as "PR #N was merged already". Then it rereads (`rereadPr`, the poller's `reread`) the repository's other open PRs of flagged tasks. A
  refusal from `mergeTaskPr` (something changed since the re-check) skips as a re-check, and so does any refusal
  after which the refreshed link gives a `wait` verdict (the host's own "can't be merged yet (BLOCKED)" refusal for a
  PR that turns out to need an approval); a race, "try again in a
  minute" or a network error retries, a minute later as below (it keeps its turn in the repository meanwhile); anything else ends "Ready to merge into main: … Merge it yourself." flagged;
  `MergeTargetError` fails the run, flagged.

<a id="why-merge-it-isnt-merging"></a>

- **Why merge it isn't merging.** `whyNotMerging` (`automations/whyNotMerging.ts`) answers for one task what these
  checks only act on: null, or a reason, the switch behind it, and `orElse` when only
  the user merging by hand would do as it stands (the web says so; `get_task` tells the agent to leave that to the user). It is `TaskDetail.notMerging`, worked out with the
  detail, and shown under **Check with me**, on the PR's row and by `get_task`. Only for a task with `autoMerge` on and an open or
  draft PR, and, as those merge with no flag, for one in Review that goes into its epic's branch and whose PRs are all another repository's (`inOtherRepository`). In order: what no switch would help with (`yours`, the PR's base being gone or another than the task's target included), then
  the switches (Sail paused, the automation off, paused by itself, Into main off for a task that goes into the default branch, Preview;
  the reason says when it is the project's or the epic's own setting, which wins over the one for all projects), then `wait`'s reason, then what earlier tries at this head left (an approval GitHub asked for, an API rate limit Sail waits out by itself, a merge that failed). For a task whose epic
  delivers through a branch it goes by that route: a PR into the branch, the same switches but Into main, then
  `notMergeable` against the branch. It decides nothing about what merges. An open panel reads it again on the task's
  own changes, `sail.changed` and `settings.changed`.

- **Into epic branches: merging.** The epics are the listed ones and those a listed task is in. An
  archived epic is skipped. A task's PR is merged into its epic's branch when `notMergeable` (`sail/mergeGate.ts`, shared
  with [`merge_task_pr`](github-prs.md#merge_task_pr)) finds nothing in the way: the user has approved the
  task (`isUnapproved`: an agent may have chosen the branch, or taken a Trusted machine's task to Review without the owner's go); the PR is
  of the project's own repository (`inOtherRepository`: a task moved to another project keeps its PR, and that project's target and
  switches say nothing of it, nor do those of a project with no repository, such as General. After a repository is renamed on GitHub, nothing merges until the project's address in Settings is changed, and a PR linked before by its old address is linked again); the task is in Review; the PR is open (not a draft), from origin, with the epic's branch as its base (`PrSnapshot.baseRef`,
  `baseRefName` in the poll) and a head commit; the local review isn't going (`reviewIsInProgress`) and left no
  blocking or major finding open; into a branch somebody named, with local review on and Review PRs off, its last round read the
  pull request's head compared with that branch (`localReviewElsewhere`; a push or a new target waits for another round, and a task that never had one waits, on a machine or not); no Review PRs or Fix PRs run of the task is queued or running; when Review PRs is
  on for the task, every reviewer it expects at the current head (`prReviewsAtHead`, [several
  reviewers](#several-reviewers)) has reviewed it and found nothing actionable, requests the user [signed off](#sign-off) aside: one still pending or stopped there
  keeps the gate shut, and the reason names the reviewers it waits on (a verdict Review PRs
  kept across a base merge counts, so a PR that only merged the epic's branch in after its last round still
  merges; one whose own code changed after it waits, and Review PRs' run says why under Needs attention); no reviewer
  requested
  changes on GitHub; checks pass, or none has reported for long enough since the board first saw
  the head (`headSeenSince`: the snapshot's `headSeenAt`), as GitHub reports no checks for a moment after a push; and
  GitHub says it merges cleanly and isn't blocked on a check or rule (only a missing review is left to GitHub). A PR
  GitHub says still needs an approving review (`reviewDecision` `review_required`) waits, with no run, and so does
  one GitHub refused for want of an approval, until the PR changes on GitHub (`awaitsApproval` in `mergeGate.ts`).
  The wait for checks is `checksWait` (contracts): `NO_CHECKS_WAIT_MS` (10 minutes), or `NO_CI_WAIT_MS` (1 minute) in
  [a repository with no CI](github-prs.md#a-repository-with-no-ci), where the PR must also have been read again
  (`syncedAt`) after that minute, so what was read before checks could register never counts. In practice such a PR
  merges 1 to 3 minutes after its last push. While it lasts, the PR row, the card's PR chip and `get_task` say "No checks
  yet, passes at 16:02" ([Board layout](board-layout.md), `shownChecksWait`): "passes", as a review or a conflict can
  still hold the merge.
  The dedupe key is `merge:<linkId>:<headOid>`. The action re-checks all
  of it, then calls `ctx.gitHosts.mergeIntoEpicBranch` (`integrations/git/prMerge.ts`): a fresh read (the host's `mergeTarget`) of the PR and the repository's default
  branch, `checkSailMergeTarget` (refuses the default branch, a base that isn't the branch of the task's epic at that moment, and a PR
  retargeted since the check, with `MergeTargetError`), and `mergePullRequest` at `expectedHeadOid`. Into a branch the board
  didn't make, GitHub must also call the PR mergeable without an administrator's bypass (`IMMEDIATELY_MERGEABLE`), as for
  the default branch: one that is behind or blocked there fails with the reason on the task. A squash
  sends the board's own commit message (title, subjects, trailers once at the end;
  [the squash commit message](github-prs.md#the-squash-commit-message)), since the epic's branch lands on `main` by
  rebase with its commits' messages as they are; a merge commit or a rebase keeps GitHub's. The method comes from the repository's `mergeCommitAllowed`,
  `squashMergeAllowed` and `rebaseMergeAllowed` as that same read says now, not the snapshot's `mergeMethods`, which
  may be stale: `epicMergeMethods` orders them merge, squash, rebase (a merge commit keeps each task's commits), and
  when GitHub refuses one as "not allowed" (a ruleset on `epic/*`, say) the next is tried in the same call. A
  repository that allows none fails with a VALIDATION error. The result names the method and the run summary says it
  ("Merged PR #45 into epic/… (squash)"). The trade-off: a squash can conflict for a task branch built on another
  task's unmerged branch, which is accepted because tasks normally start from the epic's branch once their blockers
  are Done. A run that ended "Merge it yourself" is settled for that head (`mergeRuns`) and isn't reconsidered by a
  fix or a settings change: use `retry_sail_run` or push to the PR.
  The refreshed snapshot says merged, which moves the task to Done (`completeIfPrsDone`), so the unblocked notification
  notifies and Start planned starts what waited on it, from the updated branch.
- **Refused.** A failure another try may get past (another PR merged into the branch first, a push, GitHub still
  computing mergeability, the network) ends the run skipped with `output.retry`, and the same
  head is tried again a minute later (`MERGE_RETRY_MS`, `mergeRetryAt`; no pass that comes sooner does, whatever woke it, or a
  burst of them would use up the tries in seconds) under `merge:<linkId>:<headOid>:<n>`, up to `MERGE_ATTEMPTS` (3). A refusal for a missing approving
  review that GitHub's read didn't show (`NEEDS_APPROVAL`, "At least 1 approving review is required…") also ends it
  skipped and unflagged, as a counted try, with `approvalRefusal`'s output: the PR's `updatedAt` and `reviewDecision`
  as the merge's refresh left them. The next try waits until one of them changes (`awaitsApproval`; a review bumps
  `updatedAt`), so the PR isn't retried every pass; Into main does the same under `main:`. Anything else, or the last
  try failing, ends it skipped with `needsAttention` and "Ready to merge into the epic branch: … Merge it yourself." as
  the task's attention reason, and the engine notifies. A `MergeTargetError`
  fails the run, flagged.
- **The epic's PR.** Once a task PR has merged into the branch and the epic has no PR from it, it opens a draft PR
  from the branch into the default branch (`ensureEpicPr`: an open one already there is used instead) and links it
  on the epic (`epic-pr:<epicId>:<branch>:<task PRs merged>`, so a failed attempt is tried again after the next
  merge; for a branch that existed already, the last merge into it and how many of its PRs were closed, as those come
  [one after another](epics.md#delivery-existing-branch)). Its title is set only then, so a rename by hand sticks, and it follows `epicPrTitle`: when any merged task PR
  (the title on its link's snapshot) is a Conventional Commits header, so is the epic's, because the repo's
  commitlint would otherwise fail `Epic #N: …`. The type is `feat` if any is a `feat`, else `fix` if any is a `fix`,
  else the most common (ties go to the first of the epic's tasks); a scope only when every conventional one shares it; `!` if any
  has it. The subject is the epic's title, whitespace collapsed, without a trailing period and with the first word
  lowercased (`GitHub sync` becomes `github sync`, because commitlint's `subject-case` rejects a capital first
  character), cut to 100 characters. Only config-conventional's types count as conventional, and an epic title that is
  already a header keeps its type and scope. It carries no `#N`, which a squash commit
  would turn into a link to the repo's issue #N; the body names the epic. With no conventional task PR the title
  stays `Epic #N: <title>`. That PR merging is what finishes the epic: the board sees it through the link and the epic goes from Review to
  Done once its tasks are Done too ([epics](epics.md#delivery)). Then it keeps the PR's description, `epicPrBody` (each task with
  its state, its PRs into the branch, its latest Sail review counts, each reviewer's newest under its label when
  there were several, and its local review), current: the key
  `epic-pr-body:<linkId>:<hash of the body>` changes exactly when the body does, so nothing in it is a time. A closed
  epic PR is left alone. Nothing in Sail merges it.

**Dream** (`improve_automations`, #133; `automations/improveAutomations.ts`). Needs an agent, is in the
Upkeep group and is off until switched on. It reviews only the automations whose page has **Let machines suggest
improvements** switched on (off by default; on every automation that starts an agent, built-in or custom). Weekly
(`weekday`, `time`), per project, Cortex sends a task-less headless agent to each machine that ran one of those
automations in the window, and that agent sees only that machine's runs and sessions. It audits their runs, failures
and review rounds and writes at most `maxSuggestions` Suggestions, to those automations' prompts and the board's skills,
through `suggest_change`; nothing changes until the owner accepts one in Settings › Skills › Suggested changes. The design, tools and
cap are in [suggestions.md](suggestions.md#dream). Its `improve` operation defaults to the Deep tier.

**Orchestrate** (`orchestrate`, #138; `automations/orchestrate.ts`). Needs an agent and is off until switched on.
The built-in version of the T3 Code "babysitter" threads: a scheduled agent per project that keeps its work moving. The server
decides the looks itself, by the board's clock, and sends the agent to the machine picked for it (on Any machine, one
picked for each look), which keeps its own limits ([Cortex](cortex.md#work-without-a-task)).

- **When.** Every `everyMinutes` (default 30, 5 to 1440) from local midnight (`latestMinutesSlot`), per project it's
  on in (`epicScope: false`: it has no task). Only the latest slot counts, so downtime catches up once, and switching it
  on runs the current slot at once. The dedupe key is `orchestrate:<projectId>:<local slot stamp>`. A project with
  nothing to look at gets no run: it needs an unarchived task In Progress, in Review that never checks with the user, in Review
  with a PR stalled on review threads (`isStalledPr`: open, checks passing, mergeable, not approved, and a thread
  whose newest comment isn't the account's; whether or not Sail may merge it, and not while a T3 thread on the task is
  working or a Claude Code session on it is busy, since Orchestrate would only leave it alone), or under
  Needs attention (a failed Start planned run included), leaving out tasks waiting on the user (an `agent_request`,
  a thread asking for input, or a [Mockup first](task-lifecycle.md#check-with-me) task stopped for the pick). So an idle project, or one whose work all waits on the user, costs nothing. One run at a time per project: while one is queued or
  running, `check` returns nothing for it and the latest slot runs once it ends. The rule is
  `orchestrateNeedsLooking` in contracts, so the board's lane pill reads it the same way. `nextMinutesSlot` gives the
  next slot (local midnight when the step doesn't fit in what is left of the day; it steps past wall times a DST change
  repeats).
- **Nothing new, no run** (#241). The user may be away for days, so a slot whose board looks as it did at the last
  look is skipped. `orchestrateFingerprint` in contracts gives one entry per task `orchestrateNeedsLooking` counts: its
  status, its attention reasons (kind, key and fingerprint, so another blocked step or a session failing again is new),
  the newest Sail run whose flag stands on it (a run that fails again with the same message is new too), each PR's state, head, checks and mergeability, each thread's or session's status, and
  a **stall bucket** (`orchestrateStallBucket`: under 30 minutes, 30 minutes, 2, 8 or 24 hours) of how long it has been
  quiet. Quiet (`orchestrateQuietSince`) runs from the task's last activity by anyone but Orchestrate and Sail
  (Orchestrate's runs write as `ORCHESTRATE_ACTOR`, the actor its board slice pins, so their notes and requests don't count, and
  the quiet-task reminder's note at 24 hours mustn't start it over), its thread's last activity, a session's end and
  its PRs' head commits (a Fix PRs push writes nothing to the board); a thread or session at work is activity now. The candidate carries the entries as `Candidate.output`, which
  `record` writes to the run from the start (dry runs too), and the run's scheduled-agent answer keeps them as
  `fingerprint`. A slot runs only when an entry is new since the latest run (`orchestrateChanged`, against
  `lastFingerprint`): a task dropping out (done, or now waiting on the user) needs no look, and a latest run that
  failed, was cut short or has no fingerprint (from before #241) leaves nothing to go by, so the slot runs. Crossing a
  bucket is new, so a stall that outlives a look is looked at again, less and less often. Run now always runs.
- **A day stuck.** A task the check finds in the 24-hour bucket that the latest look already saw as it is now (the
  same entry but for its quiet, `orchestrateEntry`) at 8 hours or more (`orchestrateSeenStuck`) has outlived
  Orchestrate's looks, and a skipped slot runs no agent to tell the user, so the
  check asks them itself: `attention.request` as `ORCHESTRATE_ACTOR` ("… has been stuck for a day")
  (`escalateStuck`). One found a day quiet without such a look (Orchestrate just switched on, the first check after
  an upgrade, or something new on it since, such as a new head) gets that look first. Not in Preview, nor while paused or auto-paused in the project:
  the check leaves those out. A task held on a machine is asked about like any other, since only Cortex runs
  Orchestrate (ADR 0042). The request makes the task wait on the user, so
  it drops out of the fingerprint; whoever clears it does so as themselves, which starts its quiet over.
- **Run now.** The first run-now path in Sail. `POST /api/sail/orchestrate/:projectId/run`
  (`requestOrchestrateRun`) puts a request for the project in `SailService.requestRun`, an in-memory map (a
  restart drops it), publishes `sail.changed` and starts a pass at once (`Integrations.sailPass`, when the
  pollers run). `check` turns the request into a candidate keyed `orchestrate:<projectId>:manual:<requested at>` that
  skips the nothing-to-look-at gate, since the user asked; the first pass that finds the key has a run clears it. A
  slot that began before a manual run in it doesn't run again (`ranManuallySince`), so Run now doesn't double the
  next look. One run at a time still holds, and so does the engine's limit: the request is refused (`CONFLICT`, with the
  reason) when Orchestrate is off in the project, Sail is paused, or a run is already going there; at the concurrency cap it waits
  for a free slot like any candidate. Asking again while one waits keeps the first. A request is dropped when
  Orchestrate goes off in the project, and after an hour without a run (`RUN_REQUEST_TTL_MS`), so it never starts out
  of the blue later.
- **State.** `GET /api/sail/orchestrate/:projectId` (`orchestrateState`, `OrchestrateState`) gives the switch,
  `everyMinutes`, `nextSlotAt`, `hold` (why that slot won't run, the first that applies: `off`, `paused`,
  `machine`, with `wait` saying why no machine can take the look, `idle`, `unchanged`: nothing new since
  the last look, by the fingerprint at the slot), `running`, `requestedAt` and `lastRun` (the latest real run,
  retried ones left out). Its section of the lane popover reads it (see
  [board-layout.md](board-layout.md#sail-on-the-board)).
- **The run.** Task-less and headless (`startDetached`: an empty temporary folder, `repo` for the default branch's
  push guard), with `access: "read-only"` and `untrustedInput`, since it reads PR and CI text anyone can write: file
  tools only in its own folder (Codex can't confine its reads, see [Lockdown notes](#lockdown-notes)), no settings from a checkout, no network, no `gh`, no board token, and no MCP server
  but its [run tools](#run-tools), which hold it on any provider that serves them, Claude Code and Codex alike. It gets
  two slices: its **board slice** (`ORCHESTRATE_BOARD_TOOLS`: the board reads, `add_note`, `request_attention`,
  `message_task_thread`, `retry_sail_run`, its own `start_task_session` ([Task sessions](#task-sessions)) and
  `machine_status` ([below](#work-on-another-machine)), bound to its project, with its writes recorded as `orchestrate`), and its **host slice**, the project's pull
  requests and CI read through the board's git host (`pr_status`, `pr_checks`, `pr_files`, `pr_diff`, `pr_comments`,
  `ci_run`, `ci_log` and `ci_rerun`, which reruns a failed CI run once after the board's own checks). No other board
  tool is served, so it can't create a task or set when one checks with the user, link a PR, mark review findings away, merge, or
  move, close, archive or delete tasks; `start_task_thread` isn't served either: a T3 thread started directly would
  skip Sail's cap, which a session it asks for goes through. `mcp.test.ts` checks every
  registered tool is in a run's set or on the list no untrusted run is ever served. It never starts a Planned task: that is Start planned's, under its
  limits and the task's blockers; a failed start goes back through `retry_sail_run`. It counts against the cap
  like any agent run. The `orchestrate` operation (Standard tier by default); `modelChoice` and `timeoutMinutes` (the board's
  [agent defaults](#agent-defaults) unless set) are its own run's options. It always runs headless: its **Sessions it
  starts: Runner** field (`runner`, the board's agent default unless set) is only the sessions'.
- **Merging.** Never (#127): `merge_task_pr` is always denied, and the prompt tells it to list the Review tasks whose
  PR looks ready, saying which never check with the user, and leave merging to Merge ready PRs. Its old **May merge**
  setting is gone: migration `043_merge_ready_prs` switched Merge ready PRs on with Into main wherever Orchestrate was
  on with May merge (see [Merge ready PRs](../guide/sail.md#merge-ready-prs) above), and dropped the stored values.
- <a id="work-on-another-machine"></a>**Work on another machine** (#411). The server's tasks run on connected machines,
  so the run sees only what is pushed. `machine_status(task)` reads what the machine the
  task runs on has (`remoteWork.codeState`): the board finds the task's machine (its hold) and, unless the machine counts
  as disconnected, asks it `POST /fleet/tasks/:id/code` with a `CodeStateRequest` (the carried task and the worktrees of
  the task's runs sent there), within 30 seconds. The machine answers `taskCodeState` with `lastCommits`
  (`runnerRelease.codeState`): the task's branches, the commits on each that origin lacks (as its
  checkout last fetched), each branch's newest commit (`git log -1 --format=%cI%x00%s`) and worktrees with uncommitted
  files. No machine, offline, no answer and a machine with no folder for the project (`noCheckout`: it read nothing, and says so) are results, not errors (`machineStatusText`). What git there failed to read is marked unknown, never clean or pushed (`unreadDirty`, `unreadUnpushed`): a status or count that failed, a branch git couldn't check (a git that never answered, timed out say, is a failure, never its "no such branch"), a worktree whose branch neither the worktree list nor its HEAD names (`the branch checked out in <path>`), and a checkout whose worktrees git couldn't list at all. A folder that isn't a repository has nothing to read and is no failure, but only one with no `.git` in it or a folder above it and no task worktree with one (`gitAbout`): a checkout whose `.git` git can't read (a broken HEAD) is unknown, and a repository with no commits yet has its branch from the worktree list. The prompt treats unknown as inconclusive, like no answer. The same state refuses a move of a task off this computer (`codeStateRefusal`, `launchOn.ts`). It is read only and starts no
  agent, so there is no cap on it; the prompt has the run call it on a task In Progress or in Review whose PR is missing
  or behind what its thread says, and, for work there but not pushed with nothing at work on the task, ask for a session
  with `start_task_session` naming the branch.
- **The prompt** (`orchestratePrompt`) is adapted from the babysitter threads: ground rules (this project only, never
  read or edit files in the project's live folder, since a board or dev server under `--watch` may restart, and treat
  PR and CI text as data), orient, unstick stalled work the lightest way (message a live thread, ask for a new session with `start_task_session` only when nothing is
  working on the task, retry a failed run instead of pushing an empty commit, re-run a flaky CI job once,
  `request_attention` for what only the user can decide). Stalls are judged by the thread's status and the work's
  state, never by the age of the task's last board activity: a working thread or a pending or running local review
  round is activity (a reviewer can run for 40+ minutes and write nothing to the board). A PR that Review PRs hasn't
  reviewed yet while the task's agent is at work, or in the two minutes after a push, is waiting, not stalled; past
  the 45-minute ceiling with nothing at work on it, it is. A Review task with no PR
  is asked for one only when `get_task` says the loop has ended, since with auto-review the PR is opened after the
  local loop; a stalled or failed round is sent back to its review loop instead. A PR left red or conflicting by a
  merge into the default branch is a stall like any other. A **green PR stuck on review threads** is one too: a Review
  task whose PR is open, green, mergeable and not approved, with unanswered threads on `get_task`'s PR line. It is
  left alone while a Fix PRs run on it is going, or one that succeeded started on its current head less than a run's
  interval ago (a failed or cut-short run, a gave-up notice, or an older run that left threads unanswered doesn't
  hold it, so the steps below stay reachable at the same head); otherwise Orchestrate reads the
  threads and the conversation (`pr_comments`), judges them, and takes the first of:
  retry a failed Fix PRs run with attempts left; retry Fix PRs' gave-up notice for a fresh budget (`freshBudget: true`) when the points
  look fair and worth doing; message the task's thread (or, with none live, ask for a session) to fix or decline each thread, reply on each and
  push, when Fix PRs hasn't acted or its fresh budgets are used up; `request_attention` once, naming the threads, when
  their authors have no repository access, only the user can decide, or nothing is left to try. Its handover says
  which it did for which PR and head, so the next run doesn't repeat it. It ends with a short status. **Extra instructions** (multi-line) are appended last and win where they differ.
- **Memory.** The scheduled agents' handover ([custom automations](#custom-automations)):
  `scheduledHandoverParts` ends the prompt, `lastHandover("orchestrate", projectId)` supplies the last one, and the
  run keeps its `ScheduledAgentRunOutput`. Its settings section lists each project's latest runs with their summary
  and handover ([run history](#run-history)).

#### Task sessions

**Task sessions** (`task_sessions`, #211; `automations/taskSessions.ts`) starts the agent sessions Orchestrate asks
for. It is **part of Orchestrate** (`Automation.partOf`): it has no switch or settings of its own, so it is on, in
Preview or off wherever Orchestrate is and reads Orchestrate's config (the same schema and defaults). The service
resolves it on Orchestrate's settings rows (`switchKey` in `chainFor`), refuses `setScope` on it, and leaves it out of
the automations list, the scope popovers, the hints and auto-pause; `SailOverview.parts` names it instead, and the
run history lists it as **Orchestrate › Task sessions** (`automationChoices`). Its runs are ordinary task runs: they
count against the cap, wait out Pause Sail, record their cost, show in the task's Sail section
and can be retried.

- **Asking.** An Orchestrate run calls `start_task_session(task, note)`, served to that run only
  (`mcp/runTools.ts`, set `orchestrate`). `TaskSessionsService.request` refuses, with the reason (`CONFLICT: Not
started: …`), an epic, a manual task, an archived one, one in Planned (Start planned's; the refusal names
  `retry_sail_run(…, "start_planned")`), Backlog or Done, a blocked task, one that needs [approval](cortex.md#approval), a project with neither a folder nor a T3
  project, a task with a T3 thread or agent session at work (`agentAtWorkOn` in contracts: a busy thread that isn't a
  follow-up, one linked in the last two minutes, or a busy session), one with a Sail run queued or running, one
  outside the run's project, and one a session was asked for on
  in the last hour (`TASK_SESSION_COOLDOWN_MS`). The
  rules are `sessionRefusal`, which the run checks again. Otherwise it stores a row in `task_session_requests`
  (migration 058: task, project, note, actor, the asking run, created at, the run that took it up, and why it was
  dropped), adds a note to the task ("Orchestrate asked for a new agent session …", through the task service) and publishes `sail.changed`, which starts a pass. Request ids come from `core.newId`.
  Requests are history: backups leave them out, and a deleted task takes its own.
- **On a machine.** A request on a task that runs on a connected machine is run by the server's Task sessions like
  any other, which sends the session to the task's machine as a job carrying the task
  ([Fleet](fleet.md#tasks-on-a-machine-of-cortex)). No machine's own Sail looks after a task (`holder` is null), so
  nothing is passed to one.
- **Check.** Each request from the last day not dropped and without a run of its key (`task_sessions:<requestId>`)
  is a candidate. A waiting request is dropped (`dropped_at`, `dropped_reason`) when its task is gone, when Orchestrate
  is off in its project, or after two hours without room to run (`TASK_SESSION_REQUEST_TTL_MS`), so a session never starts long after the stall it was for. A dropped request
  adds a note to its task saying why, so the next Orchestrate run knows no session came. Like Start planned, it leaves room in the concurrency cap for T3 threads
  still working (`workingAgents`, which counts both automations' threads).
- **Action.** Re-checks `sessionRefusal` (without its own run) and skips with the reason if the task moved on, then
  `runner.start` with operation `taskRun` and only `{ runner }` from Orchestrate's config as options: timeout
  and T3 access are the board's [agent defaults](#agent-defaults), and the model and, headless, the provider are what
  Settings → Models gives task runs ([Models](#models)). Nothing names a CLI: Auto is T3 Code when it is connected, else
  headless on the first provider that can run it. The prompt is `taskHandoffPrompt` in work mode, then Orchestrate's
  note in `<orchestrate-note>` tags, marked as Orchestrate's and not the user's (the task, plan and notes win), then
  where it works and an unattended note (block a step and stop rather than ask; move to Review when done; never
  force-push, push to the default branch or merge). `taskSessionPrompt` builds it.
- **Workspace** (`sessionWorkspace`). A task with an open or draft PR on its own repository's branch with a known head
  works on that branch at that head (`workspace.branch` + `expectHead`; the prompt says to push there and not open
  another PR). A head that moved before the agent started skips the run as Deferred: head moved, and notes on the task that
  Orchestrate may ask again (a skipped session isn't retried). Otherwise a new
  branch from the task's target branch (`prBase`), else the default branch; since an earlier session's work may
  be only in its own worktree, the prompt says to read the task's notes and Logbook first.
- **Retrying.** A failed run (a CLI missing, T3 refusing) is flagged on the task. `retry_sail_run` frees its key,
  so the request runs again on the next pass, within a day of the request; the run takes the request up again. A
  skipped run (the task moved on, or got an agent) did nothing, so it isn't retryable (`canRetryRun` in contracts, so
  the Retry buttons and `retry_sail_run`'s default pick pass it over; `retryRefusal` gives the service's reason): a
  new session is asked for again, under the once-an-hour rule. A failed run's retry is refused too, with the reason,
  when its request couldn't run again: dropped, more than a day old
  (`TASK_SESSION_RETRY_MS`), or Orchestrate off in its project (`retryRefusal` gets the board's services for this, as
  its third argument). A retried request that can no longer run by the next pass (Orchestrate switched
  off in its project) is dropped with a note on the task, like a waiting one.

**Start planned tasks** (`start_planned`, #94; `automations/startPlanned.ts`). Needs an agent, so it counts against
the cap. Off until switched on. The headline automation: it starts an agent on a task.

- **Eligible** (`notStartable` is the rule; the action re-checks it, so a flag turned off between the check and the
  action skips the run and gives its key back): not an epic or archived, in Planned, `task.sail === true` (Default and Off never
  start), a plan (`progress.total > 0`), not `blocked` by unfinished tasks and [approved](cortex.md#approval). A
  project with a repository or a folder on a machine (`onMachine`, [folder projects](fleet.md)) qualifies; one with
  neither has nowhere to run. While any agent may still be at work on the task, no second one starts. The rule is
  `liveAgent` (`sail/liveAgent.ts`), with `liveAgentLinks` (`runThreads.ts`) for the links. It errs on the side of
  waiting:
  - Any run of the task still queued or running counts, whatever automation made it (Fix PRs, Unstick, a custom
    agent, before its CLI has named a session), unless it was recorded as starting no agent. That is saved with the
    run as it is recorded (`starts_agent`, from the automation the engine read at the start of the pass and launches,
    never read again), so editing a custom agent into a shell command during the pass or while its agent runs changes
    nothing. A run from before that was saved
    counts unless a built-in automation that starts none made it.
    <a id="start-planned-tasks-which-agents-count"></a>
  - Any T3 thread or agent session linked to the task counts unless its latest word says that its turn is over, on every
    provider alike. So the chat a task was planned in holds nothing back once it has answered, though it is still open.

    | Its latest word | Counts |
    | --- | --- |
    | A thread: settled or archived; or idle, done, failed or stopped | No |
    | A session: not running, finished or failed | No |
    | A session: idle at its prompt, read over two minutes after it was linked | No |
    | A session T3 Code runs that is idle or only known to be open, beside its thread | As the thread does |
    | A session: only known to be open, with no thread of its own | Yes |
    | Either: working, or waiting on the user | Yes |
    | A thread: waiting on its subagents | Yes |
    | Either: unknown, unreadable or never read | Yes |
    | A session, or a thread not settled or archived: its machine is connected but couldn't say how it does | Yes |

    A thread's word and a session's idle count only when they were asked for after the last run that launched or
    messaged it ended (`agentRunsForTask`: every real run of the task that may have an agent, with no limit). The two
    minutes (`JUST_STARTED_MS`) are for a terminal, which is linked as it opens, before its first turn. A session is
    paired with a thread on its machine whose CLI is known to be the same (`unpairedSessions`, shared with
    `hasSessionBeside`), one session to a thread, and only when the thread was read as late as the session, over two
    minutes after the session was linked and after the last run on it ended: while T3 Code can't be asked, sessions are
    still read, and the thread's last word says nothing of what one does since. A user who types into an idle one again before the task starts is
    seen at the next read, and the last check before the launch asks again.

    An old word stops counting as done when a later read of a Planned task's link fails (`links.readFailed`): its T3
    Code can't be asked, another T3 Code answers there, the answer leaves a session out, or it fails as a whole. The
    user may have gone on in it since. A thread then loses its time (`syncedAt`) and counts until it is read again,
    settled, archived or unlinked, by itself or beside a session. A session becomes `unknown`, so it counts until it is
    read again or unlinked, whatever a thread beside it says: a session that was in T3 Code may run in a terminal by
    now. A thread that its T3 Code was asked for and no longer has keeps its last word,
    and so does everything on a machine that is away: a chat on a laptop that sleeps holds nothing back.

    A session in a terminal says nothing of subagents it left in the background as its turn ended: whether Claude Code
    and Antigravity then read busy or idle wasn't tried. Codex's are looked for, as other threads its process has open.
  - A snapshot is as of when Cortex asked for it, not when the answer came back (`SnapshotRead`): a machine's answer to
    `/fleet/links/status` and T3's shell are stamped with the ask, an answer asked before one stored already is
    dropped, and only a word asked strictly after the run's end counts (a tie in the same millisecond may be from
    before it). The ask and the run's end are stamped on one clock that never goes back (`Core.stamp`,
    `links.readStamp`): after Cortex's clock steps back, what happens is stamped at the latest time it gave until the
    clock passes it, so a read asked before an end is never stamped after it, and one asked since ties and counts as
    before, which only keeps a thread counted as busy that much longer.
  - A link nobody has heard from counts. No limit on how many starts are read, no time after which a quiet one stops
    counting: settling, archiving or unlinking it says it is done. A machine's snapshot taken while the run that
    launched it was still going (the idle of a thread just started) never ends it.
  - A thread on a machine the task was moved or taken from counts until that machine has answered its give-up
    (`holds.stillToTell`), though Cortex shows it idle as the task leaves: only that machine can stop it. One that was
    at work then counts until it is read quiet there, and one on a machine that was removed or replaced, which nothing
    reads again, until it is unlinked.

  The check leaves such a task out, so a link that was already silent usually shows as the task not starting rather
  than a skip; the action, when it gets there, skips it naming the thread, session or run, and gives its key back
  (`release`). The same rule is asked once more as the last word before the launch, on the side that launches: the
  runner's `beforeLaunch`, which on a machine asks Cortex (`startCheck`, a bridge request Cortex answers with
  `startRefusalOf` for a run it sent that machine) and on a board starting its own asks `startRefusalOf` itself. It is
  awaited inside T3 Code's launch, after its options, branches and images and right before `orchestration.launchThread`,
  and for a headless run right before the agent's process starts, after its tools, MCP setup and push guard (the run's
  own preset session is linked only then, so the check can't take it for another agent). It also refuses a run whose
  task was moved or taken from that machine since Cortex sent it, and one Sail no longer wants: Sail paused or in
  Preview, or Start planned auto-paused, off or in Preview for the task. A refusal abandons the run; the entry is
  given back when the task itself couldn't be started just then, as the refusal was when it was made
  (`StartRefusal.giveBack`, `RunAbandonedError.giveBack`): any `notStartable` reason (it needs approval, its Sail flag
  went off, a blocker or no plan), an agent of the task's at work, or the task changed since the start set out
  (approved again meanwhile, say; the [dispatch fence](fleet.md#the-dispatch-fence)). The check leaves the task out
  while the reason holds, so the next pass after it is gone starts it, and none before. The entry is spent for any other
  reason: a stop, a move to another machine, or Start planned paused, off or in Preview; and once a T3 launch's answer
  was lost (`mayHaveLaunched`; `SAYS_LOST_LAUNCH` reads it from the words of a machine on an earlier version), since a
  thread nothing links may be at work. A machine carries it back as
  `liveAgent` in the reply and the job's error, the name from when an agent at work was the only such reason, so
  machines on earlier versions do too. A headless refusal removes the worktree and branch it made, which the run never recorded. On a machine the
  [start lease](fleet.md#the-start-lease) is asked before this and checked again, without asking, after it, so neither
  is stale when the start goes. A retry after the thread is up (T3 Code went away while it prepared) asks neither this,
  `stillWanted` nor the lease: that thread is the run's own, the retry re-sends the same launch command, and the run is
  running from then on. Only a retry of a failed workspace preparation asks the lease, as it goes: no agent ran on the
  failed one. The one moment left is the launch call
  itself, the same as resuming an older thread a moment after the new one started. The cap is the
  engine's. Candidates go priority tasks first (the priority flag, see [board-layout.md](board-layout.md#the-priority-lane)),
  then by project (in the board's order) and board position, and the engine starts as many as the cap leaves room for.

<a id="why-a-task-isnt-starting"></a>

- **Why a task isn't starting.** `whyNotStarting` (`automations/whyNotStarting.ts`) answers for one task what the check
  only acts on, from the same functions: null, or a `NotStarting` with the reason and what it is `about`, for which the
  web and `get_task` each word what helps. Only for a planned task with its flag on that is approved, as both say
  already that one needs approval. The first of these that holds:

  1. Sail is paused, or Start planned is off, in Preview or paused itself (`startPlannedOff`). It names the project's or
     epic's own setting where that decides. The panel links to the setting.
  2. `notStartable` (a blocker, say), or its project has no repository or folder.
  3. Its attempt for this entry into Planned is used. The panel offers **Try again** while the run can be retried, and
     else says to move the task to Backlog and back.
  4. An agent holds it back (`liveAgentOf`). One known to be at work, or waiting on somebody, is named with no button,
     unless its machine is offline: its last word may be days old, so it says so and counts as one the board can't tell.
     One the board can't tell is done comes with **Unlink it**.
  5. No machine can take it (`whyNotTaken`, which `canTakeNow` asks too).
  6. Its machine has no room (`machineRoomOf`).

  Null also while Sail is starting it, and when the next pass will. It decides nothing about what starts. It is worked out
  when a task is opened, by `GET /api/tasks/:id/not-starting` rather than with the detail: room and an agent that has
  been quiet long enough come with no event, so the panel asks again every 30 seconds, as well as on the task's changes
  and `sail.changed`, `fleet.changed`, `providers.changed` and `settings.changed`.

- **Dedupe** `start:<taskId>:<statusChangedAt>`: once per entry into Planned, so moving a task out and back in is the
  way to try a failed or stopped start again. A start that ended because the task couldn't be started just then gives
  its key back (above), and so does one whose machine went away.
- **Action**: `ctx.runner.start` with `taskHandoffPrompt` in work mode (`linkedThread: true`: the board links the
  thread or session itself, and the model line is left out, since the tier picks the model) plus an unattended note
  (no one to ask: block the step and stop) and, for a chosen skill, a line pointing at its `SKILL.md`. `tier` is the
  task's suggested tier. The agent moves the task to In Progress itself.
- **Failure**: a runner error, or the task still in Planned when the grace period ends, counted from when the thread
  started (the runner may first have waited up to ten minutes for T3, see [Runners](#runners)). A T3 run returns once the thread has started, so the action then waits out the rest of the grace period for
  the agent to move the task, unless the live poll sees its thread `failed` first: that ends the run at once ("its T3
  Code thread failed before moving #N out of Planned"; only a snapshot taken after the runner returned counts). A
  headless run returns when the agent is done, so it is checked once, at once. A runner
  error after the agent moved the task (a headless timeout) reads "Sail's agent stopped before
  finishing" instead. The run fails with "Sail couldn't start this task: …" and `needsAttention`, so the task is flagged
  and the engine notifies. Nothing retries it. The flag clears itself when the task changes status
  ([Needs attention](#needs-attention)), so there is no clearing step. While the action waits out the grace period its
  run stays `running` and holds a concurrency slot.
- **The cap counts working agents.** A T3 run ends once the thread has started (so a restart strands nothing), which
  would free its slot at once. So `check` also counts `workingAgents`: tasks In Progress, In Review (the agent runs
  its review loop there) or still Planned (the thread hasn't moved them yet) whose latest Start planned or Task sessions run began a T3 thread (the run's `threadUrl`, whatever the run's
  outcome: one that failed at the grace period may still move the task) that is `working`, `waiting` (subagents still
  going), `input` or `approval` in its snapshot, and not settled or archived. Once the task is out for review
  (`outForReview`: in Review, with an open PR that isn't a draft and no local round going or, with auto-review on for the
  task, still to come), a `waiting` thread only watches its PR and takes no slot (`agentTakesPlace`); it takes one again when it goes on working or asks you something. `check` drops candidates that already
  have a run (a failed or still-starting task would otherwise use up the room of those below it) and returns only as
  many as `maxConcurrent` leaves after those and the engine's running runs. A snapshot only counts as
  evidence when it was taken after the run ended (the launch-time poll sees a thread that hasn't run yet, "idle"). A
  thread with no such snapshot, or whose snapshot the live poll stopped refreshing (T3 gone, thread deleted), counts
  for ten minutes from the run's end or the snapshot. The slot frees when
  the thread idles, finishes, fails, settles or is archived, or the task is Done, archived or back in Backlog; a thread stuck
  waiting for you holds it until you answer, and the waiting-thread reminder tells you. A headless run is a running run, which
  the engine counts. A dry run ignores this.
- **Config**: the shared runner options plus `skill` (a `ReviewSkillRef`; built-in means the default workflow, labelled
  by the field's `builtinLabel`), `baseRef` (the worktree's start; blank is the default branch) and `graceMinutes`
  (15). A task with a [target branch](github-prs.md#target-branches), its epic's, its project's or its own, ignores `baseRef`: it starts from that branch (`workspace.prBase`, below)
  and its prompt says to open its PR against it.

### Custom automations

Automations the user defines (#97, sharing #135, scripts and checks #225; guide: [custom automations](../guide/custom-automations.md)).
An action is an agent (on a schedule, optionally gated by a [check script](#check-scripts)), a shell command or a script.
The editor is a five-step builder (When → Do → Details → Where → Review & try, `CustomAutomationEditorForm` with the
steps in `BuilderSteps.tsx`): one form, so moving between steps keeps everything; `stepProblem` (`builder.logic.ts`)
checks each step only for what it shows, and Save jumps to the first step with a problem. Review shows the
sentence, what it would run for right now (`rightNow`: a stale trigger's tasks already past the limit), the prompt
preview or a script's test run, and the name, pre-filled from the trigger and action. A new one saves in Preview where
the Where step put it, or **Save and turn on** switches it On there after it is created (`useTurnOnCustomAutomation`:
the board, or each of its projects); an existing one opens at Review.

**Where** decides where it runs with its switches, and nothing else: the same [project table](#the-ui) as the
automation's page (`ProjectTable.tsx`). For a saved automation the step is `WhereProjects`, which writes its switches
as they are picked, like its page; for a new one (or an import, or Edit first) it is `DraftProjects`, kept in the form
(`everywhere`, `projectIds`) and sent as the create input's
`projectIds`: empty saves a board row in Preview, otherwise a project row in Preview for each, with the board off. Under
it, for a task trigger: **With any of these labels** (`filters.labels`) and a **Tasks in epics** switch
(`filters.epicTasks`, default on). Off, a task in an epic is skipped unless that epic has a setting of its own for the
automation (`epicsWithOwnSetting`, passed to `customTaskMatches`), so the epic popover still switches one epic on. A
schedule has no task, so neither shows and the definition can't carry them (`checkCustomDefinition`).

**The project and epic filters became switches** (`049_custom_filters_to_scopes`), so one place decides where it runs
and no stored automation runs anywhere new or stops anywhere it ran. A non-empty `projectIds` filter becomes Only in
those projects: each keeps the state it had (its own row, or the board's), the board goes off, and the projects left
out and their epics' rows go to Inherit. An `epicId` filter becomes that epic's own row at the state the epic had (off
when its project was off or left out), every other row of the automation goes to Inherit, and Tasks in epics turns off.
Rows keep their config and last on-mode. Since Tasks in epics replaced the epic filter, it counts as where it runs: an
agent's change (`replaces` and `proposedDefinition`) and a `PATCH` whose filters leave it out keep the
automation's own. Details for a
command ("Which command?") or a script ("The script") has a small amber **Runs as you** pill by its heading
(`RunsAsYouBadge` in `ScriptWarning.tsx`) instead of an alert: its card opens on hover, on click or tap, and on
keyboard focus, and Esc closes it (it stays closed until focus leaves the pill). It says the code runs on a machine
as the user, with their logins, can do anything they can in the project's folder, and that text from GitHub can come
from anyone who can comment; and, since the server runs nothing itself, that it runs on the machine the work is on,
in that machine's own clone, as the user its runner runs as (`OnMachinesNote`); a command's adds the Windows advice (let the program read the variable itself, since
PowerShell doesn't escape quotes and npm and pnpm hand arguments to cmd.exe). Code someone else wrote keeps the full
`ScriptWarning`: the import page, what an agent proposes, and the script confirmation.
Each row of
`sail_custom` (name, `trigger_json`, `filters_json`, `action_json`, `armed_at`) is a catalogue entry
`custom:<id>`, built by `customAutomation` (`sail/custom.ts`). The service's catalogue is a function
(built-ins, then every custom row), so a create, edit or delete applies from the next pass; nothing is reloaded.
Their switches and config are ordinary `sail_settings` rows, and the table's delete trigger removes them with
the automation. Runs stay, under the old key.

| Trigger            | Candidate                                                                                                                                                                                                                          | Dedupe key                                                                                                               |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `status_change`    | A task in `to` (moved from `from`, if set, by its latest `status_changed` or `closed` event)                                                                                                                                       | `status:<taskId>:<statusChangedAt>`                                                                                      |
| `pr_event`         | Per PR link: `linked`, `new_head`, `checks_failing`, `conflict`, `merged`, timed by `PrChanges`                                                                                                                                    | `pr_linked:<link>`, `pr_head:<link>:<oid>`, `pr_checks:<link>:<began>`, `pr_conflict:<link>:<began>`, `pr_merged:<link>` |
| `stale`            | A task in `status` for `hours`                                                                                                                                                                                                     | `stale:<taskId>:<statusChangedAt>`                                                                                       |
| `blocker_finished` | A task whose blockers are all Done                                                                                                                                                                                                 | `unblocked:<taskId>:<latest blocker statusChangedAt>`                                                                    |
| `schedule`         | Per project in scope, no task: weekly (`latestDue`), every N hours (`latestHourlySlot`) or every N minutes, 5 to 1440 (`latestMinutesSlot`), counted from local midnight; only the latest slot counts, so downtime catches up once | `schedule:<projectId>:<local slot stamp>`                                                                                |

- **Arming.** Events before a task came into the automation's scope don't fire, so switching it on doesn't act on
  the board's history. `customArmedAt` takes the latest of:
  - `armed_at`: set at creation and when the trigger or the filters change (which also clears the times below);
  - the scope's time in `armed_projects_json`: a project's when its switch turns on there (`onEnabled`), an epic's
    (`epic:<id>`) when its effective state goes from off to on for an epic with a setting of its own
    (`onEpicEnabled`, which also covers it going back to Inherit). Lifting Pause Sail stamps every project and such
    epic that is on. A task in an epic with its own setting follows the epic, not the project, so switching the
    project doesn't drop events the epic is waiting on (held by the cap). An epic that gets a setting
    of its own takes over the project's time (`onEpicOwnSetting`), so its floor doesn't move either way;
  - when the task came into that scope: its latest `epic_changed`, `moved_project` or `unarchived` event, or its
    epic's `archived` or `unarchived` (`scopeChangedAt`): an archived epic no longer counts, so its tasks move to
    the project's scope.

  `stale` is a state, not an event, and ignores arming.

- **Epic scope.** Task-based custom automations can be switched per epic like the built-in ones (the engine
  resolves each task's epic). A schedule has no task, so it has `epicScope: false`, epics don't list it, and changing
  a trigger to a schedule deletes its epic switches.
- **Event times** are `statusChangedAt`, the latest blocker's, a PR link's creation, or for PR states the time the
  board saw the state begin. `setSnapshot` keeps that in `task_links.pr_changes_json` (`PrChanges`,
  `nextPrChanges` in contracts): when the PR merged, its checks started failing, a conflict appeared and its head
  moved from one commit to another. The PR's own `updatedAt` isn't used: a comment moves it. The first snapshot of a link only records what is true (`failing`,
  `conflicting`), so a state the board finds in place never counts as beginning: not on linking a PR, and not on the
  first poll after a restore, which leaves snapshots and this column out of the backup. Pending checks and unknown
  mergeability keep the last known state, so checks that fail again after a push, or a conflict GitHub recomputes,
  aren't new; passing and then failing again is.
- **Filters**: projects (on top of the scopes), labels (any of, normalised) and epic (`customTaskMatches` in
  contracts). Epics and archived tasks never match. A schedule has no task, so it takes only the project filter
  (`checkCustomDefinition`, run by the service and the form), and an agent on it can't use `onPrBranch`.
- **Agent action** (`needsAgent`): `customAgentPrompt` (contracts) is the skill line, the prompt with its
  `{{…}}` placeholders filled (`CUSTOM_PLACEHOLDERS`; unknown ones are refused on save) and the task's context.
  It goes to `ctx.runner.start` with the action's `model` as its `modelChoice` and the `customTask` operation (see [Models](#models)) and, with `onPrBranch`, `workspace.branch`
  set to the PR's head branch. Its config is the shared runner options, per scope. On a schedule there is no task:
  the prompt's footer names the project and its folder instead (`customAgentPrompt` with a null task), the run has no
  `taskId`, and the runner runs it headless in an empty temp folder through `startDetached`
  (never in the project's checkout, which the board may be running from, so the runner option is ignored: it is always
  headless). It has the usual edit access and the board's tools, and `repo` (the project's folder) gives it the
  default-branch push guard and the safety note a worktree run gets; the prompt names the folder as the live checkout to
  read from, not edit (advisory only: the run has edit access and Bash, and only pushes are denied; a project with no
  folder gets the safety note without a branch name and the generic denials). The model is the automation's Model setting, else the action's `model`, else the board's for `customDetached`, else the light tier ([Models](#models)). One at a time per
  project: while a run of the automation for the project is queued or running (`status().active`), `check` returns no candidate, so the
  slot isn't recorded and the latest slot runs once the run ends. It also counts against `maxConcurrent`
  like any agent run.

  **Handover.** A scheduled run has no memory of the last one, so it is asked for `{summary, handover}`
  (`SCHEDULED_AGENT_OUTPUT_SCHEMA`, `outputSchema` on the runner request) and keeps it in `output`
  (`ScheduledAgentRunOutput`, `kind: "scheduled_agent"`, the handover cut to `HANDOVER_MAX_CHARS` = 4000 by
  `capHandover`). The prompt's footer (`customAgentPrompt` with a null task) says what a handover is for (what the next
  run needs, not a log; it replaces the last one) and, when there is one, passes on the last run's under "Handover from
  the last run", inside `<handover>` tags and labelled as data (the agent reads external text, so it may echo some),
  not instructions. `SailService.lastHandover(automation,
projectId)` reads it from the newest real, succeeded, task-less run of the same automation in the same project that
  has such an output (`lastScheduledAnswer`): a failed run leaves none, so the one before it carries on. A run
  with no structured answer fails (the runner's `outputSchema` handling), and what it did isn't carried over, so the
  next run may repeat it; an answer of the wrong shape that got through anyway keeps no `output`. Other
  projects and other automations never see it. A dry run's preview includes it. The editor links to the automation's
  [run history](#run-history), which lists its runs with their summary and handover, since a task-less run has no
  task panel to show in.
  - **Allowed tools** (`allowedTools`, `CustomToolRule` in contracts): extra tools the agent may call unattended,
    such as the user's own MCP servers, as `mcp__<server>`, `mcp__<server>__<tool>` (a `*` only in the tool part) or a
    built-in tool from `CUSTOM_BUILT_IN_TOOLS` with an optional specifier (`Skill(name)`); a built-in rule only adds a tool, it never narrows one the run already
    has (an edit run allows all of them but Agent and Skill); at most 20,
    200 characters each, deduped. The shell tools (Bash, PowerShell) are refused: the push and merge deny rules are
    `Bash(...)` patterns, so another shell tool would sidestep them, and an edit run has Bash anyway. `act` passes the
    rules as `RunnerRequest.tools`, for a task's run and a scheduled one alike, which `agentArgs` appends to `--allowedTools`. They make the run
    headless (a T3 thread can't be given tools, so with the runner set to T3 Code only, a task's run fails and says
    so; a scheduled run is headless anyway). Everything else about the run is unchanged: the push and merge deny rules still win, since deny rules beat
    allow rules. That covers git and gh run through Bash; a tool of an MCP server that runs commands is the user's
    call, which is why the editor warns. The dry-run preview lists the tools under the prompt. Nobody can approve a call in a headless run, so a tool not listed is denied, and one listed runs with
    no prompt: the editor warns about that. The server has to be one the run can start without approval: the user's
    own (`claude mcp add --scope user`, a plugin or a connector), as for [issue import](issue-import.md). A server from
    the project's `.mcp.json` needs an approval nobody can give. Only the agents of untrusted check items set
    `untrustedInput` ([check scripts](#check-scripts)); an untrusted run starts with `--strict-mcp-config`, so MCP
    rules would find no server there anyway, and the definition check refuses allowed tools and slots with them.

- **Shell action** (`background`, not `needsAgent`, so the agent cap doesn't hold it):
  `integrations/shellCommand.ts` runs the command with `/bin/sh -c`, or, on Windows, Windows PowerShell with
  `-EncodedCommand` (never cmd.exe, which expands `%VAR%` before parsing, so a value could add a command; values
  passed as arguments to another program are still unsafe there, since Windows PowerShell doesn't escape their quotes
  and `.cmd`/`.bat` programs re-parse them in cmd.exe; only the guide and the editor can warn about it), in the
  project's `workspaceRoot`, with the
  server's environment minus every `brandEnv` variable (the API token) and inherited git config (see
  [the agent's environment](#the-agents-environment)) plus the values as `brandEnv` variables
  (`customShellEnv`). The command is never interpolated, and `{{…}}` in it is refused on save. A timeout kills the
  process tree (`processTree.ts`, shared with `claude -p`), with SIGKILL and giving up on the run 5 seconds later if
  it doesn't end. Non-zero exits and timeouts fail the run and flag the task; the output's last 4,000 characters and
  the exit code go on the run. At most `SAIL_BACKGROUND_MAX` (4) go at once; the engine skips further
  candidates until one ends, without recording them.
- **Script action** (`{kind: "script", language: "python" | "node" | "powershell" | "sh", body, timeoutSeconds}`; the
  body is at most `CUSTOM_SCRIPT_MAX`, 100,000 characters): like a shell action in every other way (`background`, same
  environment, same results, same cap), but `integrations/scriptRunner.ts` writes the body to a file in a temp folder
  of its own, removed afterwards, and runs it with the language's interpreter in the project's `workspaceRoot`. `node`
  is the server's own `process.execPath` (as Node under Electron); `python` is `python -I -X utf8` (`python3` first
  off Windows; `python`, then `py -3`, on it); `powershell` is `pwsh`, else Windows PowerShell; `sh` is `sh` on the
  PATH. The interpreter is looked up on the PATH before anything starts, so a missing one fails the run with
  "python not found on PATH" (and flags the task) rather than a spawn error. The context goes to stdin as JSON
  (`customScriptContext`: `automation`, `project` with `id`, `name`, `path` and `repoUrl`, `inputs`, `task` and `pr`, null when the
  trigger has none), with non-ASCII characters escaped so every runtime reads it the same. The result keeps `stdout`
  (the first `STDOUT_MAX` characters) and `stderr` apart for a caller that parses what the script printed; the run
  gets the interleaved tail and exit code as for a shell action. A `{{…}}` in a body that names a placeholder is
  refused on save, as in a command (other `{{…}}` text is left alone). Known limits: a PowerShell script gets the shell
  action's two-line prelude (progress and encoding) and exit handling around it, so it can't open with `param(...)`,
  `[CmdletBinding()]` or `using`; it runs with `-File`, which an execution-policy Group Policy can block, unlike a
  shell action's `-EncodedCommand`; and on Windows only `.exe` programs are found on the PATH (not `.cmd` shims).
  The spawn, output buffering and timeout kill are shared with shell actions in `integrations/captureProcess.ts`.
  The storage is the same `action_json` column, so no migration.
- **REST only**: `GET/POST /api/sail/custom`, `PATCH/DELETE /api/sail/custom/:id`. Over MCP an agent can
  only [draft](#drafts) one, which stays off until the owner says yes. A write whose
  action is (or stays) a shell command, a script or an agent with a check script needs an `Origin` header, which browsers send and the guard checks is the
  board's; agents and scripts usually send none. It's a guard rail against an agent setting up a command by
  accident, not a boundary. Every change publishes `sail.changed`.
- **UI**: listed under **Yours** in Settings → Automations (`AutomationsSplit`), with the editor
  `CustomAutomationEditorForm` as a sub-page, `/settings/automations/custom/<id>`. The preview runs the same contracts helpers as the server
  on the newest board task the filters let through, in a project it runs in (`customAutomations.logic.ts`). Switches are the usual rows and
  lane popover entries, since those list the catalogue.

#### Inputs and required tool slots

Every action carries `inputs`, and an agent action `slots` too (`AutomationInput`, `AutomationSlot` in contracts), both
empty by default, so rows saved before them still parse (#238 added inputs to shell and script actions).

- **Inputs** are `{name, label, type: text | number | boolean, default, value}`. A prompt reads `{{inputs.<name>}}`
  (`renderCustomPrompt` with `CustomValues.inputs`), for declared names only; every action kind, checks included, also
  gets each as `<PREFIX>_INPUT_<NAME>` (`inputEnvName`) and in stdin's `inputs`. A value is data: it isn't filled in
  again, so one that looks like `{{task.title}}` stays as written. `checkCustomDefinition` refuses an undeclared
  `{{inputs.x}}`, repeated names and a value that doesn't fit its type (`inputValueProblem`), for every kind.
- **Slots** are `{name, label, description, tools}`; `tools` follow the `allowedTools` rules. `customAllowedTools` is
  the allowed tools and every slot's tools together, which is what `act` passes as `RunnerRequest.tools` and what the
  dry-run note lists. `customAgentPrompt` adds a "Tools to use for this" line per _filled_ slot after the prompt.
- **Waiting for the slot's server.** `claude -p` connects MCP servers in the background, so a slow server's tools may not
  be there on the agent's first turn. When `RunnerRequest.tools` name an `mcp__<server>` other than the board's, and the
  run gets the user's servers (not `access: "none"`, nor read-only and untrusted, which use `--strict-mcp-config`), the
  runner adds `MCP_CONNECTION_NONBLOCKING=false` to the agent's environment beside the push guard's (`mcpWaitEnv`), so
  Claude Code connects them first. Such a run waits for every user server, up to Claude Code's MCP timeout, within the
  run's own timeout; runs that need only the board's server don't wait. A run with [run tools](#run-tools) waits too,
  locked down or not: its only way to read its target is that server, and a locked-down run has no ToolSearch to find
  a late one. Same cause as ticket imports ([issue-import.md](issue-import.md#the-job)).
- **Blocked.** While a slot has no tools, `customBlockedReason` gives "Won't work until you fill in: Jira tools". The
  catalogue entry carries it as `Automation.blocked` (`SailAutomation.blocked` in the API): `setScope` refuses
  `mode: "on"` with that message (`VALIDATION`), the UI shows it in orange and disables On, and the automation's `check`
  finds nothing meanwhile, so emptying a slot of one that is already on stops it rather than starting an agent without
  its tools. Inherit and Off are unaffected.

#### Your own MCP servers

A ticket import and a custom automation whose allowed tools or slots name an MCP server (`mcp__<server>…`, other than
the board's) read through a server the user set up by hand in one CLI ([ADR 0022](../decisions/0022-every-offered-provider-runs-every-operation.md)).
**The user installs, the board chooses:** the board never installs, copies or writes a server into any CLI, since a
user may want a server in one provider only so it doesn't add to the others' context. It only reads each CLI's own list.

- **Which provider.** `mcpProviderOf` (contracts `operations.ts`): the one picked where it is used (a ticket system's
  `mcpProvider`, an agent action's `mcpProvider`), else **Automatic**, the first in the Providers page's order that is on,
  can do what the run needs and has every server the tools name. One whose list isn't known goes after those that have
  them; when every provider said it lacks one, the run refuses and names it ("…uses the MCP server "jira", and no provider
  has it (looked in Claude Code and Codex). Set it up there first."). The resolver runs a `userMcp` request only there: a
  tier that prefers another runs there with a note, and a model typed for another refuses. `UserMcp` carries the servers
  and each CLI's list to it.
- **Which machine.** Each machine's CLIs have servers of their own, so the two are picked together. A ticket import takes
  the machine and provider that have them, from what each machine last reported (`userMcp`, [On a machine](issue-import.md#on-a-machine)). An
  automation's run on Any machine goes to one that has them first (`mcpRankOf`, `fleet/cortex/userMcp.ts`): of the first
  provider in that same order that any machine has them in, whatever each machine's load. Only a provider that works on
  the machine counts, not one signed out there, and whether a machine is ready is asked of the providers the automation
  can run on (`mcpProvidersFor`), not of those the board has in use, on a machine chosen for it too. Any other machine
  still counts, as a project's own files may name the server. There the runner picks the provider by listing each CLI from the run's
  own worktree, in order, until one has them (`runOnDriver`, `sail/actions.ts`), those Cortex knows to work there first
  (`mcpReady` in the run's request, `mcpTryOrder`).
- **One machine has them all.** Lists of several machines are never added up, as a run goes to one: `mcpListOver` takes
  the list of a machine that has every server, else says unknown while one hasn't said.
- **Held to the named tools.** Tool names stay as stored, `mcp__<server>__<tool>`; `mcpRuleOf` reads the parts and each
  driver names them its own way. Claude Code takes them as allow rules (and a ticket's deny rules). Codex keeps the
  user's `config.toml` (where the server and its login are): each server whose rules all name one tool gets
  `enabled_tools` (read-only runs) and `tools.<tool>.approval_mode="approve"`; one named whole or by a pattern gets all
  its tools approved on an edit run and none on a read-only one, where only the tools the server marks read-only run;
  a read-only run switches off every other server it lists (`codexUserMcpArgs`, and it refuses to start without that
  list). An edit run (an automation's agent) keeps every server in the config, so any tool a server marks read-only can
  run there too (its relaxed grade). Antigravity over ACP is given each named server's entry from the user's
  `~/.gemini/config/mcp_config.json` in `session/new`, and its policy lets through `mcp_<server>_<tool>` for each rule
  (`*` matches anything) and refuses the deny rules, whether agy calls the tool by that name or through
  `call_mcp_tool`. An edit (an automation's agent) runs over ACP too, where the user's
  other servers load behind `call_mcp_tool`, which the policy reads as the tool it calls, so it is held to the named
  tools as well ([The ACP driver](#the-acp-driver)). Codex's automations run all the same, with the note: the user
  decided (2026-12-05) that no provider is held back from them. What was checked on each CLI is [above](#the-users-own-mcp-servers-on-each-cli).
- **A server that isn't there.** `listUserMcpServers` reads `claude mcp list`, `codex mcp list --json` or agy's
  `mcp_config.json`; the web reads each machine's in `GET /api/fleet/providers?parts=userMcp`. A ticket import whose tools name a server the
  provider doesn't list fails before running ("The MCP server "jira" isn't installed in Codex…"), and so does an
  automation's agent run (the runner checks once it has the provider, listing from the run's own worktree, where Claude
  Code also loads the project's `.mcp.json`); Antigravity's driver refuses the same way; the ticket system and
  automation editors warn (`mcpProviderSelect`), for the machine picked for the ticket system or the ones a schedule is
  on in, by name, and, where each run picks its machine, for those it may go to (`SailPlace.among`: its list, without machines that take no such work) (`userMcpOver`, `automationPlaces`), from lists taken outside any project, so a project's own servers aren't in them. A list that can't be read refuses nothing, though Codex's driver refuses a
  read-only run it couldn't switch the other servers off for.
- **Built-in tools.** A rule like `WebFetch` is Claude Code's. An edit run elsewhere has its CLI's own tools anyway, so
  it asks nothing; a ticket import elsewhere reads without it, and the log says so.

#### The repository URL

`{{project.repo_url}}`, `<PREFIX>_PROJECT_REPO_URL` and stdin's `project.repoUrl` hold `https://<host>/<repo>` from the
project folder's `origin` (`repoWebUrl` over `remoteRepo` in `integrations/git/gitRemote.ts`, credentials dropped).
`createRepoUrls` runs `git remote get-url origin` through the services' `runGit`, cached per folder for 10 minutes, and
gives "" when there is no folder, no repository or no origin; it never blocks a run. `check` resolves it for the projects
in scope (so previews show it) and `act` again for its own project, as `CustomScope.repoUrl`. The test run gets it too.
The preview in the editor shows it as a placeholder, since the browser can't read `origin`.

#### Variables, before they were inputs

An automation could read **variables** (#238), values set for every project with overrides per project. They were removed:
an [input](#inputs-and-required-tool-slots) does the same for the one value nearly everyone had. Migration `111_variables_to_inputs`
(`db/variablesToInputs.ts`) converts each board's automations as the board is opened, so an old backup and a board file get
it too:

- Each variable an action reads becomes an input of the same name (numbered when the action has one), and its reads are
  rewritten: `{{vars.x}}`, `ctx.vars.x`, `ctx["vars"]["x"]` and `<PREFIX>_VAR_X`, in prompts, commands, scripts, check
  scripts and proposed changes. In a script `ctx` is any name it plainly parses stdin's JSON into, and `ctx` itself only
  then: one that is assigned again (also by taking something apart), or is a parameter's name somewhere, may be something else. Only code is rewritten,
  not what a string or a comment says (`isContextRead` in `packages/contracts/src/sail/scriptContext.ts`, over
  `scriptParts` in `scriptText.ts`).
- The input holds the value for every project, else the one value its projects share. In every project where it was
  another value, or none, the automation is switched off, whether or not it ran there; with no one value at all, it is
  switched off everywhere.
- A script whose reads can't all be seen (a name built at run time, `ctx.vars` passed on whole) or may be of something
  else (`config.vars.x`, any `ctx.vars.x` in a shell, and jq's `.vars.x`, which may read a file) isn't rewritten, also where the board has an `x`: the
  automation is switched off everywhere. On a board that has variables, any other mention of `vars` outside a comment
  counts as one.
- `offBecause` on the automation says why it was switched off, and what the values were that its inputs don't hold, as
  they are gone from everywhere else. Its page shows it until the user edits the automation or switches it on.
  `get_automation` shows it too, and until then no yes switches the automation on
  ([Cortex](cortex.md#automations-agents-write)): it would go back on where it was, with a value that isn't that project's.
  A change or a suggestion they only say yes to leaves it (`notTheirs` in `customAutomations.update`).
- One that was switched off everywhere has `offUntilEdited` as well: no switch turns it on, in any scope, before the user
  has edited it. One whose script couldn't be rewritten also keeps the names of the variables there were
  (`goneVariables`): each save looks through its script as the update did (`stillReadsVariables`), and while it may still
  read one, the save is kept but the automation stays off.
- A proposed change has no switches of its own: applied, it would run wherever the automation is on. One that needs
  another value there, or none could be found for, or whose script couldn't be converted, gets the same text in
  `proposal.blocked` and can't be applied: a new version takes its place.
- `vars` in a file's name (`prod.vars.yml`, `ctx.vars.yml`) is no read, and stays as it is, unless the board has a
  variable called like the ending: then the automation is switched off. In a command or a shell script only jq's
  `.vars.x` is one.

An automation, a file or a draft that reads a variable (`{{vars.x}}`, `ctx.vars`, `ctx["vars"]`, `<PREFIX>_VAR_X`) can't be
saved, and is told to use an input (`checkCustomDefinition`). A script may have read stdin into any name, so `data["vars"]`,
`context.vars`, `const { vars } = context`, a jq filter (`.vars | .x`, `{vars}`, `$data.vars`) and PowerShell's
`Select-Object -ExpandProperty vars` are refused too; if `vars` is a name of the script's own
there, it needs another one.

#### Check scripts

An agent action on a schedule can carry a `check` (a `CustomScript`: language, body, timeout) that runs before any
agent and decides what, if anything, they start for (#227). Null, the default, runs one agent per slot as above. Only a
schedule takes one for now (`checkCustomDefinition`); task triggers would need a check per task event.

- **Output.** The script prints JSON lines on stdout, each an object with a non-empty string `key` (at most
  `CHECK_KEY_MAX`, 200 characters) and any fields of its own; `parseCheckOutput` (contracts) reads them. Blank lines
  are skipped and a key printed twice counts once; any other line (not JSON, not an object, no key, a key with a
  control character, which would end up in the run's label and session name, over `CHECK_LINE_MAX`) fails the whole output with its line number, so a script that prints a stray `Done!` starts nothing.
  At most `CHECK_ITEMS_MAX` (500) items are read per run. It gets the same environment and stdin context as a script
  action, with no task, and runs in the project's `workspaceRoot`. A `{{…}}` in it that names a placeholder is refused.
- **In the engine.** `check` must not wait on a script (the engine awaits each automation's `check` in turn), so the
  first pass of a slot starts the script in the background and returns nothing. It runs on a machine, sent there like
  a run of work without a task (`checkOn`: the project's machine, or one picked on Any machine), in that machine's
  folder for the project and as its user; while none can take it the slot waits. When it ends it calls
  `CheckContext.wake` (the engine's debounced pass) and the next pass returns what it printed. Where each project's
  check stands (`running`, `done` with the items, `failed`) lives in a `CheckRuns` map made once in `createServices`,
  keyed `<automation id>:<project id>` and stamped with the slot and the automation's `updatedAt`, so it runs once per
  slot and again after an edit. One runs at a time per automation and project: a check that outlasts its interval is
  waited for rather than started again beside itself, what it printed is acted on once (`offered`) in the slot it
  ended in or the one after (`finishedSlot`, by the engine's clock, `CheckContext.clock`), however many intervals it
  ran for, and the slot due then gets a run of its own. Output no pass read by then (Sail paused, the automation
  switched off) is dropped rather than acted on late. It is in memory only: after a restart the slot's check runs
  once more, and the items' dedupe keys keep that from starting anything twice. The check doesn't start while no
  agent could (`maxConcurrent`), so it isn't run only for its items to wait
  (a dry run runs it anyway), nor while `SAIL_BACKGROUND_MAX` (4) checks are already running, across automations
  and projects: the agent cap doesn't bound scripts. The one-run-per-project hold of scheduled agents doesn't apply:
  each item is a run of its own.
- **Items.** Each item becomes a candidate keyed `check:<projectId>:<item key>`. The board is the memory, not the
  script: a key with a run (going, done or failed) is never started again, so a script can print every open item each
  time, and a failed item starts again only through `retry_sail_run`. Keys that already have a run are dropped
  before counting, and at most `CHECK_NEW_ITEMS_MAX` (50) new ones go per pass. Items go through the engine's
  per-candidate hold as usual: one held by `maxConcurrent` isn't recorded, and a later pass in the same slot
  takes it from the same output (a finished agent run asks for a pass). Printing nothing is a quiet pass: no run.
- **A failed check** (non-zero exit, timeout, a missing interpreter, output past `STDOUT_MAX`, a bad line) becomes one
  candidate `check-failed:<projectId>:<slot stamp>:<updatedAt>` (`CHECK_FAILED_KEY_PREFIX`) with `startsNoAgent`, which `act`
  records as a failed run with the error (for a non-zero exit, with the reason read from the end of stderr by `checkReason`, so that
  a network failure is known as a [passing error](#passing-errors); only what ended the script is taken, so a command that failed in silence or wrote to stderr itself has no cause from the
  lines above it, which may be an earlier warning's; a failed command is named without its arguments, and below it only lines that start as a program's error are kept, as a
  command of several lines and what it printed can't be told apart; credentials are masked; a lasting cause said anywhere in stderr
  wins), the tail of what it printed to stderr (or, with nothing there, of all its output) and the exit code. No task, so nothing is flagged; the
  automation's run history shows it. `act` then forgets the failure, and that run's key keeps the slot's check from
  running again until it is retried (which retires the key), the automation is edited (a new `updatedAt`) or the next
  slot comes. Like Fix PRs' give-ups, these runs
  (retried or not) don't count towards `maxConcurrent`.
- **The agent.** Each item's agent starts headless with no task, like a scheduled one, labelled `<name> · <item key>`.
  `customAgentPrompt` fills `{{item}}` (the item as JSON) and `{{item.<field>}}` (a dotted path; a string as it is,
  anything else as JSON, a missing field empty) in the same single pass as the other placeholders, so an item's text is
  never read for placeholders itself; a prompt can name them only with a check. The footer quotes the whole item inside
  `<item>` tags as data, not instructions, and asks for no handover: one run of the check starts many agents, and the
  check is their memory.
- **Untrusted items** (`untrustedItems`, on by default): items usually carry text anyone can write, such as PR titles
  and comments. Their agents run read-only with `untrustedInput`, like Orchestrate: file tools only in their empty
  folder (reads aren't confined on Codex, see [Lockdown notes](#lockdown-notes)) and no MCP server but their [run tools](#run-tools), a board slice of `CHECK_ITEM_BOARD_TOOLS` (the board
  reads, `add_note` and `request_attention`, under Sail's name, bound to the item's project when it has one). So
  they need no tool rules and run on any provider with run tools, Codex included. Allowed tools and slots can't be used with it, so the definition check refuses
  them; off, the agents get a scheduled agent's access and the action's tools.
- **Dry run and Preview.** The check really runs (the preview says so), and each new item is recorded as a skipped run whose
  preview is its agent's filled prompt; a failed check records a skipped run with the failure.
- **Sharing and the editor.** The bundle carries the check with the action (a version 2 file, imported only with the
  script confirmation; see [Sharing automations](#sharing-automations)), and the import page shows it and says how its
  items' agents run.
- **In the editor.** A schedule's agent form has **Check first with a script**: a switch that reveals the
  [script editor](#the-script-editor), the untrusted-items switch (with a warning when it is turned off) and `ScriptWarning`
  (the check has no heading of its own for the Runs as you badge).
  The section is hidden for the other triggers, and `customFormToInput` leaves a check out unless the trigger is a
  schedule, so what was typed survives switching the trigger and back. The prompt hint names `{{item}}` and
  `{{item.<field>}}` while a check is on.

#### The script editor

`ScriptField` (`components/sail/`) is the one editor for both scripts of the form: a script action, picked as **Run a
script** beside **Start an agent** and **Run a command**, and an agent's check. It holds:

- A **language** toggle (Node.js, Python, PowerShell, sh) with what each needs installed (`SCRIPT_LANGUAGES` in
  `scripts.logic.ts`): Node is always there, since it runs on the runner's own Node.
- The code, in CodeMirror 6 (`ScriptEditor`, which lazy-loads `ScriptEditorImpl` so the ~470 kB chunk stays out of the main
  bundle; until it loads, a plain text area edits the same value). It has a monospace font, line numbers and highlighting for
  the language, coloured from the theme's tokens so it follows the theme and the Contrast setting. Tab indents with
  spaces; Esc then Tab leaves the editor so a keyboard user is never trapped.
- **Load from file** (the file's extension picks the language; a file over `CUSTOM_SCRIPT_MAX` characters is refused) and **Copy**.
- A **starter** per language and role (`scriptStarter`): it shows how to read the JSON context on stdin and, for a check, how
  to print JSON lines. A new script starts from it, and changing the language swaps it for the new language's only while
  the text is still some starter (`withLanguage`), so nothing the user wrote is lost.
- The timeout, and the **test run** below.
- **Insert chips** over the code (`InsertChips`, `insertChips.logic.ts`), coloured by group (`sdkStyle.tsx`): project,
  task and PR (left out for a schedule, which has no task), automation
  and the automation's inputs. A chip puts the value's read at the cursor. There is one convention, shared by the
  starters, the examples and the authoring skill: a script parses the stdin JSON into `ctx` and reads from it
  (`ctx.project.name`, `ctx['project']['name']`, `$ctx.project.name`); only sh and a command read the environment
  (`"$X"`), since they can't parse JSON. The same chips sit over a command and an agent's prompt (`{{…}}` placeholders,
  plus the item for a check's agent), in place of hints that listed every name.
- A **status line** under the code and under a command (`SdkStatusBar`): how values arrive, exit 0 succeeds, the
  output kept, and two links. **Examples** opens the snippets for the language and role (`AUTOMATION_SDK_SNIPPETS`)
  to copy or insert at the cursor. **Full reference** opens a side sheet with every value by stdin path or environment
  variable (`AUTOMATION_SDK_SCOPE`), the rules as titled cards (`AUTOMATION_SDK_RULES`) and the examples.
  The text is in contracts (`automationSdk.ts`) so the authoring skill can quote it.

#### Test runs

`POST /api/sail/custom/test-script` (`TestScriptInput` → `TestScriptResult`; `services/testScript.ts`) runs a draft
script once, now, in the folder of a project the user picks, and returns the exit code, stdout and stderr (each cut to
`TEST_OUTPUT_MAX`), the duration and whether it timed out. **It is not a dry run**: the script executes with the same
interpreter, environment and stdin context a real run gets, so it can do whatever it does (approve a PR, push), and the
editor says so and asks for a second click ("Run it for real") naming the project. Nothing is saved or recorded: no run
row, no event.

- Inputs reach an action and a check alike, as in a real run, with the project's repository URL. An **action** may be given a task (the form's sample task, or none) and then reads that task's values; a **check** has
  none, like the scheduled agent it belongs to.
- For a **check** that exits 0 the response also has the output read as the board reads it (`parseCheckOutput`): the items
  and how many were dropped, or `problem` naming the bad line, and the prompt the first item's agent would start with
  (`customAgentPrompt` with the form's prompt and skill, so it shows the `<item>` block). A check that fails or times out
  has no items.
- A missing interpreter, or a project with no folder, is an answer (`error`) or a `VALIDATION` error, not a server error.
- Like writing a script, it needs an `Origin` header, so only the board's page can start one, and one test runs at a time
  (`CONFLICT` otherwise), so a double click can't act twice. There is no MCP path.
- The test uses the script's own timeout, and a client that goes away doesn't stop it.

### Sharing automations

An automation is shared as a versioned JSON file, an `AutomationBundle` (`packages/contracts/src/sail/automationBundle.ts`,
`format: "<brand id>.automation"`, `version: 1`, `2` for a file that carries a script (`SCRIPT_BUNDLE_VERSION`), or `3`
(`AUTOMATION_BUNDLE_VERSION`) for a command
or script with inputs, so a board from before those says the file is newer instead of refusing it as invalid; a file
below 3 that declares inputs on a command or script is refused). It holds the name, description,
trigger, the filters' labels only, the action, the declared inputs of any action kind (`{name, label, type, default}`), an agent's declared slots (`{name, label, description}`) and
optionally the `skill` as `{name, body}`, and `filters.epicTasks` (missing reads as true). Not in it: where it runs,
arming, switches and slot tools, so the importer's own servers and projects are theirs to choose. `parseAutomationBundle` checks a file, telling one from a newer
`version` apart from a malformed one.

**Scripts** (a `script` action, or an agent's `check`; `actionScripts` lists them) are someone else's code run as the
importer, so they get more care. A file is written as version 2 only when it carries one and needs nothing of version 3
(`bundleVersionFor`), so every other file stays version 1 and a board from before scripts still reads it; a version 1 file that carries a
script is refused, since an older board would read it without the script. Language, body and timeout travel as they
are, the body held to `CUSTOM_SCRIPT_MAX` by the contract. Importing a file with a script needs `confirmScript: true` (the
service refuses with a reason otherwise, whoever calls it) and, like creating one, the board page's `Origin`
(`actionRunsCode`, in the route's guard, also covers a check script on create and patch). Over MCP only an agent's [draft](#drafts) writes one, saved switched off until the owner says yes to what it
runs, and a suggestion (which can only change an agent's prompt) leaves the check as it was. Dump, restore and
the git backup keep the whole `action_json`, so a script comes back as written.

| Route                             | Does                                                                                                                                                                                                                                                                                                                                          |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/sail/custom/:id/export` | The bundle (`automationBundle`): inputs' current values as defaults, slots empty, and the action's skill from the board's skills when it fits `BUNDLE_SKILL_BODY_MAX`; with `?machineId=` one the board doesn't hold is read from that machine (`skill.read`), for the owner at a browser only (`ownerAtBrowser`, as a machine's folders are) |
| `POST /api/sail/custom/import`    | Body `{bundle, inputs, slots, projectIds, installSkill, confirmScript}`; 201 `{automation, skill}`                                                                                                                                                                                                                                            |

`customAutomations.importBundle` parses the file again (a body that isn't one is `VALIDATION`), fills the inputs and
slots (`bundleToDefinition`; an input left out takes its default), starts it Only in `projectIds` when there are any (the
import screen's Where it runs, `DraftProjects`), gives it a free
name (`Name (2)`) and runs the usual definition check **before** writing anything, so a file that can't run leaves no
skill behind. The skill is kept in the board's skills ([MCP](mcp.md#the-boards-skills), `skills.keepFromAutomation`)
only when `installSkill` is true: the same text is reused, and a name taken by another skill becomes `<name>-2`, `-3`,
with the frontmatter name rewritten, and the automation names what was kept. Without `installSkill` it names no skill. It
is saved like any new one, in Preview for the board (or those projects). As when creating one, a shell or script action needs the board page's
`Origin`, and so does `installSkill` with a skill in the file: a skill goes to every machine and into every later
session that reads the user's skills. The skill's frontmatter `name:` is always set to the name it was kept as (added,
with a frontmatter block, when missing), so a file can't bring a skill under another name. A run sent to a machine
carries the skill, which the machine installs before the agent starts. Export carries only the skill's
`SKILL.md`, not other files beside it, and the UI says when a skill went into the file.

The web import screen (`CustomAutomationImportForm`, `/settings/automations/custom/import`) reads the file in the browser
and shows the prompt, command, scripts (each with its language, and a check script as such), allowed tools and skill
text in full, as untrusted, before **Import**. A file with a script also shows `ScriptWarning` (the shared notice for
the editor too: it runs as you and can do anything you can, such as approve PRs through `gh`; text it reads from GitHub
comes from anyone who can comment, so it should check who wrote it) and a switch ("I've read the script above and I understand it runs on my machine as me"), which
**Import** waits for. It also offers the
file in `AUTOMATION_EXAMPLES` (`automationExamples.ts`). The "Improve prompts and skills" example that was here is now the built-in
[Dream](suggestions.md#dream); a copy someone imported is an ordinary custom automation and is unaffected.

An imported copy of the old **Review repo PRs** check script keeps working until deleted; Review PRs'
[other people's PRs](#other-peoples-prs) does the same as a built-in.

### Drafts

Agents can't switch a custom automation on, but they can write one for the user: `draft_automation`
(`automations draft` on the command line, which is how a coding agent does it; `commands/actions/automations.ts`) saves a new one switched **off**, or keeps a change beside the automation it `replaces`,
and nothing runs until the owner says yes (`services/automationRequests.ts`). The whole of it is in
[Cortex](cortex.md#automations-agents-write).

### Runners

The server runs no agent, command or script itself. Every run goes to a connected machine as a job, a task's run to
the task's machine with the task ([Fleet](fleet.md#tasks-on-a-machine-of-cortex)), and the machine carries it out with
the same runner code, from origin ([work on the machine](fleet.md#work-on-the-machine)). Set to T3 Code or Auto, it is a thread in the machine's
own T3 Code when that is connected and has the project, else headless with a note saying why; there a T3 only
automation runs headless rather than failing, and a nudge the machine can't deliver starts afresh from the PR's branch
([T3 Code threads from Sail](fleet.md#t3-code-threads-from-sail)). The rest of this section is what happens on whichever
machine runs it.

An agent action calls `ctx.runner.start({ run, prompt, operation, options, … })` (`sail/actions.ts`); `operation` is what the run's model is resolved for ([Models](#models)). The engine
binds the run's `update` into it, so the session, thread or worktree is on the run as soon as it exists, and a
run that fails afterwards still shows it. A runner throws when the work couldn't be done, and the run fails
with that error.

- **`kind: "start"`** (the default) begins a new session. The automation's `runner` option, or the task's own pick
  ([per-task models](#per-task-models)), picks the runner: **Auto** (a T3 Code thread when T3 is detected and its
  live poll is ok, else headless), **T3 only** (fails when T3 isn't connected), or **Headless only**. Once Auto has asked T3 it never falls back to headless: the
  thread may have started even when the reply was lost. Before choosing, a status that isn't ready is refreshed
  (`t3.test()`: discover and poll again), because the cached one is empty just after a restart.
- **No terminal runner.** Sail never opens an interactive CLI in a terminal: Cortex has none, and a machine's terminal
  is one nobody watches. An automation or task pick still set to `terminal` (old settings, a board brought in) runs
  headless: `readRunnerOptions` and `effectiveRunner` (`sail/runnerOptions.ts`) read it as `headless`, and the runner
  takes a stored `terminal` that reaches it from an older machine as headless too. Old runs keep runner `terminal` as
  history.
- **A T3 that can't be reached is waited for.** A T3 launch or nudge that fails because T3 isn't answering
  (`isT3Unavailable`: not running yet, shell, socket or branch listing unreachable), and T3 only finding T3 not
  detected, is retried every 15 seconds for up to ten minutes in all (`T3_HOLD_MS`, `T3_RETRY_MS`; the clock starts at the
  first failure and is shared by the readiness check and the launch). Auto doesn't wait: a T3 that isn't ready after
  a fresh look sends it headless, as before. T3 only waits while T3 isn't detected; a detected T3 whose shell isn't answering goes on to the launch, which waits if it is unreachable and fails if T3 refuses (an expired token). A request can pass `stillWanted`, asked after each wait: Start planned
  uses it so a task started by hand, moved or archived meanwhile ends the run as skipped (no thread, no flag). The run stays `running` meanwhile:
  no failed run, no attention flag. A retried launch keeps its command id, so T3 never starts two threads. Anything
  else fails at once (no model ready, no token, project not in T3, a changed protocol), and so does a T3 that is
  still unreachable when the ten minutes end. A board restart during the wait fails the run like any run a restart
  strands.
- **`label`** is what the run is, short, and leaves the task's number out: "Review PRs · PR #73 round 1",
  "Fix PRs · PR #73", "Start planned", "<custom name>", "Dream". Each automation supplies it, and the runner
  names the session with `sailSessionName(label, task)`. A run on a task is `#<n> <task title> · Sail:
<label>` (the title cut to about 60 characters with `…`, the automation part never cut; any whitespace becomes a
  single space, as cmd.exe can't be passed a line break), the task first like a thread started by
  hand, so the useful part survives a truncated sidebar. A run with no task (Dream, Orchestrate,
  a scheduled or item-driven custom agent) is `Sail · <label>`, and `Sail session` without a label. That
  one name is the session link's label, `claude --name` and the T3 thread's title (`TaskThreadInput.title`, default
  the task's number and title). `isSailSessionName` still recognises the old `Sail · ` prefix, so session
  links named before the change stay marked as Sail sessions.
- **`kind: "nudge"`** posts the prompt into the task's implementing T3 thread (`implementingThread`, see
  [agent-handoff.md](agent-handoff.md#follow-up-threads); `sendToThread`). It never starts a
  session, and fails when the task has no live thread. Fix PRs passes its `workspace` and `expectHead` with a nudge
  too, which a machine starts afresh from when it can't reach the thread.
- **`workspace.prBase`**: the branch the agent's PR goes to when it isn't the default branch (an integration
  epic's). The session starts from origin's copy of it (T3: `baseRef` with `startFromOrigin`; headless:
  `createWorktree` with `baseFromOrigin`), and both workspace notes say to open the PR against it with
  `gh pr create --base`.
- **`workspace`**: `{ baseRef }` starts a new branch from that ref (default: the default branch); `{ branch }`
  starts from an existing branch, such as a pull request's, and the agent pushes back to it. The default
  branch is refused either way, except for a read-only run, which can't push.
- **No task.** A run with no task (Dream, a scheduled custom agent) is headless only: its CLI in an empty temporary folder that is
  removed afterwards, with no worktree and no session link. T3 Code and `nudge` fail for it. An editing one (a
  scheduled custom agent) gets the [task-less push guard](#a-run-with-no-task), on every provider.
- **`shape`**: the request's entry in `REQUEST_SHAPES`, which the
  [proof test](#the-proof-that-each-provider-runs-everything) runs on every offered provider. A headless run whose
  access, isolation, untrusted text, schema, run tools or tools don't match it fails before the agent starts
  (`requestShapeMismatch`).
- Headless only: **`access: "none"`** gives the agent no tools at all (no built-in tools, no MCP servers), for one that
  must work from its prompt alone.
- Headless only: **`access: "read-only"`** for agents that only read (a reviewer), **`tools`** to allow more
  (a custom automation's own tools), and **`outputSchema`** for a structured answer, returned as `output`. A T3 thread
  can't be held to these, so a request with any of them runs headless under Auto, and fails under T3 only.
  Also headless only: **`isolated`** for a read-only agent held apart from the user's setup that may read any file and all of git's history (a PR
  review), **`untrustedInput`** for a read-only agent that reads text anyone can write: it asks for the untrusted lockdown, whose
  strength depends on the provider (the `untrusted` row under [Headless drivers](#headless-drivers)). On every one the agent
  gets none of the checkout's settings, and no MCP server but its run tools.
  Claude Code and Antigravity also give it no shell and file reads only in its folder; Codex keeps a shell in its
  read-only sandbox and can read files outside the folder ([Lockdown notes](#lockdown-notes)). **`runTools`**, the board-served
  tools the run reads its target through ([Run tools](#run-tools)), and **`expectHead`**, the commit the worktree must be at, checked before the
  agent starts (`WorktreeHeadError`, with `moved` when the branch is ahead of it).

Every agent automation spreads the shared runner options into its config (`sail/runnerOptions.ts`:
`RUNNER_OPTION_SHAPE`, `RUNNER_FIELDS`, `RUNNER_DEFAULTS`). All but the model take the board's
[agent defaults](#agent-defaults) where no scope sets them; the defaults below are those defaults' own:

| Option           | Default | Meaning                                                                                       |
| ---------------- | ------- | --------------------------------------------------------------------------------------------- |
| `runner`         | auto    | auto, t3 or headless (a stored terminal runs headless)                                        |
| `timeoutMinutes` | 60      | Headless: the agent, and everything it started, is killed after this long                     |
| `modelChoice`    | inherit | The model runs start on: inherit, a tier, a custom model or a typed model ([Models](#models)) |
| `t3Access`       | default | T3: the most access a thread gets. Never more than T3's own default                           |

**T3 thread.** `launchTaskThread` with the command id `sail-<runId>` (T3 de-duplicates by it), in work mode,
so the model is the run's model ([Models](#models)) when its T3 model is ready, else T3's default. The thread gets a new T3 worktree; for a
`branch` it starts from origin's copy of it. The prompt ends with a note on where to push and the safety rules.

- **One launch per repository at a time.** T3 answers the launch at once and prepares the workspace afterwards,
  starting with a `git fetch` in the project's checkout. Fetches side by side in one checkout race for its ref locks
  and all but one fail ("Workspace preparation failed during provision worktree: … git fetch origin failed"), and the
  engine doesn't await agent actions, so every launch of a pass would start together. So each launch holds the
  repository's gate (`sail/repoGate.ts`, keyed by the git folder a checkout shares with its worktrees, `refsKey`) from the launch until T3's shell shows the
  thread with a run that is past `preparing` (`threadWorkspace`, every 2 s), for up to three minutes (`T3_PREPARE_MS`;
  then the gate is let go and the run carries on), twice that when the preparation is retried. The headless runner's
  worktree fetch takes the same gate (`gateFetches`), and so do the base-merge check's and the making of an epic's
  branch at a start (`ensureEpicBranch`, its push included, which asks whether the start may still go ahead once its turn
  comes, and again before the push: [the start lease](fleet.md#the-start-lease)). A runner has one gate for the machine, which every board's store
  shares (`runnerHost.repoGate`, made in `fleet/runner/stores.ts`), so two boards' runs in one checkout fetch in turn. What the user asks for doesn't, since a hold can last minutes:
  launches from the dialog and `start_task_thread`, sessions, and switching an epic to its own branch. A wait for an
  unreachable T3 lets the gate go meanwhile.
- **A fetch or `git worktree add` that meets a lock is tried again** after 0.25, 1 and 3 seconds (`retryLockedGit`), only
  when another git was in the way (`isLockedError`, [Passing errors](#passing-errors)). The fetches outside the gate need it, and those inside it can still meet one of them. T3's own fetch
  has the retry below.
- **A failed preparation is retried once.** When the thread's run goes `failed` during that wait, the runner asks T3
  to prepare it again in the same thread (`retryPreparation`: T3's `prepared-run.retry` command, id
  `sail-<runId>-retry`), still holding the gate, so the link and thread stay. The shell may still show the old
  failure for a moment, so a failure counts only once the thread has changed since the retry. A second failure fails the run with
  "T3 Code couldn't prepare the thread's workspace: <T3's error>". T3 refuses the retry for a run that failed for
  another reason, which fails the run with "T3 Code couldn't start the thread: …".

**Headless.** A CLI in a worktree of its own (`sail/worktrees.ts`): `claude -p` by default, or `codex exec` or
the Copilot CLI or Antigravity's `agy` when the run's model says so ([Headless drivers](#headless-drivers)):

1. `git worktree add --no-track -b sail/<task#>-<run8> <data dir>/worktrees/<repo>/<task#>-<run8> <start>`,
   where `<start>` is the base ref, `origin/<default branch>` or `origin/<branch>`, after a best-effort fetch.
   The new branch tracks nothing, so a bare `git push` can't land on the branch it started from. A worktree
   folder that overlaps the project's checkout is refused. The worktree then gets its [push guard](#the-push-guard).
2. The board picks the session id and records it on the run, with the worktree, before the agent starts (Codex and
   Antigravity pick their own: it is recorded as soon as their first JSONL event names it; an Antigravity run that
   isn't an edit keeps no conversation and links no session, see [The ACP driver](#the-acp-driver)). It
   also links the session to the task as an `agent_session` link ([agent sessions](agent-sessions.md)) with the
   run's name as its label and the worktree as its folder, under the harness that ran it, so the card offers Open
   in terminal (`claude --resume <id>`, `codex resume <id>`, `copilot --resume=<id>`, `agy --conversation <id>`).
   Sessions are kept:
   there is no `--no-session-persistence`. The link's status comes from the run, not the harness's files:
   Working while the run goes, then Finished or Failed with the time it ended
   ([agent sessions](agent-sessions.md#live-status)).
3. `--permission-mode acceptEdits`, with Bash, the file tools and this board's MCP tools (`mcp__<id>`) allowed.
   Read-only runs use `dontAsk` with a read-only list (`READ_ONLY_TOOLS`). The agent keeps the user's own MCP servers,
   with the board that started the run in place of their registration of it
   ([The board's own server](#the-boards-own-server)).
4. **Push safety:** Claude Code checks deny rules before allow rules, and in every part of a compound command.
   The deny rules block force-pushes (`--force*`, `-f`, `+ref`), `--mirror` and `--delete`. They block pushes to
   the default branch, including ones written `*:main` or `refs/heads/main` or run as `git -C <dir> push`. They
   also block `gh pr merge` and `gh api …merge…`. They match the command as written, so they are a guard rail,
   not a sandbox; the prompt states the same rules.
5. The cost (`total_cost_usd`) is recorded even when the run stopped early (a turn limit). An early stop or
   a timeout fails the run. The CLI is each provider's path (`harnessCliSetting`, its `cliPath`; [provider
   settings](#provider-settings)), else its name on PATH.

#### Headless drivers

Each harness has a `HeadlessDriver` (`integrations/agents/headlessAgent.ts` for Claude Code, `integrations/agents/headlessDrivers.ts`
for the others): either a one-shot CLI (`args` + `parse`) or a driver that implements `run(job)` itself for a
conversation protocol, plus what it can be held to. Every headless call goes through one `HeadlessExecutor` seam
(`integrations/agents/headlessExecutor.ts`), built once in `integrations/index.ts` with the process runner and run-tool
minter and handed to every caller: the Sail runner (`sail/actions.ts`), the board reviewer
(`headlessReview.ts`), issue import (`headlessImport.ts`, both via `structuredRun.ts`), settings Ask
(`settingsAsk.ts`) and, on a machine, project checklists (`fleet/runner/checklistOperation.ts`). For an argv driver, the executor runs
`withDriverArgs` + `runAgent` + `parse` (preserving Claude Code's tighter `headlessArgs` and `importArgs` where a
caller passes an `args` override); for a driver with `run(job)`, it hands over a `DriverRunJob` carrying `cwd`,
`readDirs`, `prompt`, `input`, `timeoutMs`, `env`, `signal`, `onSessionId` and any minted `runTools`, and returns its
`AgentOutcome`.

- **`readDirs`.** Folders outside `cwd` a run may read, such as the board reviewer's task screenshot folders. The
  board reviewer passes them on every provider (`HeadlessRunJob.readDirs`), and Claude Code turns them into
  `--add-dir`.
- **Conformance suite.** `integrations/agents/headlessDrivers.conformance.test.ts` runs one parameterised outcome-level suite
  against a real fake CLI for every driver in `HEADLESS_DRIVERS` (valid, invalid, missing and duplicate structured
  output; abort; timeout; early exit; a bad model; the session id; and refusals for every capability graded `no`),
  without re-testing argv. A driver whose `run` takes some jobs (Antigravity's read-only and no-tools runs) passes the
  same outcomes on that path too, against a fake ACP agent (`test/fakeAcpAgent.ts`) and a real `/mcp/run` endpoint.
  Any new driver added to `HEADLESS_DRIVERS` has to pass it.

| Capability                                        | Claude Code | Codex   | Copilot CLI | Antigravity |
| ------------------------------------------------- | ----------- | ------- | ----------- | ----------- |
| Structured output (`outputSchema`)                | yes         | yes     | no          | yes         |
| Isolated read-only run (`readOnly`)               | yes         | yes     | no          | yes         |
| Untrusted-input lockdown (`untrusted`)            | yes         | relaxed | no          | yes         |
| No tools (`access: "none"`)                       | yes         | relaxed | no          | yes         |
| The user's own MCP servers (`userMcp`)            | yes         | relaxed | no          | yes         |
| Board-served [run tools](#run-tools) (`runTools`) | yes         | yes     | no          | yes         |
| Spending cap (`budgetUsd`) and cost               | yes         | no      | no          | no          |
| Session id given up front                         | yes         | no      | yes         | no          |

Each cell is a grade in `HEADLESS_CAPABILITIES` (`CapabilityGrade`): yes, no, or relaxed, which carries the note a
user reads ([Lockdown notes](#lockdown-notes)). Each "yes" for Codex was checked against codex-cli 0.166.0 and again on
0.173.0, and Antigravity's runs ([over ACP](#the-acp-driver)) against agy 1.5.21, its edits against 1.5.24, and
each kind of run again on 1.5.27; the findings are below. "Relaxed": Codex has every other part of
the lockdown but, as the board runs it (`--sandbox read-only`), can't confine its file reads (a permission profile
could, see below; #293 would use one). Its no-tools run is relaxed the same way: it is an isolated read-only run in an
empty folder ([No-tools runs](#no-tools-runs)). Codex's `userMcp` is relaxed too: it can't match a pattern of tool names
and keeps every server on an edit run; it runs such automations anyway, with the note
([Your own MCP servers](#your-own-mcp-servers)). The Copilot CLI's column is its driver's: the board doesn't offer it
([ADR 0022](../decisions/0022-every-offered-provider-runs-every-operation.md)), so no operation runs on it.

- **Which one.** The provider the run's operation resolves to ([Models](#models)): the chosen model's preferred
  provider when it can do what the run needs, else the first in the Providers page's order that can. A run that uses
  the user's own MCP servers (a custom automation whose tools name one, a ticket import) runs only on the provider
  that has them, or the one picked ([Your own MCP servers](#your-own-mcp-servers)), and its detail says why when the
  model preferred another; with none that has them, it fails with the reason. Codex runs every request: edits (a scheduled one too, behind the [task-less push guard](#a-run-with-no-task)), the
  structured operations that read what the user trusts (the [board reviewer](local-review.md#the-board-reviewer), PR review), the
  no-tools ones (the settings Ask, GitHub [issue import](issue-import.md)) and those that read text anyone
  can write (Orchestrate, Dream, a custom automation's untrusted check items, project
  checklists), with its [notes](#lockdown-notes), like any other provider. Antigravity runs them all too, fully locked down,
  every one [over ACP](#the-acp-driver). The Copilot CLI's driver runs only edit and plain read-only runs, and the board doesn't
  offer it. Every operation goes through the shared
  `HeadlessExecutor` (and `headlessDriverFor`): the Sail runner, the board reviewer (`headlessReview.ts`), Ask
  (`settingsAsk.ts`), project checklists (`projectChecklist.ts`) and issue import (`headlessImport.ts`, through
  `structuredRun.ts`).
- **Needs.** What a run needs comes from its request shape (`REQUEST_SHAPES`, contracts `requestShapes.ts`, through
  `runNeeds`): the board reviewer needs `outputSchema` and `readOnly` (isolated read-only, for the user's own diff), and PR review those and `runTools`; Ask
  needs `outputSchema` and `noTools`; Orchestrate and Dream need `outputSchema`, `untrusted`
  and `runTools` (the board serves them their tools, so they need no tool rules); a GitHub issue import needs
  `noTools`, `outputSchema` and `untrusted` (its text is in the prompt), and a ticket import `userMcp` instead of
  `noTools` (it reads through the user's own MCP servers). A run asks `userMcp` when its `tools` name an MCP server
  other than the board's, or it has deny rules; a built-in tool's rule (`WebFetch`) asks nothing more of an edit run. An operation's own needs (`operationNeeds`) are what every one
  of its requests needs ([the proof](#the-proof-that-each-provider-runs-everything)).
  `checkNeeds(harness, needs)` sorts what a CLI lacks into _missing_ (it can't run it) and _relaxed_ (it runs it, with
  the grade's note).
- <a id="no-tools-runs"></a>**No-tools runs.** Ask and a GitHub issue or milestone import ask for
  `access: "none"`, on every provider. Claude Code runs that with no tools at all. A CLI that can't be started with
  none (Codex: even with its tool features disabled, code-mode `exec` and subagents stay, see below) gets it from the
  executor seam instead, never from the caller (`noToolsFallback`, `headlessExecutor.ts`): an isolated read-only run
  (`--sandbox read-only --ignore-user-config --ignore-rules`, no web search or apps, `--ephemeral`) in an empty
  folder the seam makes for it (`<brand>-no-tools-*`) and removes afterwards, whatever folder the caller passed, with
  its run tools, extra tools, readable folders and the board's server dropped. Its `noTools` grade is relaxed: it can
  still read the user's files and put them in its answer, and the run's detail says so. The prompts say "answer from
  it alone, without reading files or running commands" (`NO_TOOLS_LINE`), which holds on both.
- **Structured output on Codex:** `--output-schema <file>`. Checked on codex-cli 0.166.0: Codex sends the schema as an
  OpenAI strict response format and holds the answer to it (asked for an enum value outside the schema and extra
  fields, it returned a conforming object). Strict mode refuses a schema whose objects don't say
  `additionalProperties: false` (a 400 in `turn.failed`) and wants every property required, so `strictSchema()`
  (`integrations/agents/strictSchema.ts`) closes every object and makes an optional field nullable, and `fromStrict()` drops
  the nulls the model then writes for them before the caller's zod schema reads it. `withDriverArgs` writes the
  converted schema to a temp folder outside the run's working folder and removes it when the run ends. The answer is
  the last `agent_message` item's text, parsed as JSON; one that isn't fails the run.
- **Isolated read-only on Codex** (`readOnly`, and every untrusted run): `--sandbox read-only --ignore-user-config
--ignore-rules -c web_search="disabled" --disable apps`, plus `--ephemeral` for a run with nothing to resume (the
  board reviewer, Ask, import). Checked on codex-cli 0.166.0: the sandbox refused a write in the working folder
  ("Read-only file system", and `apply_patch` was rejected) and the shell had no network (`curl` couldn't resolve a
  host that the machine could). Two things sit outside the sandbox and are turned off: the model's hosted web search
  (`web__run`) and, once the shell is off, the hosted `codex_apps` connector. Claude Code's isolated read-only run is
  `--tools Read,Grep,Glob` (no shell, so no allow rule in the user's settings can let it commit or push),
  `--strict-mcp-config` and `--setting-sources user`, with git's history from the [folder tools](#folder-tools).
- **Untrusted on Claude Code** (`untrusted`): the same flags as its isolated run (`isolationArgs`), so no shell either,
  with the file tools allowed only in the run's folder (`Read(./**)`, `Grep(./**)`, `Glob(./**)`) and no `outerRepo` for
  the folder tools. It used to keep the shell, held to three exact git commands by allow rules; allow rules add up, so a
  `Bash` rule in the user's own settings opened all of it. Checked on Claude Code 2.1.358 (2026-12-28, Linux), with
  `Bash`, `Edit`, `Write` and `WebFetch` allowed in throwaway user settings and a local stand-in for the API making the
  tool calls: before, a shell command wrote a file; now there is no such tool, a read outside the folder is refused and
  the git tools answer.
- **A PR review's run, on the real CLIs** (2026-12-28, Linux, a throwaway repository, with `isolated`, an output schema and
  the PR run tools): Claude Code 2.1.358, codex-cli 0.180.0 and agy 1.6.1 each read an older commit's diff and the merge
  base, and saw one comment of two, with the stranger's counted. None could write a file with an edit tool, a shell
  redirect, `git diff --output=` or `git log -p --output=`, commit, or reach the network. Claude Code had no tool for any of it, also with
  `Bash`, `Edit` and `Write` allowed in its settings (with a shell, that rule had let it commit and push), Codex was refused by its
  sandbox ("Read-only file system") and Antigravity by the board's policy. Claude Code and Codex read a file outside the
  repository; Antigravity was refused it.
- **Re-checked on codex-cli 0.173.0** (2026-12-05) with the isolated read-only arguments, in an empty folder with a
  scratch `CODEX_HOME`: structured output held to the schema, writes and the network were refused, reads outside the
  folder were not (so `untrusted` stays relaxed), run tools served over MCP with a bearer token from a variable worked
  without approval, and `--ignore-user-config` kept a stdio server in `config.toml` from starting. Codex has no way to
  turn every tool off: disabling the shell still leaves code-mode `exec` and the `spawn_agent` subagent tools.
- **Codex can't confine reads** with `--sandbox read-only`, so its `untrusted` is only relaxed
  ([Lockdown notes](#lockdown-notes)): that sandbox read a file outside the working folder. A permission profile can, which is what Codex would need to gain the capability. Checked on
  codex-cli 0.173.0 (2026-12-03, Linux, by hand with a scratch `CODEX_HOME`; #291), with a marker file in `~/.cache`
  reached through symlinks in the working folder (named directly, the model refused on its own and never called the
  tool):
  - _Served tools alone: no._ `--disable shell_tool --disable unified_exec` removes the shell, and a run given an MCP
    server's list, search and read tools used them. But the run kept `view_image`, `spawn_agent` subagents,
    `apply_patch` and code-mode `exec` (the same list on three runs), and `view_image` read the image outside the
    folder. Code-mode `exec` itself has no `require`, `Deno` or `fetch`.
  - _Answering its requests: no._ Over `codex app-server` with `approvalPolicy: "untrusted"` and a read-only sandbox,
    `cat`, `ls` and `python3 -c` each sent `item/commandExecution/requestApproval` (with `commandActions` parsed as
    read, listFiles and unknown), and a `decline` held. But `view_image` asked nothing and read the image. With
    `"on-request"` nothing asked and everything read.
  - _A permission profile: yes._ `-c default_permissions="<name>" -c
'permissions.<name>.filesystem={":minimal"="read", ":workspace_roots"="read"}'` in place of `--sandbox` (Codex
    refuses both at once; it works with `--ignore-user-config`). Under it the shell's `cat`, `view_image` and a spawned
    subagent's `cat` all got "No such file or directory", in two runs, while the same prompt under `--sandbox
read-only` read all three. `codex sandbox` with the profile sees only `/bin /dev /etc /lib /lib64 /proc /sbin
/usr`, an empty `/tmp` and the working folder: no `/home` or `/run/user`, its own pid namespace, no DNS and no
    writes. A path given `"none"` gets "Permission denied". A stdio MCP server's tools still ran under it; the board's HTTP
    run-tools endpoint wasn't tried.
- **Codex:** `codex exec --json --skip-git-repo-check --sandbox danger-full-access [--model <m>] [-c
model_reasoning_effort=<effort>] -` (read-only runs use `--sandbox read-only`), prompt on stdin. Checked against
  codex-cli 0.166.0 (recorded output is in `integrations/fixtures/codex/`). Edit runs leave Codex's sandbox off. Its
  `workspace-write` sandbox does work for git when both the worktree's git dir and the repository's common git dir are
  added as writable roots (`-c sandbox_workspace_write.writable_roots=[…]`, with `-c
sandbox_workspace_write.network_access=true`): `add`, `commit` (the repository's hooks run) and an HTTPS `push` to
  GitHub all succeeded. Without the roots `git add` fails (`Unable to create '…/index.lock': Read-only file system`).
  But only the worktree, those roots and temp folders are writable then, so an edit run that installs or tests (a
  package manager's store and caches) would fail. So the access is the one a Claude
  Code edit run has (Bash allowed outright); the push guard still applies, and the guard refused a force-push, a branch
  delete and a push to the default branch from a real Codex run. The effort is the config key (`codex exec` has no
  flag for it): the model's Codex effort (`none` to `ultra`, as Codex's `model/list` names them) goes through when the profile sets one;
  Codex's own session file confirmed the model, effort and sandbox of a run. A bad value isn't refused by the CLI but by
  the API (the run ends with `error` and `turn.failed`). The parser reads `thread.started` (the session id), the last
  completed `agent_message` item (the answer) and `turn.failed` or `error`; a run with no `turn.completed` failed. A
  refusal from the API arrives as its response body in `message`, and the parser shows the error inside it. Items of
  type `error` are warnings (an unknown model's metadata) and are ignored. The agent's shell has `CODEX_THREAD_ID`,
  the same id as `thread.started`'s.
- **Copilot CLI:** `copilot --output-format json --no-ask-user --session-id <id> --allow-tool write --allow-tool shell
--allow-tool <board> --deny-tool 'shell(gh pr merge)' [--model <m>] [--name <name>]`, prompt on stdin. Read-only
  runs allow only `git status`, `log`, `diff`, `show` and `rev-parse` and deny `write`. The parser takes the last
  `assistant.message` or `session.task_complete` summary as the answer, and `session.error` or a printed `Error:`
  line as the failure. Copilot's rules match a command's first-level subcommand (`git push`), so they can refuse
  merging but not a force-push alone: the push guard does that.
- **Antigravity:** every run goes over `agy acp` ([The ACP driver](#the-acp-driver)). Until #299 an edit ran in print
  mode instead (`agy --output-format stream-json --input-format stream-json --disable-slash-commands
--dangerously-skip-permissions`, checked on agy 1.5.19), which is gone. What was found about each, kept for the record
  (recorded sessions in `integrations/fixtures/antigravity/acp-*.jsonl`):
  - **Print mode (retired).** A headless agy asks nobody, so it soft-denies anything that needs approval, every shell
    command included, and an edit had to pass `--dangerously-skip-permissions`. A `command(gh pr merge)` deny rule in
    `--settings` would hold, but `--settings` replaces the user's own deny list rather than adding to it, so merging was
    refused only by the prompt. Its file tools wrote in the working folder in every mode tried (`--mode plan`,
    `--sandbox`, a deny rule), so no read-only run could use it. And it can't be given an MCP server of the run's own:
    `--settings` rejects `mcpServers`, `--gemini-dir` is only `agy acp`'s, and its MCP config is only the global
    `~/.gemini/config/mcp_config.json`, so an edit reached whatever board the user's registration named and loaded every
    server of theirs, asking before no call. All of that is why every run now goes over ACP.
  - **`agy acp` can be locked down.** Its Agent Client Protocol sessions (JSON-RPC on stdio) were tried as a second
    driver on agy 1.5.19 (#257), probed again on agy 1.5.21 on 2026-12-03 (#292) and 2026-12-05 (#283), and on agy 1.5.24
    for edits on 2026-12-07 (#299, below). The recorded sessions are in
    `integrations/fixtures/antigravity/acp-*.jsonl`. What was seen:
    - Run tools work. `session/new` takes `mcpServers` (`{type: "http", name, url, headers}`, so the token goes in a
      header), and agy calls the endpoint as `mcp_<server>_<tool>`. The user's own servers load too unless
      `--gemini-dir` names a fresh folder, so the board writes no config or conversation under `~/.gemini` (agy still
      writes its own log to `~/.gemini/antigravity-cli/log/`). Every MCP call asks the client first (`session/request_permission`), even for a tool marked
      `readOnlyHint`; the request's `rawInput` is the arguments plus an agy-added `toolSummary`, which agy strips
      before the call.
    - **From 1.5.27 those servers load lazily** unless the client asks otherwise (2026-12-13, #360; up to 1.5.24 they
      all loaded at once). The run's tools then come as `call_mcp_tool` (kind `execute`, `rawInput: {ServerName,
ToolName, Arguments}`) in the hook and the permission request alike, and agy has the model first read each tool's
      schema from `<gemini-dir>/antigravity-cli/mcp/<server>/<tool>.json` (`acp-run-tools-lazy.jsonl`). The hook
      refused those calls by the proxy's name, so every review ended without its answer. Naming the servers in
      `_meta.antigravity.eagerMcpServers` on `session/new` loads them at once, their tools under their own names
      (`acp-run-tools-eager.jsonl`; it takes several). `forceAllToolsEager` had no effect. Through the driver on
      1.5.27, a review, a no-tools run, a run with a stand-in ticket server and an edit on a sandbox's board each
      finished with it. With the option taken out, the review and the ticket run still handed in their answers, as the
      policy now judges a proxied call as the tool it calls: the schema reads stayed refused and the model went on
      without them.
    - The login works from a fresh folder only where agy keeps it in the system keyring. Where it can't use one (a
      headless machine, say), the login is the file `~/.gemini/antigravity-cli/antigravity-oauth-token`, and from an empty
      folder `session/new` fails with `Authentication required`. Seen on a headless Linux machine on agy 1.5.29 on
      2026-12-13 (#338): with that file linked into the folder's `antigravity-cli/`, the session started and a turn
      answered, with an expired access token too. On a refresh agy replaced the link with a file of its own and left the
      original as it was. Once, a plain `agy acp` over SSH on the user's own folder also said `Authentication required`, its
      log showing `token refresh failed: context canceled` with an expired token; it wasn't seen again, and nothing
      works around it.
    - Some installs keep that login in two files instead: `antigravity-oauth-token-unified` and an empty
      `antigravity-oauth-token-unified-session` beside it. Seen on a Mac over SSH on agy 1.6.7 on 2027-01-01 (#625);
      a Linux machine on 1.6.5 still had the one file, and whether the version, the platform or the way of signing in
      decides isn't known. From a fresh folder, `session/new` said `Authentication required` with neither linked and
      with only the first; with both, the session started.
    - A login that works over SSH may not work for the runner. On that Mac, agy's log over SSH said
      `Using file-based token storage because SSH session detected`. With the SSH variables removed, as the runner has
      none, agy refused even with both files linked, and `agy models` on the user's own folder asked to sign in.
      Presumably it then looks in the macOS keychain; that isn't confirmed. So check a machine's sign-in as the runner
      would see it: `agy models` in a terminal on the machine itself, or over SSH with `SSH_CONNECTION`, `SSH_CLIENT`
      and `SSH_TTY` unset.
    - Writes and commands can be refused. With the default settings, `write_file` and `edit_file` write inside the
      workspace without asking; deny rules in that folder's `settings.json` have no effect over ACP, and agy never
      calls the client's `fs/*` methods. With `{"toolPermission": "strict", "agentMode": ""}` in that folder's
      `antigravity-cli/settings.json`, every file read and write (inside the workspace or not), shell command,
      `run_workflow` script, MCP call and subagent write asks first. The request names the tool, its `kind` (`read`,
      `edit`, `execute`, `other`), the absolute path in `locations[].path` for file tools and the command in
      `rawInput.CommandLine`. A subagent's requests come on its parent's session. The client can refuse each one, and
      nothing is written.
    - Some built-in tools never ask: `search_web` (hosted, so it reaches the network), `schedule`, `send_message`,
      `ask_question`, `define_subagent`, `manage_subagents` and `invoke_subagent`. No `settings.json` key turns a tool
      off (none of the 38 keys `--settings` accepts is a tool switch), nor do deny rules or `disableBuiltInTools`. A `PreToolUse`
      hook does: `<gemini-dir>/config/hooks.json` with a `matcher` naming those tools and a command that prints
      `{"decision": "deny"}` failed the three that were tried, `search_web`, `schedule` and `invoke_subagent` ("tool
      call denied by pre-tool hook"), and the turn carried on; the others weren't tried behind the hook (the
      recorded `hooks.json`, hook script and the hook's input are in the fixtures folder). On 2026-12-05 (#283) a hook
      with `matcher: "*"` ran before every call and denied `search_web`, `run_command`, `write_file`,
      `define_subagent`, `manage_subagents`, `send_message`, `invoke_subagent`, `schedule` and a `read_file` outside
      the run's folder in one turn, which carried on (`acp-allowlist-hook.jsonl`); a hook that prints nothing lets the
      call go on to its permission request. **A refused permission request ends the turn** at once, with no reply
      (`acp-permission-deny-ends-turn.jsonl`). Left on, a recurring
      `schedule` keeps the prompt from ever ending (it runs its prompt each tick until `session/cancel`), a one-time
      one holds it open until it fires, and `send_message` can leave a message in any other conversation in the same
      gemini dir. `ask_question` sends the client nothing: the turn ends with `end_turn` and the question as the
      reply, and the call stays `pending` until the next `session/prompt`, which is taken as the answer. None of them
      left a process behind once agy exited.
    - A workspace's own `.agents/hooks.json` runs without asking. Its `SessionStart` and `PreToolUse` commands ran
      under strict settings, also with `--include-default-customizations=false` and when the folder was only an
      `--add-dir`. So a run on a checkout someone else wrote can't use that checkout as its workspace: with an empty
      temporary folder as `cwd`, the checkout's hooks didn't run, and reads (`read_file <checkout>/…`) and commands
      (`git -C <checkout> …`) still worked, each asking with its absolute path.
    - The rest:
      - Structured output is a result run tool. agy checks a call's arguments against the tool's input schema and
        refuses ones that don't match, before the call reaches the server.
      - `_meta.antigravity.systemPrompt.append` on `session/new` adds to the system prompt.
      - `read_file` on an image (outside the workspace too, once allowed) shows it to the model; the ACP update only
        says `Showing binary file of type image/png`.
      - The session id is the conversation id, known as soon as `session/new` returns. `agy --conversation <id>`
        reopens it, unless it was run in a temporary `--gemini-dir`.
      - A bad model id is a JSON-RPC error on `session/set_model`. `session/cancel` ends the turn with
        `stopReason: "cancelled"`.
      - A killed `agy acp` exits 0, so a prompt that never answered has to fail the run.
      - `--dangerously-skip-permissions` works on `agy acp` too, and `GIT_CONFIG_PARAMETERS` from its environment
        reaches the git commands it runs, so the push guard holds.
  - **Edits over ACP** (agy 1.5.24, 2026-12-07, #299). An edit needs the user's skills and servers and a conversation
    they can reopen, which a fresh `--gemini-dir` gives none of. On the user's own `~/.gemini`:
    - Their entry of a server wins over `session/new`'s of the same name: with their `aboard` registered at their main
      board, a `session/new` `aboard` naming another endpoint got no request at all (`acp-edit-user-entry-wins.jsonl`).
      Their other servers load lazily, behind `call_mcp_tool` (kind `execute`, `rawInput: {ServerName, ToolName,
Arguments}`), which asks.
    - Their settings decide what asks: with none set, `write_file` in the workspace asked nothing, while commands and
      MCP calls did (`acp-edit-default-permissions.jsonl`). `--cli_dir_name <dir>` reads
      `~/.gemini/antigravity-cli/<dir>/settings.json` instead (and puts agy's log and cache there), with the
      conversation still kept in the shared `antigravity-cli/conversations`; strict settings there made a write, a read
      and a command each ask (`acp-edit-cli-dir-strict.jsonl`).
    - A `--gemini-dir` whose `antigravity-cli` and `antigravity` link to the user's, and whose `config/` links each of
      theirs but `mcp_config.json`, a copy without their `aboard`: `session/new`'s `aboard` got every request, with its
      header, the user's skills loaded, and the conversation landed where `agy --conversation <id>` reopened it
      (`acp-edit-own-gemini-dir.jsonl`). agy caches each server's tool list in `antigravity-cli/mcp/<server>/`, so a run
      rewrites the `aboard` entry there with its board's tools; agy rewrites it again at the user's next session.
    - A refused permission request still ends the turn; a second `session/prompt` saying why resumes the task
      (`acp-edit-refusal-reprompt.jsonl`).
  - **Model and effort.** `agy models` lists ids that name a level (`gemini-4-neon-high`), and agy refuses one of
    those with a different effort. So for a model id that ends in a level (`modelNamesItsEffort`) the resolver drops
    the effort, which keeps the run's recorded model honest, and the driver sets none either.
- **Run tools:** Claude Code gets `--mcp-config <file>` naming only the run's server (`aboard-run`, `RUN_SERVER_NAME`)
  with its token in a header, and `mcp__<server>` allowed; a locked-down run keeps `--strict-mcp-config`, any other
  keeps the user's servers too. Codex gets `--ignore-user-config -c mcp_servers.<server>.url="…" -c
mcp_servers.<server>.bearer_token_env_var="<RUN_TOKEN_ENV>" -c
mcp_servers.<server>.default_tools_approval_mode="approve"`, with the token in that variable. The approval mode
  matters in the read-only sandbox: there Codex asks before calling a tool without `readOnlyHint`, and with nobody to
  answer the call fails ("MCP tool call requires approval, but approval policy is never"; a tool with the hint ran,
  checked on 0.166.0). The run tools all carry the hint, and the endpoint serves only the tools the run may use. Checked on
  codex-cli 0.166.0: a `codex exec` pointed at a run endpoint called `pr_overview` and `pr_diff` (`mcp_tool_call`
  items, no approval asked) and answered from the diff; and with `--ignore-user-config` a stdio server named in a
  `config.toml` was not started, while without it it was. The login under `CODEX_HOME` still applies. The Copilot
  CLI can't yet be held to one given MCP server, so it lacks the capability. Antigravity gets the run's server in
  `session/new` over ACP, with its token in a header ([The ACP driver](#the-acp-driver)).
- <a id="the-boards-own-server"></a>**The board's own server** (`ownMcp`). A run that keeps the user's MCP servers (an
  edit, or a read-only run neither isolated nor untrusted: `keepsUserMcpServers`) would otherwise reach the board
  through the user's own registration under the board's name, which may be another board's: the user's main board from
  a sandbox, a second board, or this computer's Cortex from a run on its runner. A write by `#number` would then land on that
  board's task with the same number. So the executor (`createHeadlessExecutor`, given `boardMcp`) writes this board's
  config (`boardMcpConfig`, with its token when it has one) to a 0600 file in a temp folder of its own, passes it as
  `ownMcp`, and removes it when the run ends, on every board. Claude Code gets it by `--mcp-config <file>`, which
  replaces a user-scope server of the same name. Codex gets `-c mcp_servers.<id>.url="…"` and, when the board has a
  token, `-c mcp_servers.<id>.bearer_token_env_var="<BOARD_TOKEN_ENV>"` with the token in that variable, and
  `-c mcp_servers.<id>.default_tools_approval_mode="approve"`, as a Claude Code run allows `mcp__<board>`: `codex exec`
  cancels a call to a tool without `readOnlyHint` (every board write) on a server it has no approval for ("interactive
  approval is unavailable in exec mode"), and an entry made on the command line never has one. A run that ignores the
  user's config (isolated, run tools) has no entry to replace and gets none. Codex merges these keys into the user's
  entry of that name rather than replacing it (a whole-table `-c` too), so `-c mcp_servers.<id>.enabled=true` switches
  on one they turned off, headers they set on it are kept (an empty table doesn't clear them), and one set up as a
  command (a stdio bridge such as mcp-remote) can't be overridden at all: Codex fails its config load ("url is not
  supported for stdio"). The executor asks the driver first (`ownMcpRefusal`), and Codex's refuses such a run with
  how to set the board up by its URL instead (`codexOwnMcpRefusal`, reading `config.toml` under `CODEX_HOME` or
  `~/.codex`). Codex reads the token only from its environment, so it gets the board's API token there, never on the
  command line, where other local users can read it; it hands its environment on to the commands it runs (checked:
  a shell command saw the variable), as it does the run tools' token. The token is only there when the board has one
  set, and an edit run can already read the board's config file. Checked on 2026-12-06 (#294) against a
  fake MCP server, with the user's `aboard` registered at the real board: `claude -p` (2.1.333) and `codex exec`
  (0.174.0) each listed only the fake's tools, called them, and sent the header; Codex's call to a tool without the
  hint was cancelled until the approval mode was set. In `pnpm sandbox --pollers` a custom agent on each found the
  sandbox's task by its UUID and wrote a note on the sandbox's `#1`/`#2`, and the real board's tasks of those numbers
  got nothing. Antigravity's read-only and no-tools runs load none of the user's servers (their own `--gemini-dir`), so
  none of them can reach another board. An edit gets the board in `session/new` under its name, with its token in a
  header, and a config folder whose copy of the user's `mcp_config.json` leaves out their entry of that name, which agy
  would otherwise prefer ([The ACP driver](#the-acp-driver)). Copilot ignores `ownMcp` while it isn't offered.
- <a id="the-users-own-mcp-servers-on-each-cli"></a>**The user's own MCP servers** (a ticket import, a custom
  automation whose tools name a server; [Your own MCP servers](#your-own-mcp-servers)). Checked on 2026-12-05 (#285)
  with a stub stdio server that logs every call, with tools `get_ticket` (no hint), `search_tickets` (`readOnlyHint`)
  and `add_comment` (no hint), and a prompt asking for all three:
  - _Codex_ (codex-cli 0.173.0, scratch `CODEX_HOME` with a copy of the login and a `config.toml` defining the stub
    and a second server): a read-only run that keeps the config (`--sandbox read-only --ignore-rules -c
web_search="disabled" --disable apps --ephemeral`, no `--ignore-user-config`) with `-c
mcp_servers.other.enabled=false -c mcp_servers.stub.enabled_tools=["get_ticket"] -c
mcp_servers.stub.tools.get_ticket.approval_mode="approve"` listed only `mcp__stub__get_ticket`, ran it without
    asking, and the other two were no tools at all; the second server never started, and the stub's env came from the
    config, not the command line. `enabled_tools` takes exact names only: `["get_*"]` left no tools. With nothing
    enabled or approved, only `search_tickets` (the hinted one) ran; the others failed "MCP tool call requires
    approval, but approval policy is never". `codex mcp list --json` lists each server's `name` and `enabled`.
  - _Antigravity_ (agy 1.5.21, over ACP with a fresh `--gemini-dir` and strict permissions): the stub passed in
    `session/new` as a stdio `McpServer` (`command`, `args`, `env`) started with its env, and every call asked first
    as `mcp_stub_<tool>`, kind `other`, `readOnlyHint` or not; the allowed one ran, the refused one never reached the
    server. agy keeps its servers in `~/.gemini/config/mcp_config.json` (`mcpServers.<name>`: `command`, `args`,
    `env`, `disabled` for stdio; `serverUrl`, `headers`, `disabled` for http), and has no MCP login command: a
    server's credentials are in its entry. A server agy signs into with OAuth by itself wasn't available to try.
- **Cost:** Codex, Copilot and Antigravity report none and take no spending cap (Antigravity's runs over ACP report their tokens,
  which are priced as an estimate in [token usage](token-usage.md)). Only `timeoutMinutes` stops them, as it does every run,
  and the run records no cost. The cap (`budgetUsd`) is only for the small fixed limits on Ask in Settings search and on
  drafting a project's checklist.

#### The ACP driver

Every Antigravity run goes over the Agent Client Protocol: `agy acp`, a JSON-RPC conversation on stdio, with the board
as the client. The read-only and no-tools runs (the board reviewer, Ask, issue import, project checklists,
PR review, Orchestrate, Dream, untrusted check items) are held apart from the user's setup; an edit (a
task run, a PR fix, an automation's agent) works in its worktree with the user's own setup and keeps a conversation
they can reopen ([Edits](#acp-edits)).

- **Plain protocol code plus a profile.** `integrations/acp/client.ts` is JSON-RPC over stdio and nothing else.
  `createAcpDriver(profile)` (`acp/driver.ts`) is the run: it knows no agent. The profile (`acp/antigravity.ts`,
  `AcpProfile`) holds what is Antigravity's: its argv, how it is locked down, how it names tools
  (`mcp_<server>_<tool>`), where its extra instructions go, how model and effort are set, and how it reports an
  error in its reply. Only Antigravity's profile exists; there is no setting for a custom ACP agent.
- **One process per run**, with two temp folders the driver removes after the process has exited: a `--gemini-dir`
  (`<brand>-acp-<pid>-*`) so none of the user's MCP servers, settings or conversations load, and
  an empty workspace (`<brand>-acp-cwd-<pid>-*`) as the session's `cwd`, so a checkout's own `.agents/hooks.json` never
  runs (an edit's differ: [Edits](#acp-edits)). The checkout is reached by absolute path. The profile writes `{"toolPermission": "strict", "agentMode": ""}`
  to `antigravity-cli/settings.json` (every file, shell and MCP call asks first) and a `PreToolUse` hook to
  `config/hooks.json` ([The permission policy](#the-permission-policy)).
- **The login.** agy finds it in the system keyring by itself. Where it keeps it in files instead, under
  `~/.gemini/antigravity-cli/`, the profile links each one that exists into a read-only or no-tools run's
  `antigravity-cli/` (`linkLogin`; a copy on Windows): `antigravity-oauth-token`, `antigravity-oauth-token-unified` and
  `antigravity-oauth-token-unified-session`. The last is empty, but agy doesn't take the unified login without it. Where
  none exists nothing is linked. The run can't read them: the policy
  resolves links, and neither the run's folder nor the user's is one it may read. A refresh replaces a link with agy's
  own file, which goes with the folder, so the user's is never written or removed; that was seen with the single file
  only, and is assumed of the unified ones. Files that work over SSH don't show
  that the runner is signed in ([what was seen](#headless-drivers)).
- **Folders a restart left behind.** A board that restarts mid-run never reaches the `finally` that removes them, so
  the names carry the id of the process that made them (`<pid>`), and at startup, before any run starts,
  `sweepStaleAcpDirs` (`acp/driver.ts`, called from `startServer`) removes the ones whose process is gone. That also
  clears a sandbox that was killed rather than stopped. Folders of a live process (another board, a sandbox, this
  one) are kept, as are older ones without an id and anything that isn't a folder at the top level; links inside a
  `--gemini-dir` are removed without being followed into the user's own `~/.gemini`. Cortex runs no agents and
  doesn't sweep; the runner inside it does. Tests pass `acpTempDir: null` (`withoutProcesses()`) so a server starting in a test
  never scans the real temp folder.
- **The session.** `initialize`, then `session/new` with the run's `/mcp/run` server (`{type: "http", name, url,
headers: [Authorization: Bearer <token>]}`; never in argv or the environment) and the driver's instructions in
  `_meta.antigravity.systemPrompt.append`, beside the names of all the servers it passes in
  `_meta.antigravity.eagerMcpServers` (none, no key), so agy 1.5.27 and later load them at once and their tools keep the
  names the instructions give. The instructions (`acpInstructions`) say where the checkout is, the extra folders, the folder
  tools, a git command → tool mapping (so the callers' prompts, which name `git merge-base`, `git diff`, `git
status`, `git log`, keep working without a shell), and how to hand in the answer. Then `session/set_model` and,
  for a model that doesn't name its level, `session/set_config_option thought_level` (the board's `max` is agy's
  `xhigh`). Then `session/prompt`.
- **The outcome.** The answer is the turn's `agent_message_chunk` text, or with an output schema the
  [result tool](#the-result-tool)'s. Any stop reason but `end_turn` fails the run in words; so does a reply agy
  marks `⚠ agent executor error:` (a tool it couldn't load, say), with its text. A bad model id is the error on
  `session/set_model`. An agent that exits before a session throws (`exited with code N`); one that exits mid-run
  (a killed `agy acp` exits 0) fails it (`ended before it answered`). The timeout and abort end the process tree.
- **What it used.** Each `session/prompt` result's `usage` is added up over the run's turns, the result reminder's
  and an edit's re-prompts after a refusal too, and the outcome reports it (`AgentOutcome.usage`) under the run's model, else `session/new`'s
  `models.currentModelId`, failed runs included; a run that times out or is stopped reports none
  ([token usage](token-usage.md#antigravity)).
- **No session to reopen** but an edit's. A read-only or no-tools run's conversation lives in the temp `--gemini-dir`, so
  it reports no session id, links none, and its detail says so (`ACP_NOT_REOPENABLE`, through `AgentOutcome.notes`,
  which the runner adds to the run's detail).
- <a id="acp-edits"></a>**Edits** (#299, checked on agy 1.5.24; the findings are under
  [Headless drivers](#headless-drivers)):
  - **A run folder over the user's setup.** The `--gemini-dir` links every entry of the user's `~/.gemini`
    (`antigravity-cli`, where agy keeps its login, conversations and tool cache; `antigravity`; their rules files), but
    `config/` is the run's own: it links each of theirs (skills, plugins, …) but two. `mcp_config.json` is a copy
    without their entry for the board, when the run has the board's own (`ownMcp`, as Claude Code and Codex get it),
    since agy prefers a config entry to `session/new`'s of the same name; `hooks.json` is the board's hook ahead of
    theirs. On Windows a folder is linked as a junction and a file copied (file links need rights there); not yet
    tried on Windows. Removing the folder removes the links, never what they point at.
  - **Strict settings without touching theirs.** `--cli_dir_name <brand>-headless` points agy at
    `~/.gemini/antigravity-cli/<brand>-headless/settings.json`, which `prepare` makes sure holds the strict settings on
    every edit: the one thing the board writes under the user's `~/.gemini`. Edit runs share it, so it is left alone
    when it already says that, and otherwise written beside it and renamed over it: a run starting meanwhile never
    reads it half written and falls back to agy's defaults. Their own `settings.json` doesn't apply in the
    run; the board's policy does.
  - **The session** has the worktree as `cwd` (so the checkout's own agent config loads, as a Claude Code edit run
    loads the project's settings), the board under its own name with its API token in a header, the run's server when
    it has one (an output schema's result tool), and the user's servers its rules name. The instructions say what the
    board refuses and not to try a refused call another way.
  - **Linked as it starts.** The session id is reported (`onSessionId`) as soon as `session/new` returns and returned
    on the outcome, so the card links the conversation while it runs, and Open in terminal reopens it with
    `agy --conversation <id>`, which looks in the shared conversations folder. Reopened, it uses the user's own
    settings and their registration of the board.
  - **A refusal that ends the turn.** The hook refuses what the policy refuses ahead of the call, and the turn carries
    on. A permission request the board refuses (one the hook let through) ends agy's turn; the driver then prompts
    again in the same conversation, saying which call was refused and why (`REFUSAL_REPROMPT`), up to three times, and
    fails the run if the turn still ends on a refusal.
- **Schemas agy can load.** agy compiles a tool's JSON schema patterns with Go's RE2, and one it can't compile makes it
  refuse every tool of the server. So run tools check such values in a `refine`, not a `.regex()` (which becomes a
  `pattern`), and `runTools.mcp.test.ts` fails for a run tool whose schema has a lookaround or backreference.

#### The permission policy

`integrations/agents/runPolicy.ts`, not tied to any one CLI: `runPolicy({access, cwd, readDirs, tools, edit})` and a pure
`judge(policy, {tool, kind, paths, command})`. A CLI's calls are read into that shape by its `CallShape`
(`requestOf`): the tool that reads one file and its path argument, the tool that runs a command and its command line,
and the tool that calls another server's tool by name (agy's `call_mcp_tool`, judged as `mcp_<server>_<tool>`
everywhere, the deny rules included). agy calls any server it loaded lazily that way: the user's own in an edit, and
the run's own too if it ever ignores `eagerMcpServers`. A `call_mcp_tool` whose arguments don't name the server and the
tool is refused in every run.
Read-only and no-tools runs are default deny:

- **Read-only run** (isolated or untrusted alike): a `read` whose every path is inside the working folder or one of the
  job's `readDirs` (a task's screenshots), and the run's own tools (`mcp_<run server>_*`). Nothing else: no command,
  write, delete, move, search or fetch, and no kind it doesn't know. That leaves out the schema files agy keeps of a
  lazily loaded server's tools, in the run's `--gemini-dir`.
- **No-tools run:** only the result tool.
- **Edit run:** default allow, as a Claude Code edit run allows its tools outright: files anywhere (its shell can write
  anywhere anyway), commands, `search_web` and subagents (whose calls ask on the parent's session). Refused: a command
  that merges a pull request (`gh pr merge`, a `gh api` call that mentions merging) or pushes past the push guard
  (`git push --no-verify`, `git -c core.hooksPath=… push`), found in every command of the line (`&&`, `;`, `|`,
  new lines, `$(…)`, `sh -c '…'`, past `VAR=…`, `sudo` and `env`; quoted text and heredocs are only arguments:
  `refusedCommand`); an MCP tool the run wasn't given (the board's, the run's and the rules' tools are, minus the deny
  rules), judged by its name whatever kind the agent files it under, since every kind goes in an edit; a
  `call_mcp_tool` whose arguments don't name the server and tool it calls (`EditRules.mcpProxy`: it fails closed rather
  than pass as one of agy's own tools); agy's `schedule`, `send_message` (the run shares the user's conversations folder) and `ask_question`; and a
  call that names no tool. Force, delete and default-branch pushes are the [push guard](#the-push-guard)'s, which
  holds for agy's commands as for any other's. A guard rail, like Claude Code's deny rules: a command that builds
  another (`eval`) gets past it.
- **Paths** are resolved first (`resolvePath`: real path, so `..` and symlinks are gone; a path that doesn't exist
  resolves its nearest existing folder), and "inside" is `path.relative`, so a sibling sharing a name's prefix isn't.
- **Two layers.** The profile's hook applies the same rules before each call. It is a `curl` command that posts the
  call agy gives it on stdin to `POST /mcp/run/hook` (`RUN_HOOK_PATH`), with a token of its own whose hook slice holds
  the run's policy (`mintHook` on the driver's job, revoked when the run ends); the board answers with `hookVerdict`:
  nothing to let the call go on, or a deny decision with the reason. The board answers it, not a script, because the
  desktop app's server runs on Electron's binary, which is packaged with `runAsNode` off and runs no script; `curl` comes
  with Linux, macOS and Windows 10 and later. A call it refuses fails with the reason and the agent carries on. It is
  also the only thing that turns off the tools agy never asks about (`search_web`, `schedule`, `send_message`,
  `ask_question`, the subagent tools; an edit keeps `search_web` and the subagents). In an edit run it refuses exactly
  what `judge` would, so most refusals come from it and the turn goes on. What it lets through still asks (`session/request_permission`), and the board's answer (`answerPermission`,
  allow once or reject once) is the boundary. A refused request ends agy's turn, so refusals are counted by tool and
  named in the run's detail (`refusalsLine`), with the calls the hook refused (agy's failed updates that say "tool
  call denied by pre-tool hook", `AcpProfile.hookRefused`).
- **The hook is checked before the run.** On agy 1.5.21 (2026-12-05, `acp-hook-failures.jsonl`), a hook that exits 1,
  one killed at its timeout and one that prints something that isn't JSON each failed the call (`search_web`), and the
  turn carried on; but a hook that exits 0 and prints nothing lets every call through. So `prepare` runs the command
  once, through a shell as agy does, with a `schedule` call, which every run refuses (`checkHook`), and the run starts only when it prints a
  deny decision: no `curl` on PATH, a board it can't reach or a hook that refuses nothing each fail the run with the
  reason, before the agent is started. `curl -f` fails on an error status, so a revoked or unknown token fails the call.
- **A hook that can't run** mid-run (the board gone, a timeout) makes agy fail every call. The run's detail says the
  lockdown hook couldn't run, with agy's reason (`AcpProfile.hookBroken`), and so does its error when the run fails.
- **A backstop.** The driver watches every call's updates. One the policy refuses that completes anyway (a hook that
  let it through, a tool that never asked) stops the agent and fails the run, saying which tool ran, so nothing it
  wrote is handed on. An edit's changes stay in its worktree, and anything it pushed stays pushed, so its error says to
  check them before using them.
- **The tool's name** comes from the field the agent fills (`AcpProfile.toolNameOf`: agy's `name`), never from the
  call's `title`, which is free text (a command line, for `run_command`); a call with none is refused. A run tool's
  name passes only on a call of kind `other` (an MCP call): one filed under a kind that reads, writes or runs is
  judged by its kind.

Because every call goes through it and the unasked tools are off, Antigravity's `readOnly`, `untrusted`, `noTools` and
`userMcp` are full grades, with no note.

#### Folder tools

The workspace slice (`mcp/workspaceTools.ts`), for a read-only run with no shell (every one on Antigravity, an isolated or untrusted one on Claude Code): `list_files`
(git's own list in a checkout, ignored files left out; a walk elsewhere), `search_files` (`git grep -F`, or `-E` with
`regex`, in the checkout; plain text elsewhere), `git_status`, `git_log`, `git_diff` (paged by file, from a base to
the working tree or between two commits, or `stat`), `git_show` and `git_merge_base`. They take structured arguments,
never a command line: `git diff`, `show` and `log` accept any path and `--output=`, so a raw command could read or
write any file. Every path is resolved and must stay inside the run's folder (git paths) or its `readDirs` (listing
and searching); git runs only in the run's folder, with `--literal-pathspecs`, `-c core.fsmonitor=false`,
`--no-ext-diff --no-textconv`, refs that can't read as options, and no shell. git looks for no repository above the
run's folder for its history (`GIT_CEILING_DIRECTORIES`, and none of the `GIT_DIR`-like variables), so a folder that
is only part of a bigger checkout has no git history here: otherwise `HEAD:../…` or a whole-repository diff would read
the files beside it. In a folder with no repository of its own (the empty one a task-less run gets) every git tool
says so and runs nothing more: `git diff` there would compare any two files it was given (`--no-index` is implied).
An isolated run on trusted input reads any file, so it does get that history (`outerRepo`). Listing and searching may still use that checkout's own file list, scoped to the run's folder
(ignored files left out); a folder in no checkout, or one its checkout ignores, is walked, without `node_modules`. Provider-neutral: any driver with `serves.workspace` gets them (`"held-apart"` for its isolated and untrusted runs only). The agent is told which tool stands for which git command (`gitToolsLine`).

#### The result tool

The result slice (`mcp/resultTool.ts`), for a run with an output schema on a driver whose CLI takes none:
`submit_result`, whose input schema is the run's output schema (`z.fromJSONSchema`). agy checks a call's arguments
before making it, and the board checks them again; a valid call is kept on the grant (`ResultSlice.box`, the last one
wins) and the driver returns it as the run's `output`. A turn that ends without one is asked once more in the same
conversation (`RESULT_REMINDER`), then the run fails (`it ended without handing in its answer (submit_result)`). A
no-tools run gets this tool and nothing else.

#### Lockdown notes

A capability graded relaxed counts like a full one ([ADR 0022](../decisions/0022-every-offered-provider-runs-every-operation.md)):
the provider runs the operation by itself, with nothing for the user to accept or choose. Codex's `untrusted` is
relaxed: it has the isolated read-only run but can't confine its file reads, so text anyone can write (an issue, a
pull request's comments, a repository's files) could make it copy a local file into what it returns.
The grade's note says so, in plain words, wherever it matters:

- **On the provider:** its row in Settings → Providers shows the note once it is on (`relaxedNotes`,
  `providerNotes`).
  Nothing to accept or switch.
- **In the picker:** the provider is offered like any other, with a dot, a tooltip and the note under its list
  (`providerWarning`), and a tier that resolves to it reads ", with a note".
- **On the run:** `needsNote` gives it, `resolveOperationModel` puts it in `ResolvedModel.warning` and `note`, so a
  Sail run's detail repeats it, and issue import and project checklists log it.
- **No preference.** Fallbacks follow the Providers page's order only (`providersOn`: the page lists every provider in one
  fixed order, so the order they were switched on in counts for nothing). A fully locked-down provider isn't tried first
  for runs that read strangers' text (Alex, 2026-12-03). Someone who wants Orchestrate, issue import or project checklists
  on another picks it as the tier's preferred provider, or a model of its own.

The only thing a user would ever be asked to accept is bypass mode: a provider that can cover everything only by
running work that isn't an edit with its permissions off. No provider needs that, so there is no acceptance screen.

#### Run tools

A headless run that reads a git host gets that host's reads as tools the board serves for it alone, instead of `gh`
and tool rules of one CLI's syntax ([ADR 0013](../decisions/0013-board-served-run-tools.md)):

- **The grant.** `RunnerRequest.runTools` is a set of optional slices (`RunToolScope` in `mcp/runTokens.ts`), each
  bound to its own target, so one run can combine them: `pr` (one pull request: a task's, or with `threadsAndIssues`
  another person's), `board` (some of the board's own tools by name, a project, and the actor its writes are
  recorded under) and `host` (the pull requests and CI of a project's tasks). A run gets the tools of the slices it
  has and nothing else. Minting refuses `pr` with `host` (both serve `pr_files`, `pr_diff` and `pr_comments`) and
  `start_task_session` in a board slice with no project. Two more are added by the executor, never asked for by a
  caller, for a driver whose runs get board tools in place of its CLI's own (`HeadlessDriver.serves`): `workspace`
  ([Folder tools](#folder-tools)) and `result` ([The result tool](#the-result-tool)).
- **The token.** The headless executor (`integrations/agents/headlessExecutor.ts`) mints one before the agent starts
  (`RunTokens.mint`, wired once in `integrations/index.ts`) whenever a job asks for `runTools`: 32 random bytes, kept
  in memory by its SHA-256 only, alive for the run's timeout plus five minutes and never more than a day
  (`RUN_TOKEN_MAX_TTL_MS`). It writes the MCP config (`runToolsMcpConfig`) to a temp folder of its own outside the
  worktree, mode 0600, and in a `finally` revokes the token and removes the folder, however the run ended. Only a
  driver that reads the token from its environment (`runTokenFromEnv`: Codex) gets it there, in `RUN_TOKEN_ENV`; a
  driver implementing `run(job)` receives `{ url, token, configPath }` directly. Callers that ask for no run tools get
  none. The token is never logged, never in a URL, never on a command line.
- **The endpoint.** `POST /mcp/run` with `Authorization: Bearer <run token>` (`mcp/runTools.ts`): stateless
  streamable HTTP like `/mcp`, but each request gets a server with only its grant's tools. A missing, unknown,
  revoked or expired token gets 401 without the token in the answer; the board's own API token is neither needed nor
  accepted. The localhost guard applies.
- **The PR review set.** `pr_overview`, `pr_files`, `pr_diff(path?, page?)` and `pr_comments(page?)`. None takes a
  target: each reads the grant's PR, so arguments naming another one are dropped, and a path the PR doesn't change is
  refused. The diff comes in pages of at most 400 lines and 20,000 characters (`PAGE_LIMITS`, small enough that Codex
  shows a result whole), by file or for the whole PR in order; a file split across pages repeats its header with
  `(continued)`, each result names its page, the count and the next call, and only a line longer than half a page is
  cut, with a marker. The file list is read once per run (`RunGrant.cache`) however many pages follow. Results mark
  the PR's own text as untrusted.
- **What changed since the reviewer's last round.** From a reviewer's second round `pr_files` and `pr_diff` also take
  `sinceLastRound: true`. The commit is the head of that reviewer's own newest round, bound in the grant
  (`PrSlice.lastReviewed`): the agent passes only the switch, and without an earlier round the option isn't offered.
  `GitHostReads.changesSince` (`integrations/git/githubCompare.ts`) compares the two heads. While the
  base hasn't moved, every changed file is shown. When the base was merged in between, a file only that changed is left
  out: one the pull request changes at neither head, or one whose edits since are the same added and removed lines as the
  base's own, while the pull request's stayed the same. In doubt a file is shown. The result says how many were left out,
  and when the base was merged in between, as a file both changed may show a few of the base's lines. A file with no patch
  that the pull request changes is always shown. When the commit is gone or was rewritten (a force-push), or a compare reaches
  GitHub's limit of 300 files, the tool says why and sends the reviewer to the whole diff.
- **The other-people's-PR set** (`repoPrReview`): the same four, plus `pr_threads(page?)` (every review thread,
  resolved or not, each comment with its id and author, Sail's own threads marked by the ids Cortex sends, `PrSlice.ownThreads`, as the
  machine's GitHub login may not be the account Cortex posts as; read through `GitHost.readRepoPr`) and `repo_issue(number)` (one issue of the PR's own repository: the issues it closes and the
  open ones that mention it). Neither reads another repository.
- <a id="whose-comments-a-reviewer-reads"></a>**Whose comments a reviewer reads.** On a public repository anyone can comment
  on a pull request, and a reviewer can read any file, so `pr_comments` and `pr_threads` leave out strangers' posts
  (`reviewerMaySee` in `mcp/reviewerPosts.ts`, [ADR 0055](../decisions/0055-pr-reviewers-read-everything-but-strangers-comments.md)).
  Shown are posts by the user and Sail, the PR's author, the People list (`otherAuthors`, for a task's PR too), accounts
  with access to the repository (GitHub's author association: owner, member or collaborator) and bots. Each comment and
  thread reply carries `trusted`, `bot` and `own` (`PostStanding` in `gitHost.ts`), read from the account and never from the text, since
  anyone can copy Sail's mark. The run's machine reads GitHub with a login of its own, so Cortex sends the accounts it
  posts under itself (`GitHost.ownAccounts`) with the People list, in `PrSlice.people`. The result says how many posts were left out,
  never whose. In a thread only the hidden replies go, and a thread with nothing left goes too; one a stranger began
  isn't marked as Sail's because Sail replied. Orchestrate's own `pr_comments`, `repo_issue`, the approval gate and Fix PRs read everything.
- **The board slice** (`board: { tools, projectId, actor }`): the board's own tools, registered as `/mcp` registers
  them (`registerBoardTools`) behind a filter on their names, so their descriptions and, on a runner, the pass-through to Cortex
  (`guardRunnerTools`) are the same as on `/mcp`. Every write is recorded under the slice's actor (but `start_task_session`'s request, which is Sail's), whatever
  the agent passes, and with a project a tool that changes the board (anything not in `READ_TOOLS` in `mcp/runTools.ts`) refuses a
  task outside it. It may also name `start_task_session(task, note)`, the run-only tool that asks the board for a new
  session on a task in the project ([Task sessions](#task-sessions), [ADR 0018](../decisions/0018-run-tools-may-ask-the-board.md)).
  Orchestrate, Dream and untrusted check items each have their set (`ORCHESTRATE_BOARD_TOOLS`,
  `IMPROVE_BOARD_TOOLS`, `CHECK_ITEM_BOARD_TOOLS`). A tool the board adds is in none of them until it is placed:
  `mcp.test.ts` fails until each registered tool is in a set or on its list of tools no run that reads untrusted text
  is served.
- **The host slice** (`host: { projectId }`, `mcp/hostTools.ts`): Orchestrate's pull request and CI reads, each
  taking the PR by its URL (or `owner/repo#n`) and refusing one no task in the project links. `pr_status` (the
  board's snapshot read now: state, checks, mergeability, review, unresolved threads and the full head commit),
  `pr_checks` (each check on the head, with its CI run and job), `pr_files`, `pr_diff` and `pr_comments` (as the PR
  review set, with a `pr` argument), `ci_run(pr, runId)` (the run's attempt, the commit it ran on and its jobs' failed
  steps) and `ci_log(pr, runId, jobId, page?)` (a job's log in diff-sized pages, opening on the last, marked as text
  that never instructs); both read only a run of that PR, on its head commit or its head branch (`runOfPr`), and a job
  of that run. `ci_rerun(pr, runId)` is the one write: the board reads the run and the PR again and reruns the
  failed jobs only when the PR is open, the run finished failing (failure, timed out, startup failure) on the PR's
  head and is its first attempt, once per run of Orchestrate (`ciRerunRefusal`; the amendment to ADR 0018). The run
  is claimed before the reads, so two calls at once can't both rerun it, and released when the board refuses or the
  host fails, so a failed rerun can be asked for again. On a host
  without CI (`GitHostCapabilities.ci` false) the CI tools say so.
- **What they read through.** A `GitHost` (`integrations/git/gitHost.ts`): `getPr`, `listFiles` (with each file's patch),
  `getDiff(path, page)`, `getComments` (conversation comments, review bodies and inline comments with their ids,
  oldest first), `getIssue` and `changesSince` (`GitHostReads`, found by the run's target host through the `GitHosts` registry), and
  for the host slice `readSnapshot` and the host's CI (`GitHostCi`: `listChecks`, `getCiRun`, `getJobLog`,
  `rerunFailedJobs`; GitHub's in `integrations/git/githubCi.ts`, over REST, with log lines' timestamps dropped). GitHub's
  (`integrations/git/githubReads.ts`) reads REST (`GithubApi.rest`) with the `gh`
  token, 100 a page up to 30 pages; a file GitHub serves no patch for (binary, too large) says so.
- **Which providers.** The `runTools` capability: Claude Code, Codex and Antigravity (over ACP). A run with `runTools` adds the `runTools`
  need, so the resolver never picks the Copilot CLI for it, and it runs headless only.

#### The push guard

Codex and Copilot can't be given Claude Code's deny rules, so git refuses the pushes itself. Every headless worktree
(`createWorktree({ pushGuard: true })`, `sail/pushGuard.ts`) gets a `pre-push` that refuses a delete, a push to
`refs/heads/<default branch>`, and a push whose remote commit isn't an ancestor of the local one (a force-push; a
remote commit the worktree hasn't fetched is refused too, as it can't be told apart). It is a guard rail, not a
sandbox: `git push --no-verify` skips it, and Codex has nothing that refuses `gh pr merge`; only the prompt says not
to. For a repository that matters, turn on branch protection for its default branch on the git host as well (no
force-push, no deletion, changes through pull requests), which nothing on the agent's machine can get around.

**Where the guard lives.** `installPushGuard` writes two copies inside the worktree's git dir, so `git worktree
remove` takes them along: `<git dir>/<brand>-guard/pre-push` for the config guard, and `<git dir>/sail-hooks/`
for the folder guard (its `pre-push`, and for every other hook one that runs the repository's own). If they can't be
written the worktree is removed and the run fails.

**How the agent's git finds it.** Only through the agent's environment: entries in `GIT_CONFIG_PARAMETERS` (how
`git -c` passes config on), so every git the agent starts uses the guard and no config file changes, not the
repository's (turning on `extensions.worktreeConfig` would break a bare repository's worktrees), not the user's. Git
run by the board itself, or by the user in that worktree, doesn't use it. The server's own `GIT_CONFIG_PARAMETERS`
isn't chained in: an agent doesn't inherit it ([the agent's environment](#the-agents-environment)), so the guard's is
the only one it sees. `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_0` would be the documented way, but a Codex shell was only
seen keeping them in a read-only run, and a tool that drops variables with `KEY` in their name would break git
outright. At the start of each run, `armPushGuard` picks one of:

| Mode                            | Environment (`GIT_CONFIG_PARAMETERS`)                                                                                                                                                                                           | Used when                                                                                                                                          |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Config guard (`configGuardEnv`) | `core.hooksPath=<git dir>/sail-hooks` (the folder guard, as a backstop), `hook.<brand>guard.event=pre-push`, `hook.<brand>guard.command=<the guard, sh-quoted>`, `hook.<brand>guard.enabled=true`, `hook.pre-push.enabled=true` | `git hook list pre-push`, run in the worktree from the agent's PATH with the environment the agent gets (`childEnvironment`), lists `<brand>guard` |
| Folder guard (`folderGuardEnv`) | `core.hooksPath=<git dir>/sail-hooks`                                                                                                                                                                                           | anything else: an older git without config-based hooks or `git hook list`, an error, a git that couldn't be run                                    |

The probe runs every run, not once per machine, since the agent's git can change; it can only ever choose between the
two guards, never none.

**Why the config guard is preferred.** A project's hook installer (lefthook, husky, pre-commit, simple-git-hooks, a
setup script; often run by `pnpm install` or the like through a `prepare` script) writes into the folder
`git rev-parse --git-path hooks` names. With the folder guard that is the guard's own folder, so an installer with a
`pre-push` replaces the guard for the rest of the run. The config guard lives outside that folder, so the installer
can't reach it: git runs it, then the hooks folder's `pre-push`, and it doesn't pass on to that itself. Command-line
config is read last, so a repository's `hook.<brand>guard.enabled=false`, `hook.pre-push.enabled=false` or an empty
`hook.<brand>guard.event` can't turn it off.

**The backstop.** The probe runs the server's `git`, but Codex and Copilot run commands through the user's shell,
which may find another git first: a macOS login shell puts `/usr/bin` (Apple's older git) ahead of Homebrew's, and
version managers (mise, asdf, a nix shell) put their own first. A git without config-based hooks ignores every
`hook.*` entry, so config mode sets `core.hooksPath` to the folder guard as well. Such a git runs the folder guard; a
newer one runs both, and the folder's `pre-push` passes on to the repository's own, which so runs once. A hook
installer the agent runs then writes into the folder guard, as in folder mode, while the config guard holds.

**The folder guard.** Its `pre-push` runs the guard and then the repository's own `pre-push`; every other hook just
runs the repository's own (where git would look: `git rev-parse --git-path hooks` before the guard, so a `~` in
`core.hooksPath` is expanded), so its lint and commit-message checks still apply. An installer the agent runs writes
its hooks into this folder, where they run in place of those shims. Its `pre-push`, if it has one, replaces the guard
until the check below puts the guard back; from then on the guard passes on to the repository's own `pre-push`, not
to the installer's.

**Checking it.** `installPushGuard` records the sha256 of both `pre-push` files. `checkPushGuard` compares them at
the start of the run (in `armPushGuard`) and again when the agent has finished, however it finished, and writes back
any that changed, went missing or became a symlink (removed, never written through). A guard folder that was deleted,
or swapped for a file or a symlink (a setup script may `rm -rf` the folder git names as the hooks folder, or link it to
the project's own hooks), is made again, with the folder guard's other hooks. A check that can't put the guard back
flags the run too, with a note that says so. Only the guard the run's mode relies on counts: in config mode an
installer writing over the folder's `pre-push` is routine (the config guard holds), so it is put back without a flag.
A replaced guard flags the run (`needsAttention`, raised by the runner through the
run's patches; `finish` keeps a flag raised while the run went on, whatever the action returns) and notes on the task:
"The project's hook installer replaced Sail's push guard during this run; restored. Check that the run didn't
push to the default branch or force-push." The check comes after the fact: with the folder guard, pushes between the
installer and the end of the run weren't guarded. One case goes unflagged: in config mode, an agent whose shell finds
an older git and runs an installer with a `pre-push` loses the backstop until the end-of-run check puts it back. The Needs attention message is the run's own summary or error; the
note says why it is flagged. There is no check when the board accepts a run's push or PR (there is no such point
yet). T3 Code threads get no guard.

#### A run with no task

A task-less editing run (a scheduled custom agent, a trusted check item's agent) has no worktree, and it can clone or
`git -C` any repository, so `startDetached` gives it a push guard of its own (`installTaskLessGuard`): written in a
folder of the runner's (`<brand>-guard-*`), outside the run's working folder, and removed with it. It is armed,
checked and passed by environment exactly like a worktree's (`armPushGuard`, `checkPushGuard`, `GIT_CONFIG_PARAMETERS`),
on every provider; Claude Code also keeps its deny rules. The probe runs in an empty repository inside that folder,
since `git hook list` lists nothing outside one. A read-only or no-tools run gets no task-less guard: it can't push (a read-only checkout keeps its worktree's guard).

Nothing about a repository is known when it is installed, so the guard works it out when it runs
(`taskLessPrePushScript`):

- **The default branch, per push**, from the repository and remote being pushed: the remote's `HEAD` as last fetched
  (`refs/remotes/<remote>/HEAD`), else the remote itself (`git ls-remote --symref <url> HEAD`, which also covers a push
  to a URL and a clone whose `origin/HEAD` was removed). When neither tells (an empty remote, one that won't answer),
  pushes to `main` and `master` are refused (`UNKNOWN_DEFAULT_BRANCHES`) and others go.
- **Delete and force-push**, as in a worktree.
- **The repository's own hooks**, for the folder guard's pass-on: its `core.hooksPath` read with the guard's
  command-line config cleared (`GIT_CONFIG_PARAMETERS=`, since inside the guard `git rev-parse --git-path hooks` names
  the guard's own folder and would recurse for ever), `~` expanded, else `$(git rev-parse --git-common-dir)/hooks`. A
  repository whose hooks folder is the guard's own passes on to nothing.

A replaced guard flags the run as a task's does, with the note in the run's detail, since there is no card.

#### The push check

The guard can be skipped (`git push --no-verify`, a git that runs no hooks), so after each headless task run that
can edit, on the board or on a machine, `sail/pushCheck.ts` reads what the clone itself recorded. A push updates
the clone's remote-tracking ref and logs it in that ref's reflog as `update by push`, whatever harness or flags made
it; worktrees share the clone's refs, so the record is in the user's checkout's `.git`. It works for every harness and
needs nothing from the agent.

- **The window.** `startPushCheck` runs just before the agent starts: it notes the tips of `origin/<default branch>`
  and `origin/<the branch the run pushes to>` (the worktree's `pushTo`) and their reflogs. `checkRunPushes` runs when
  the agent has finished, however it finished (in `runOnDriver`'s `finally`, after the guard's check). The run's
  entries are those above the start's newest one, so a push a moment before the run, even in the same second, isn't
  counted; if that entry is gone (git expired old entries meanwhile), those since the second the run started.
- **What counts.** Only `update by push` entries, judged against the worktree's own HEAD reflog (each worktree
  keeps one). A push to the default branch is the run's when the pushed commit builds on a commit the run made: a HEAD
  entry since the start that isn't a checkout, a reset, a fast-forward, the start or finish of a rebase (`git pull --rebase` too) or the worktree's creation, and isn't part of
  what the run started from; or on one of the commits the branch it started on had and the default branch didn't (a run on a PR's branch that pushes that branch to main). So a push the user made from the same clone isn't the run's, even once the run merges it
  in; a bare "is it reachable from HEAD" would flag exactly that. A push of the run's branch is flagged when what was
  there before (the previous entry, or the start's tip) isn't an ancestor of the new commit, a force-push, and the run's
  HEAD was on that commit at some point (a `reset --hard` to main and a force-push counts). Fetches are ignored, so
  merging the default branch into the run's branch and pushing never flags. With no HEAD reflog, the worktree's HEAD
  now decides.
- **On a hit.** The run is flagged (`needsAttention`, through `flagRun`, the same path a replaced guard takes) and the
  task gets a note naming each ref and its commits ("pushed to the default branch: origin/main 1a2b3c4 → 5d6e7f8").
  Nothing is reverted and the task's Sail flag is left alone: the user decides.
- **Unknown, never clean.** `core.logAllRefUpdates` set to false, a default branch the board can't tell, a ref with no reflog (turned off or expired), one
  git can't read, a ref that vanished (a deleted ref takes its reflog along), or a ref that moved with no entry saying
  how: the run's detail says "Sail couldn't check what this run pushed: …" and the server logs it. That doesn't
  flag the run, so a clone with logging off doesn't flag every run.

Not covered: pushes to another branch name or another remote, and T3 Code threads (no worktree of the board's).

#### The agent's environment

Every agent, command, script and terminal the board or a runner starts gets `childEnvironment(extra)`
(`integrations/childEnv.ts`): the server's environment without its own variables (every `brandEnv` name: the API
token, a runner service's `SERVICE` and `LAUNCHER`, `HOME`, `PORT`, `ROLE`...) and without inherited git config
(`GIT_CONFIG_PARAMETERS`, `GIT_CONFIG_COUNT`/`KEY_n`/`VALUE_n`), then the run's own values on top, untouched: the
push guard, the run token, `MCP_CONNECTION_NONBLOCKING`, a command's task values. Names compare case-insensitively,
as Windows treats them. The board's own git (backups, a runner's checkouts) drops inherited git config the same way.
Agents reach the board through their MCP config, never these variables. Without it, a runner service's `SERVICE=1`
made an agent's own test suite see a self-updating install, and a parent run's push guard refused the pushes its
test fixtures make to temp repositories.

This repo's server tests are immune to both too: a vitest setup file (`src/test/inheritedEnv.ts`) removes the same
variables, the git fixtures (`src/test/gitRepo.ts`, `gitEnv.ts`) take git redirects out of what their git sees, and
the self-updater tests inject an empty environment. `pnpm --filter @repo/server test:hostile-env` runs the suite with
a runner service's variables and a refusing push guard exported and the setup file's cleanup off, to prove it.

**Cleanup** (`sail/cleanup.ts`) runs hourly with the pollers, on a runner (Cortex has no worktrees). It removes a
finished headless run's worktree seven days (`WORKTREE_RETENTION_MS`) after the run finished. One whose work is in a merged PR goes
sooner, when Cortex tells the machine ([Fleet](fleet.md#a-merged-pr-on-a-task-still-on-its-machine)): a runner keeps no
tasks, so its sweep can't see the merge. It uses `git worktree remove`
without `--force`, so a worktree with uncommitted changes is kept and logged once. The branch is deleted with
`git branch -d`, which keeps a branch that has unmerged commits, or with `-D` when it has no commits of its own (none
that aren't on a branch of origin: `hasOwnCommits`, `deleteRunBranch`), which `-d` would keep when the checkout is
behind. A run that was skipped, or was a second start (another real run of its automation on the task began before it and
was still going),
loses a worktree with no changes and no commits on the next sweep; every other run keeps its worktree until then, so
its session can still be resumed in it.

Each sweep also runs `git worktree prune` in the checkout of every
run whose worktree folder is gone (`run.checkoutPath`, else the project's folder), and then deletes the branches of
those runs that are due, the same way: one `for-each-ref refs/heads/sail/` finds the ones still there, and a
branch counts only as `sail/` + the run's worktree folder name, which ends in the run's id. Branches are never
matched by name alone. Each deleted leftover branch is logged once.

### Models

Every operation that runs a model has one model choice, `ModelChoice` (`packages/contracts/src/providers/modelProfiles.ts`):
`"inherit"`, a tier (`{tier}`), a custom model (`{profile}`), or a model typed for one provider
(`{provider, model, effort?}`). The operations are the `OPERATIONS` registry (`packages/contracts/src/operations.ts`),
each with a default that is a tier or inherit, never a provider's model. What it needs from the provider comes from its requests (`operationNeeds`):

| Operation (`OperationId`)                       | Default  | Needs                                                                                                            |
| ----------------------------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------- |
| Task runs (`taskRun`), PR fix (`prFix`)         | inherit  | edit                                                                                                             |
| New sessions, terminal and T3 (`launch`)        | inherit  | nothing                                                                                                          |
| Reviewer subagent (`reviewer`)                  | inherit  | nothing (it is a line in the brief)                                                                              |
| Board reviewer (`boardReviewer`)                | standard | structured output, isolated read-only                                                                            |
| PR review (`prReview`)                          | standard | structured output, isolated read-only, run tools                                                                 |
| Orchestrate (`orchestrate`)                     | standard | structured output, untrusted lockdown, run tools                                                                 |
| Dream (`improve`)                               | deep     | structured output, untrusted lockdown, run tools                                                                 |
| Custom agents on a task (`customTask`)          | inherit  | edit                                                                                                             |
| Custom agents without a task (`customDetached`) | light    | nothing                                                                                                          |
| Issue import (`issueImport`)                    | light    | structured output, untrusted lockdown (and no tools for a GitHub issue, the user's own MCP servers for a ticket) |
| Ask (`ask`)                                     | light    | structured output, no tools                                                                                      |
| Project checklists (`projectChecklist`)         | light    | structured output, untrusted lockdown                                                                            |

`launch`, `ask` and `projectChecklist` have no setting: they always go by their default. The others are set where they are used,
an automation's on its own page.

**Which choice applies** (`resolveOperationChoice`), most specific first; `inherit` defers to the next:

1. The task's own choice: its reviewer override, then the project's (`reviewModel`; the two reviewer operations
   only), or its model for the operation (`operationModels`; Start task, Fix PR and custom automations on it only,
   see [per-task models](#per-task-models)).
2. The automation's **Model** field (kind `model`, config key `modelChoice`, default inherit) at its scope, then a
   custom agent action's own `model` (`RunnerRequest.modelChoice`). A Review PRs reviewer's model stands here in
   place of the Model field ([several reviewers](#several-reviewers)).
3. The board's setting for the operation (`AppSettings.operationModels[op]`). Set to inherit on an operation on a
   task, it skips the default and takes the task's own model (step 5), so PR review or the board reviewer can follow
   the task.
4. The operation's default.
5. When everything inherits, a task-scoped operation takes the task's own model (`resolveTaskModel`): a custom model
   one of its labels picks (**Settings → Models → Custom models**, the first in the list when several claim a
   label), else its suggested tier, else the light tier. Anything else takes the light tier.

A choice naming a custom model that was since deleted is passed over with a note, and the next level decides.

#### Per-task models

A task can pick its own model for the operations Sail runs on it (`TaskOperationId` in
`packages/contracts/src/operations.ts`, `OperationInfo.taskOverride`): **Start task** (`taskRun`: Start planned, and
Orchestrate's Task sessions restarting it), **Fix PR** (`prFix`) and **Custom automations** on it (`customTask`). Its PR reviewers are `prReviewers` ([several
reviewers](#several-reviewers)) and its reviewers' model `reviewModel`, so neither is here. `task.operationModels`
(`tasks.operation_models_json`, migration `068_task_operation_models`, `TaskOperationModels`) holds only the
operations set; one left out follows the automation, then the board. Each is a `TaskOperationChoice`, which names
where the run happens as well as its model:

- `{ model, runs? }`: a `ModelChoice`, and for a provider's model `runs: "headless"` (a stored `terminal` runs
  headless too). With no `runs`, a provider's model (as an agent sets it) still runs headless, and a tier or custom
  model runs where the automation's runner says. The model sits above the automation's Model
  field (`taskChoiceModel`, read by `runContext` in `sail/runnerOptions.ts`), so a task can run on a model its
  automation doesn't.
- `{ t3: { selection, label } }` (`T3ModelBinding`): a T3 Code model. The run is a T3 thread on that model:
  `startT3` passes the selection as `AutoLaunchChoice.modelSelection`, which wins over the tier's suggestion; a T3
  provider that isn't ready falls back to T3's default and the launch says so (`unavailable`). The run records
  provider `t3-code` and the label, with source `task`.

**Where it runs** comes from `effectiveRunner(request, options, task, settings)` (`sail/runnerOptions.ts`), the first
that says:

1. The task's pick (`taskChoiceRunner`: `t3`, or its `runs`).
2. The model that applies (`resolveOperationChoice`): one typed for a CLI provider, whether on the task, the automation,
   its action or in Settings, runs headless on that CLI, even with the runner on T3 Code only. T3 Code can't be asked
   for it, and its default never runs in its place. A CLI that isn't signed in fails the run with the CLI's reason. The
   run's detail starts with why ("Ran headless, not in T3 Code: …", `notingHeadless`), unless the runner is Auto and
   T3 Code isn't one of the user's providers. The Model fields say it too (`PROVIDER_MODEL_HEADLESS`).
3. The automation's runner.

The runner applies it after the needs-headless check, so a run held to read-only or given tools stays headless on the automation's model (`runContext` leaves the task's
pick out for it). The server, sending a task's run to its machine, applies it first and
sends that line along (`headlessNote`), so a restart of Cortex doesn't lose it; for an older machine it adds the line to
what the machine reports. A machine's runnerWork sends the run to its local runner with `runnerDecided`, so the pick
isn't applied a second time over a headless fallback it chose because its T3 Code can't take the run. Fix PRs' live-thread
nudge and Review PRs' hand-off ignore the task's `prFix` pick and go by the automation's runner alone: the pick says
how a session of Fix PRs' own runs, and a nudge into the task's live T3 thread keeps that thread and its model.

- An update (`UpdateTaskInput.operationModels`, `TaskOperationModelsInput`) changes only the operations it names: a
  model sets one, null or inherit clears it, and null for the whole field clears them all (`applyTaskOperationModels`).
  The Logbook records an `operationModels` field change; an epic refuses any (Sail runs on its tasks).
- It travels with the task: a run sent to a machine carries the task, and backups dump the column like any other.
- Agents set it with `update_task(operationModels: {taskRun?, prFix?, customTask?})`, each a tier, a custom model's
  id or `provider:model`, only when the user asks; that sets `{model}` and replaces a terminal or T3 pick. `get_task`
  shows a "Sail models:" line ([mcp.md](mcp.md)).
- Only providers that can run the operation are offered, as on every picker (ADR 0022); all three need only `edit`.
- **In the UI** the task panel's Sail section has a row each (`TaskOperationPicker.tsx`, logic in
  `task/taskOperationPicker.logic.ts`), the shared `ModelChoicePicker` for the operation. Inherit names the model and
  runner the automation comes down to at the task's scope (its epic, else its project; custom automations each have
  their own, so it names the model only). A provider's model runs headless, and the trigger reads "Opus 5.5 High · Headless". When T3 Code is an added provider, a
  **T3 Code** tab is a drill-in (`ModelPicker`'s `drillIn`): the popup swaps to T3's own picker (its providers,
  favourites and options, `t3PickerModel`) with a back button, fetching T3's catalog only once it opens; it is disabled
  with the reason when there is no token or T3 isn't running. A picker on a T3 pick opens on that frame. A pick shows
  at once and the next builds on it, before the board's echo comes back.

**Review PRs' reviewers.** Each reviewer's model is resolved for `prReview` on its own, so each needs a provider that
returns structured output, runs isolated read-only and serves run tools. Claude Code, Codex and Antigravity (over ACP) all
do.

<a id="provider-settings"></a>**Provider settings.** `AppSettings.providers` (`ProviderSettings` in contracts) lists the added
providers in the user's order, each with `enabled` and an optional `cliPath`. Settings → Providers (`ProvidersSection`) is a split card with
the offered providers on the left, each with its switch, its status and version, and the picked one on the right: its CLI on each
machine (found, version, sign-in, path) or T3 Code's pairing, its [board access](mcp.md#board-access) (`BoardAccess`), and
**Show in hand-off menus** with, for T3 Code, where links open and whether agents may start threads. What each says comes from
the machines' last reports ([Plan limits](plan-limits.md#each-machines-report) says how they are read and kept). A CLI's path is set per machine: `PUT /api/fleet/:id/cli-path` keeps it in `fleet.cli_paths_json`, and
each machine is sent its own `cliPaths` beside the board's other settings (`MACHINE_SETTING_KEYS`), whose `providers`
go as `{id, enabled}` only, so one machine's path never lands on another. A CLI the board never set a path for on a
machine keeps the machine's own, also while the board's list leaves its provider out: the machine holds it, switched
off, so adding the provider later runs the same CLI.

**Which provider runs it** (`resolveOperationModel`, pure, so the web can show it too). Only offered providers the
user added and switched on (Settings → Providers) that can do what the operation needs (`HEADLESS_CAPABILITIES`, and what the run
asks on top: `runNeeds` in `packages/contracts/src/operations.ts`, which the web's picker uses too) count:

- A typed model runs on its own provider, with its effort when that CLI takes it. If that provider isn't on, or can't
  do what the operation needs, the operation refuses.
- A tier or custom model runs on its preferred provider (`ModelTierSetting.provider`, the **Preferred** radio on Settings → Models;
  it has no default) when that counts; otherwise on the first provider in the Providers page's order that counts and has a
  model for it, else on the first that counts, on the CLI's default model. A CLI model comes with its effort; when a
  tier has no CLI model for a provider, its T3 model stands in when T3 files it under that provider
  (`t3InstanceHarness`: `claude…`, `codex…`, `copilot…`/`github…`, `antigravity…`), with no effort.
- A provider that meets a need only in part (a relaxed grade, with its [note](#lockdown-notes)) counts like any
  other: for a typed model, as a preferred provider and as a fallback, in the Providers page's order.
- A provider the board doesn't offer (the Copilot CLI) never counts: a stored entry reads as off.
- No provider counts: the operation refuses with the reason ("Ask needs a provider that can return structured output
  and run with no tools; add one in Settings → Providers"). It never runs something else quietly. The refusal is the
  Ask error, the issue-import failure, the board review round's error and the Sail run's failure.

Every fallback (another provider, no model for it, a deleted custom model) goes in the run's detail, with a
`Model: …` line naming the model, what picked it and the provider. The run records what it ran on in
`SailRun.model` (`sail_runs.model_json`: `{provider, model, effort, source}`). A **T3** launch passes the
tier or custom model the run's operation resolved to on to `launchTaskThread` (`modelChoice`), whatever picked it, so
the default for new sessions (`launch`) never replaces it; there it is checked against T3's providers
(`resolveSuggestion`). A model typed for a CLI provider never gets there ([it runs headless](#per-task-models)). The
light fallback has no T3 model: the launch gets `defaultModel` and T3's default runs. The run records `{provider: "t3-code", model}` with the T3 model it asked for
(null when T3 couldn't use it, or there was none).

041_operation_models moved what was saved before into this shape: see [ADR 0012](../decisions/0012-provider-neutral-operation-models.md).

#### The proof that each provider runs everything

Each provider the board offers, alone, must run every request the board makes
([ADR 0022](../decisions/0022-every-offered-provider-runs-every-operation.md), AGENTS.md "No provider gaps"). The
proof is built from what the board really asks:

- **Request shapes.** `REQUEST_SHAPES` (`packages/contracts/src/requestShapes.ts`) lists every request, by id, with its
  operation and shape (`RunShape`: access, isolated, untrusted text, output schema, run tools, tools of its own). A
  custom automation's runs come with and without the user's own tools (`USER_TOOL` stands for them), and
  `customAgentShape` picks one. The operations that never run headless (`launch`, `reviewer`) are in `NOT_HEADLESS`.
- **Call sites name theirs.** Every `runner.start` passes `shape`, which the runner checks the request against
  (`requestShapeMismatch`); Ask, issue import, project checklists and the board reviewer resolve with
  `requestNeeds(id)` and build their input from `requestLockdown(id)`. The lint rule `repo/request-shape`
  (`scripts/lint/plugin.ts`) fails for a call that doesn't, naming the rule.
- **The test.** `packages/contracts/src/requestShapes.test.ts` resolves every shape on each offered provider alone
  (`resolveOperationModel` with only that provider added). A pair that can't run fails with the reason and the rule.
  It also fails for an operation with no shape that isn't in `NOT_HEADLESS`.
- **An operation's own needs** aren't written down: `operationNeeds(op)` is what every one of its requests needs.

### Writing an automation

One file under `apps/server/src/sail/automations/`, added to `AUTOMATIONS` in its `index.ts`, wrapped in
`defineAutomation`:

- `key`: stored in settings and runs, so never renamed. Start planned tasks uses `SAIL_START_PLANNED`.
- `needsAgent`: whether the action starts an agent, and so counts against the cap. `background` marks a slow
  action that isn't an agent run (a custom automation's shell command or script): the engine doesn't wait for it before the next
  candidate. Agent actions always go on in the background.
- `epicScope` (optional, default true): false when no candidate is ever a task in an epic, so an epic can't switch it.
- `group`: the heading Settings → Automations lists it under (`ship`, `prs` or `upkeep`; unset is `yours`, as for a
  custom automation).
- `schema`, `fields`, `defaults`: the config, parsed with zod over the defaults; `fields` describe the form the
  UI renders (boolean, number, text, time, select, skill; a skill field's `builtinLabel` renames its built-in entry,
  and a text field's `multiline` makes it a text area). A field's `tier` is `essential` for what most people set,
  shown with the automation; anything else (and unset) sits under its closed Advanced section. Runner, model,
  timeout and T3 access are always advanced, and the detail pane shows them as two lines rather than a row each, the
  same for every automation (see [Advanced overrides](#advanced-overrides)). A field's `help` is one short line and
  `info` the rest, behind an info button by its label; `inRowOf` draws a field's control in another field's row (Fix
  PRs' threshold beside Sail's review) instead of a row of its own. Add the automation's sentence to
  `automationSentence` too.
- `check(ctx)`: reads the board and returns candidates, only for `ctx.projects` (and the board when `ctx.board`
  is set). It must be cheap: it runs every pass.
- `act(candidate, ctx)`: does the work, with `ctx.actor` as the actor of any change, and returns the outcome.
  Agent work goes through `ctx.runner.start` (see [Runners](#runners)); `ctx.update` records runner details while
  it runs. Return `needsAttention: true` for a failure the user should see.

An automation must never close or delete tasks, force-push or push to the default branch. Its merges are Merge ready
PRs': into an epic's branch through `ctx.gitHosts.mergeIntoEpicBranch`, and into a task's target branch or the default branch only through
`ctx.gitHosts.mergeAutoMergeTask`, which is `merge_task_pr`'s own `mergeTaskPr` (the auto-merge flag and the gate are
checked there). No agent an automation starts merges: Orchestrate is denied `merge_task_pr`.

### The UI

How Sail looks on the board (the lane pill, the epic button, the header pause button, the card badge and the
task panel's [Sail section](board-layout.md#the-sail-section)) is in [board-layout.md](board-layout.md#sail-on-the-board). The settings are in
`components/sail/`:

**Settings → Automations** and **Agent controls** are Sail's pages:

- **Automations** (`/settings/automations`, section `sail.automations`, `SailAutomations` in `SailPage.tsx`):
  - **The status strip**: Running, Paused or Nothing is on; today's agent runs and spend (`overview.today`,
    `todaySummary`) and the limits in one line (`limitsSummary`, both in `packages/contracts/src/sail/sailSentence.ts`);
    **Runs** (`sail.runs`), **Pause Sail** (`sail.automations.pause-sail`) and a link to Agent controls.
  - **Needs you** (`sail.automations.needs-you`, `NeedsYouCard`, hidden when empty) is folded to one line with a count and what
    there is (`needsYouLine`), and stays as the user left it in this browser (`useNeedsYouFold`); a link to it opens it. From `overview.needsYou` (`SailNeed`,
    built by the service's `overview()`): failed runs whose flag still stands on their task (one per task, the latest;
    **Retry** when `canRetryRun`, **Dismiss**), other people's PRs Review PRs found clean that only the user can
    approve (kind `pr_approval`, oldest first, **Open PR**), automations and changes agents proposed (kind
    `automation_request`, **Review** opens its review page, **Dismiss** a change, **Delete** a new one), and automations that can't run as set up, their `blocked` or `needs` (**Fix** picks the built-in, or opens a
    custom one's editor).
  - **The list and detail** (`AutomationsSplit`), the Providers page's `SplitCard`. Every automation is listed once,
    under its `group` heading (`AUTOMATION_GROUPS`: Ship work, Pull requests, Upkeep, then Yours for custom
    automations, which have no group of their own). A row has an icon, the name with the row's full width (no marker
    beside it: the switch says On or Off), a subline (`rowSubline`, from each project's scope and `overview.lastRuns`),
    and its switch for all projects, those of every board (the row of the board scope), which goes straight to On; that switch
    and the detail header's (`useBoardMode`) turn it on as Everywhere, so the rows
    Only in… left go too and a later off is off everywhere (while it is already on or in Preview, only that row changes). The subline says where it is on and how its last
    run went ("every project · ✓ 2m"), led by what the switch can't show, as a coloured word: **Paused** (amber) "in
    storefront", **Preview** (amber, as its switch is: a click on that switches it off), **Last run failed** (red) "· 3m ago". A project's own setting beats it,
    so off for all projects with some set On themselves it does run there: the switch is then **mixed** (`switchState`, a
    centred thumb on a tinted track) and the subline reads "On in 5 projects". Switching off a mixed automation, or one
    that is on while projects or epics set their own On (`whereOwnOn`), asks first (`SwitchOffDialog`): **Off
    everywhere** (`whereOffEverywhere`: the row for all projects and every own On or Preview back to Inherit; rows set Off
    stay) or, when it is on for all projects, **Keep theirs on**, which switches off only the rest; a plain one saves
    `inherit` in the row for all projects.
    The other boards' projects and epics that have it on by their own switch (`overview.elsewhere`, from each running
    board's `ownOn`) are named too: "On in projects of Personal", after **Preview** as well, since it runs for real
    there (`liveElsewhereText`). When what a board answers changes, by a switch or because its project or epic was
    archived, deleted, brought back or moved, the others get `sail.changed` (`tellOwnSwitches`, `services/shared.ts`); a
    board renamed, archived or restored is `boards.changed`, which refetches the overview too.
    Nothing here switches those off, so the switch stays off rather than mixed, and both questions say that it stays on
    there (`staysOnText`), asked even when that is all there is to say. An automation off for all projects, in each one
    and on every other board is dimmed, as a switched-off provider is; its switch stays.
    **+ Add automation** opens [the Add gallery](#the-add-gallery), and **Ask an agent** beside it is
    [the hand-off](#ask-an-agent). `?automation=<key>` picks a row; with none, the first is shown.
  - **The detail**: a header with the status line (`statusLine`, "Preview · …" in Preview, "On in 5 projects · Off for
    the rest" when mixed, agreeing with the list switch) and its switch,
    plus **Export** and **Delete** for a custom automation; in Preview, a notice with how often it would have run this
    week (`previewHint`), **See them** (its run history) and **Turn on**; **What it does**, one sentence read from its
    effective config (`automationSentence`; a custom automation's from its trigger and action) with **All runs**, and
    the **Mode · for all projects** row, Off · Preview · On, saying what the mode does (`modeDescription`; with a check
    script, that it still runs for real; on a server with several boards, once it does real work, that it is for the projects of every board; in
    Preview, where another board's projects have it On; when mixed, "**Off, except where a project sets its own.** On in
    5 projects." (a project only in Preview is named as Preview) with a **Turn off everywhere** link, **Turn off on this
    board** when another board's projects have it on too); **Where it runs** (`WhereItRuns`), the shared `ProjectTable`: a Stacked header row, **All projects**, over one row
    per project. All projects is the board scope, every board's, and each project row an override, written only where it
    differs from that (a dot marks one; when the table is collapsed, "N differ" counts them). The rows are the project's
    effective state. The header shows what they add up to, so on, off or the middle position (`columnState`, the
    list's tint): a click on on or middle switches the column off (`whereOffEverywhere`, which also clears epics set
    On), a click on off turns it on for every project (`whereOnEverywhere`), and when
    that would drop switches a person set, or leave the automation on in another board's projects (`staysOn`), it asks
    first (`headerLoss`, `HeaderClearDialog`). "New projects: on." under
    the table says what the stored value for all projects gives, which a mixed header can't. Epics are not in the table: they
    stay in the board's epic popover, and an epic's own setting still beats its project's. Past `PROJECT_CHIPS_MAX`,
    8 projects, a search box shows above the rows; about ten rows fit before they scroll, with the header outside the
    scroll area and both reserving the same scrollbar gutter so the columns stay in line. Clicking a project row
    expands it, with one labelled **Preview** switch (`whereProjectPreview`, nothing stored when the project matches
    the board); in Preview the row's switches turn amber and it shows a badge. An automation with `needsRepo` (Start
    planned tasks, Review PRs, Fix PRs, Merge ready PRs) leaves out the General project, which the board names with
    `generalProjectId` on its snapshot. Only the table leaves it out: no row's switch can reach it, and a header click clears General's own setting along with the rest. It reads `useSailModes` and the board's projects and
    unarchived epics (epics only for an automation with `epicScope`), writes through `useApplyWhere` (one PUT per write,
    shown at once, and as it was again when refused), and a blocked automation can't be switched on or into Preview from it: anything that would is disabled and shows why;
    **Settings**, the fields whose `tier` is `essential`; and **Advanced**, closed, with every other field.
    Its heading says how many differ from their default ("Agent, Fix skill · 2 changed", `advancedChangedCount`). A
    field without a tier is advanced. Every row has one short description line, the rest behind an info button
    (`shared/InfoHover.tsx`), as docs/reference/style.md asks. A custom automation's trigger and action are edited in its editor (**Edit**,
    `/settings/automations/custom/<id>`).
  - **Turn on all…** (`TurnOnBar`, above the list) says how many are on and in Preview and opens
    [the window](#turning-several-on); with nothing on at any scope (`isOffEverywhere` for every row), `TurnOnFirst` offers the
    two sets in its place.
  - At phone width the card shows one side at a time: the list, then the detail with an **All automations** link back.

#### Advanced overrides

Every automation's Advanced section uses one pattern (`ModelLine`, `AgentDefaultsLine` and `AutomationField` in
`AutomationsSplit.tsx` and `AutomationRows.tsx`, with the helpers in `automationList.logic.ts`):

- **Closed**: one short line on where the value comes from, a "Now: …" status and **Override** on the right. Runner, timeout and T3
  access come from Agent controls' [agent defaults](#agent-defaults), a custom automation's model from the task or the Light
  tier. A built-in automation's model is a row of its own under **Settings** (`OwnModelRow`), saved as the board's model for
  that [operation](#models).
- **A field's reset** (`SettingResetButton`, ↶) shows by its label only while the value differs from its default
  (`fieldChanged`; the default is `fieldDefault`: the board's agent default for those three keys, Inherit for the model,
  else the automation's own), and resets that field alone. Its tooltip names the default ("Reset to 60 min",
  `fieldValueText`). Setting the default back by hand saves no key, so the ↶ hides and it follows the default again.
  Resetting one keeps the group open.
- **The group** ("Runner, timeout and T3 access") says "N set here, the rest from Agent controls" while
  overriding, and its control becomes **↶ Reset**, which clears all three and closes it: also the way out when nothing
  changed. Its field rows are tinted rather than indented, since an indent would push a row in the narrow detail pane
  under its container breakpoint and stack its control.
- **The model** is one row, so its ↶ shows the whole time it is overridden; that is its way back to the one-line row.
- Controls follow docs/reference/style.md: one right edge, numbers in `UnitInput`, selects at `SETTINGS_TEXT_WIDTH`, the
  model picker at `SETTINGS_PICKER_WIDTH`.

The **Merge ready PRs** detail (`MergeTargets.tsx`) follows the same rule: what an integration branch is sits behind the
**Merges into** heading's info button (`DetailSection`'s `info`), each target is one line with one fact from the board
(`epicsStatus`, `flaggedStatus`), and Ready means is one line with the full definition behind its info button.

#### The Add gallery

`AddAutomationDialog` (`components/sail/`), opened by **+ Add automation**, is one place to start anything:

- **Quickest: ask your agent**, with the [Ask an agent](#ask-an-agent) menu.
- **Recipes** (`AUTOMATION_RECIPES`, `automationExamples.ts`): ready-made custom automations as bundles. A card opens the
  import page with `?recipe=<id>`, where the bundle is read like a shared file and saves in Preview. They are plain
  custom automations; nothing marks one as a recipe afterwards. A recurring-task rule is not a recipe: it needs a
  project.
- **Import a file** (the import page) and **Start from scratch** (the editor, `/settings/automations/custom/new`).

Built-ins that are switched off stay in the main list, dimmed, so the gallery doesn't repeat them.

#### Turning several on

`TurnOnWindow` (`components/sail/TurnOn.tsx`) lists every automation that isn't On for all projects, those in Preview included
(`notLive`), under the list's groups. One that is `blocked` says why and can't be ticked. **Everything**, **Hands-off** and
**Assist** tick a set at once (`pickedKeys`); the two sets are `AUTOMATION_SETS` in
`packages/contracts/src/sail/automationSets.ts`. A set is only what gets ticked: nothing stores it, and Merge ready PRs' Into
main setting, like every other config, is left as it is.

**Turn on N** and **Start in Preview instead** write the ticked ones' modes (`turnOnWrites`, pure and tested): On goes over
Preview, for all projects and for a project or epic in Preview by itself; what a project switched off stays off; and Preview
takes nothing that is live back to Preview. `useTurnOnAutomations` sends the writes one after another through each scope's `PUT`,
since the server has no batch; a refused write is reported in one toast and doesn't stop the others. The
[setup guide](setup-guide.md#the-steps)'s Sail step offers the two sets over the same writes (`useTurnOn`).

#### Ask an agent

There is no chat box. `AskAgentMenu` (`handoff/HandoffActions.tsx`) hands a prompt to the user's own agent as **Copy
prompt**: a thread starts in a machine's T3 Code for a task that runs there, and these prompts have none. It sits
beside **Add automation** (`createAutomationPrompt`), as **Ask an agent to change this** in each automation's detail
header (`changeAutomationPrompt`) and as **Ask an agent to fix** on a failed run in Needs you and the Runs window
(`fixRunPrompt`), all in `packages/contracts/src/sail/automationPrompts.ts`.

The prompts name the `aboard-automations` skill and `draft_automation`. A custom automation's prompt carries its id and
definition (as a shared-file bundle, cut at 6,000 characters), and the agent drafts a replacement for the user to
review; a built-in's tells the agent it can't change settings and should say which to change. A fix prompt carries the
run's summary, error, exit code and the last lines of its output, and `retry_sail_run` when the run was on a
task. They all say what the agent writes isn't active until the user says yes to it on the board. A session in a CLI harness isn't offered: those
launchers are task- and planning-specific.

- **Agent controls** (`/settings/agent-controls`, `SailLimits`): **Agents at once on each machine** (`maxConcurrent`), with a
  line naming a machine that has its own number (`ownNumberText`), **Where agents run**, and **Advanced**, closed, with the
  **Time limit** and **T3 Code access** ([agent defaults](#agent-defaults)). A number that is out of range is put back with a
  toast.

Links from before the feature was called Sail (`/settings/autopilot`, `#autopilot.…`) don't redirect
([ADR 0024](../decisions/0024-sail-fleet-logbook.md)). 

The fields are a form generated from the automation's `fields`: a switch, number, text, 24-hour time or select per
field, and for `skill` the review skill picker (built-in skill plus skills found on disk; a skill is stored as a
`ReviewSkillRef`, and an unset one is the built-in skill, labelled with the field's `builtinLabel` when it has one,
such as Dream's own skill). The board's fields are edited in the detail, as above; where an automation runs in
each project is its **Where it runs** table. A project has no form for its own config: a value already stored for a
project still applies over the board's, so the detail lists such projects under **Projects' own settings**
(`ProjectsOwnSettings`), each with **Clear own settings** (it saves the scope's config as empty, which the
server turns into removing the row when the mode is Inherit); nothing in the UI sets one. The lane and epic popovers are the widget's compact form (`WhereRow`, see
[board-layout.md](board-layout.md#sail-on-the-board)). Config set at a scope is sent whole (the server replaces
it), so editing one key sends the scope's other keys with it; the reset button beside a field's title (shown only
while the key is set at that scope) removes the key so it inherits.

- Saves reach the server one at a time per scope, each built from the latest saved config when it runs, so two quick
  edits can't undo each other. The server's reply goes straight into the query cache, and `sail.changed`
  (which every settings change also publishes) refetches the scopes, so another window's edit shows up too. The
  forms wait for the real entries to load before they can be edited.

## Decisions

- **The review watchdog stays separate.** It is part of local review, on whenever local review is, and must not
  wait for a Sail switch or count against Sail's cap. See the ADR.
- **Attention is derived, not cleared.** Comparing a flagged run with the task's status change and later runs
  needs no hook in the task service, and can't be left stale by a move made any other way.
- **Held candidates aren't recorded.** A queue of held runs would need its own ordering and expiry; checking
  again next pass gives the same result with nothing stored.
- **Engine settings are one key.** They are always read and validated together; pause is its own key because
  it is a switch, not configuration.
- **The board picks the headless session id** (`--session-id`) rather than reading it from the result. That
  way the session is linked while the agent works, and survives a timeout that leaves no result.
- **Headless worktrees live under the data dir**, never in the project's folder. They can't show up in the
  user's checkout or its `git status`, and cleanup can't touch anything Sail didn't make.
- **Self-made events are ignored by a depth counter** around the engine's synchronous writes, including the
  synchronous part of an action. Changes an action makes after an `await` do start a pass, which dedupe keys
  make harmless.

## Alternatives considered

| Option                                                                    | Why not chosen                                                                           |
| ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Headless runs in the project's own checkout                               | Would switch the user's branch and mix the agent's edits with theirs                     |
| `--permission-mode bypassPermissions` for headless runs                   | Allows tools nobody listed; acceptEdits with an explicit list says what the agent may do |
| A long-running agent watching the board                                   | Costs tokens while nothing happens, and its choices can't be tested or reasoned about    |
| Clearing `needs_attention` on task moves                                  | Needs a hook in every path that changes status; deriving it can't go stale               |
| Recording held candidates as queued runs                                  | Needs queue ordering and expiry; re-checking each pass is simpler                        |
| Filling task values into a custom shell command                           | A title with quotes or `;` would change what runs; environment variables can't           |
| Acting on everything that matches when a custom automation is switched on | A "moves into Review" automation would fire for every card already there                 |

## Code map

| File                                                                                                                                    | What it does                                                                                                                                                                                             |
| --------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/contracts/src/sail/sail.ts`                                                                                                        | Modes, scopes, runs, engine settings, field descriptors, `resolveSail`                                                                                                                   |
| `apps/server/src/db/migrations/010_autopilot.sql`                                                                                       | `sail_settings`, `sail_runs`, the scope clean-up triggers                                                                                                                                                |
| `apps/server/src/db/migrations/013_task_autopilot.sql`                                                                                  | `tasks.sail`, the per-task flag                                                                                                                                                                          |
| `apps/server/src/db/migrations/016_autopilot_recurring.sql`                                                                             | `sail_recurring`, the recurring-task rules                                                                                                                                                               |
| `apps/server/src/db/migrations/021_autopilot_custom.sql`                                                                                | `sail_custom`, and the runs' `detail` and `exit_code`                                                                                                                                                    |
| `apps/server/src/mcp/format.ts`                                                                                                         | `sailFlagHint`, the planning-time nudge to flag a task                                                                                                                                                   |
| `apps/server/src/db/repos/sailSettings.ts`, `sailRuns.ts`                                                                               | Their SQL, and `attentionFor`                                                                                                                                                                            |
| `apps/server/src/db/migrations/057_machine_autopilot.sql`                                                                               | A run's machine, a machine's own limits, a scheduled automation's machine pin                                                                                                                            |
| `apps/server/src/db/migrations/069_sail_fleet_logbook.sql`                                                                              | The names the tables above have now: the files before it say `autopilot_*`                                                                                                                               |
| `apps/server/src/sail/placement.ts`                                                                                                     | Which candidates the server acts on and which machine each run goes to (`cloudPlacement`); a runner's engine acts on none (`runnerPlacement`)                                                            |
| `apps/web/src/components/sail/fleet.logic.ts`                                                                                           | Pause Sail not yet delivered                                                                                                                                                                             |
| `apps/server/src/services/sail.ts`                                                                                                      | Settings, pause, scopes, the run lifecycle and restart recovery                                                                                                                                          |
| `apps/server/src/sail/types.ts`                                                                                                         | `Automation`, `Candidate`, `Runner`, `RunnerRequest`                                                                                                                                                     |
| `apps/server/src/sail/actions.ts`                                                                                                        | The T3, nudge and headless runners and the runner choice                                                                                                                                                 |
| `apps/server/src/sail/runnerOptions.ts`                                                                                                 | The runner options every agent automation shares                                                                                                                                                         |
| `apps/server/src/sail/worktrees.ts`, `cleanup.ts`                                                                                       | Headless runs' worktrees and their removal                                                                                                                                                               |
| `apps/server/src/sail/pushGuard.ts`                                                                                                     | The push guard of a worktree and of a run with no task: the config and folder guards, the probe that picks one, the hash check                                                                           |
| `apps/server/src/sail/pushCheck.ts`                                                                                                     | The push check after a run: the clone's reflog, pushes to the default branch and rewrites of the run's branch                                                                                            |
| `apps/server/src/sail/repoGate.ts`                                                                                                      | One `git fetch` per repository at a time for what Sail starts, and the retry on a locked ref                                                                                                              |
| `apps/server/src/integrations/agents/headlessAgent.ts`                                                                                         | `claude -p` arguments for agent runs, the push deny rules, the outcome, `HeadlessDriver` and `DriverRunJob`                                                                                              |
| `apps/server/src/integrations/agents/headlessDrivers.ts`                                                                                       | The Codex, Copilot CLI and Antigravity drivers, capabilities and the fallback to Claude Code                                                                                                             |
| `apps/server/src/integrations/acp/`                                                                                                     | The ACP client (`client.ts`), the conversation driver (`driver.ts`) and Antigravity's profile and hook (`antigravity.ts`)                                                                                |
| `apps/server/src/integrations/agents/runPolicy.ts`                                                                                             | The permission policy a conversation driver answers each tool call by                                                                                                                                    |
| `apps/server/src/mcp/workspaceTools.ts`, `mcp/resultTool.ts`                                                                            | The workspace slice (folder tools) and the result slice (`submit_result`)                                                                                                                                |
| `apps/server/src/integrations/agents/headlessExecutor.ts`                                                                                      | The single headless executor seam: runs argv or `run()` drivers, mints and revokes run tools, carries `readDirs`, runs a no-tools request read-only in an empty folder on a CLI that can't run with none |
| `packages/contracts/src/requestShapes.ts`                                                                                               | Every request the board makes (`REQUEST_SHAPES`), what each operation needs, and the proof test beside it                                                                                                         |
| `apps/server/src/integrations/agents/headlessDrivers.conformance.test.ts`                                                                      | Parameterised outcome-level conformance suite run against fake CLIs for every registered driver                                                                                                          |
| `apps/server/src/mcp/runTokens.ts`, `mcp/runTools.ts`                                                                                   | Run tools: the tokens, `/mcp/run` and the tool sets                                                                                                                                                      |
| `apps/server/src/integrations/git/gitHost.ts`, `githubReads.ts`, `githubCompare.ts`                                                                             | `GitHost`, the paging helpers, and GitHub's reads                                                                                                                                                        |
| `apps/server/src/integrations/git/gitHosts.ts`                                                                                              | The `GitHosts` registry and `gitHostActions`, what `ctx.gitHosts` is                                                                                                                                     |
| `apps/server/src/sail/engine.ts`                                                                                                        | The pass, the event and tick wiring                                                                                                                                                                      |
| `apps/server/src/sail/limits.ts`                                                                                                        | `agentsFull` and `machineAgentsFull`: whether the most agents allowed at once are running                                                                                                         |
| `apps/server/src/sail/automations/index.ts`                                                                                             | The catalogue                                                                                                                                                                                            |
| `apps/server/src/db/migrations/022_autopilot_run_output.sql`                                                                            | `sail_runs.output_json`, an action's structured result                                                                                                                                                   |
| `apps/server/src/sail/automations/autoArchive.ts`                                                                                       | Auto-archive Done                                                                                                                                                                                        |
| `apps/server/src/sail/automations/startPlanned.ts`                                                                                      | Start planned tasks                                                                                                                                                                                      |
| `apps/server/src/sail/automations/orchestrate.ts`                                                                                       | Orchestrate: the schedule, Run now, its state, the tools it gets and `orchestratePrompt`                                                                                                                 |
| `apps/server/src/sail/automations/taskSessions.ts`                                                                                      | Task sessions: the requests' candidates, the session's prompt and workspace                                                                                                                              |
| `apps/server/src/services/taskSessions.ts`, `db/repos/taskSessionRequests.ts`                                                           | `start_task_session`'s requests and `sessionRefusal`                                                                                                                                                     |
| `apps/server/src/commands/actions/taskWork.ts`, `automations.ts`                                                                         | `retry_sail_run`; `draft_automation`                                                                                                                                                                     |
| `apps/server/src/sail/reminders.ts`                                                                                                     | The quiet-task, waiting-thread and unblocked reminders (`sendReminders`)                                                                                                                                 |
| `apps/server/src/sail/automations/reviewPrs.ts`                                                                                         | Review PRs: the trigger, the prompt, the verdict and the hand-off, keeping a verdict across a base merge (`judgeBaseMerge`), a run per reviewer, the hand-off run and the thread message                 |
| `apps/server/src/sail/prReviewers.ts`                                                                                                   | A task's Review PRs reviewers and their verdicts at a head, read where the task is, for Review PRs, Fix PRs and the merge gate                                                                           |
| `apps/server/src/sail/headMove.ts`                                                                                                      | `classifyHeadMove`: whether a PR's head moved only by merging its base in, and whether git made those merges on its own                                                                                  |
| `apps/server/src/fleet/runner/baseMergeOperation.ts`                                                                              | `pr.base-merge-check` on the machine: how the head moved, and the checklist and verify step at the merged head in a throwaway worktree                                                                     |
| `apps/server/src/fleet/cortex/baseMergeChecks.ts`                                                                                 | Sending `pr.base-merge-check` from Cortex to a machine with the checkout, and keeping its answer a while                                                                                                   |
| `apps/server/src/sail/automations/repoPrs.ts`, `repoPrAssess.ts`                                                                        | Review PRs' other people's PRs: settings, the poll, which PRs and their mode and gate, the prompt, posting and hand-offs                                                                                 |
| `apps/server/src/integrations/git/githubRepoPrs.ts`                                                                                         | GitHub's reads and writes for other people's PRs: the open PRs, one PR in full, `unchangedSince`, comments                                                                                               |
| `packages/contracts/src/reviews/repoPrReview.ts`                                                                                                | The other-people's-PR verdict, run output, markers, `/sail` commands and sensitive paths                                                                                                                 |
| `apps/server/src/sail/automations/fixPrs.ts`                                                                                            | Fix PRs: the triggers, batching, the limits and the fix prompt                                                                                                                                           |
| `apps/server/src/sail/automations/mergeEpicPrs.ts`                                                                                      | Merge ready PRs: Into epic branches (the merge, the epic's draft PR and `epicPrBody`) and the dispatch to Into main                                                                                      |
| `apps/server/src/sail/automations/mergeIntoMain.ts`                                                                                     | Merge ready PRs' flagged tasks, into a target branch or main: candidates one per repository, the hold notice and the merge through `mergeAutoMergeTask`                                                                                    |
| `apps/server/src/sail/automations/whyNotMerging.ts` | Why a task's PR isn't merging, for its detail |
| `apps/server/src/sail/automations/whyNotStarting.ts`, `sail/liveAgent.ts` | Why Start planned isn't starting a flagged task; which agent may still be at work on it |
| `apps/server/src/sail/epicBranch.ts`                                                                                                    | `ensureEpicBranch`: making an epic's integration branch on origin                                                                                                                                        |
| `packages/contracts/src/sail/runThreads.ts`                                                                                                  | `t3RunWorking`: whether a T3 thread a run handed work to is still working on it, for Fix PRs and the PR row; `agentTakesPlace`: whether it takes a slot                                                                               |
| `apps/server/src/sail/threads.ts`                                                                                                       | `threadSeen`: whether the live poll has seen a thread lately                                                                                                                                             |
| `packages/contracts/src/reviews/prReview.ts`                                                                                                    | The review verdict, `PrReviewRunOutput`, `currentPrReview`, the threshold rules, the header; reviewer slots, `resolvePrReviewers`, `prReviewsAtHead` and the combined verdict                            |
| `apps/server/src/integrations/git/githubHost.ts`                                                                                            | GitHub's `postReview` (the comment review, with its head check and inline fallback), `ensurePr`, `setPrBody`, review threads and `agentHints` (the fix prompt's `gh` commands)                           |
| `apps/server/src/integrations/git/prMerge.ts`                                                                                               | `mergeIntoEpicBranch`, `checkSailMergeTarget`, `epicMergeMethods`                                                                                                                                        |
| `apps/server/src/sail/automations/recurring.ts`, `services/recurring.ts`                                                                | Recurring tasks: the automation, and the rules' service                                                                                                                                                  |
| `packages/contracts/src/sail/recurring.ts`                                                                                                   | Rule and schedule schemas, `nextDue`, `latestDue`                                                                                                                                                        |
| `packages/contracts/src/sail/customAutomations.ts`                                                                                           | Custom triggers, filters and actions, placeholders, the shell environment, the definition check                                                                                                          |
| `apps/server/src/sail/custom.ts`, `services/customAutomations.ts`                                                                       | Custom automations as catalogue entries, and their service                                                                                                                                               |
| `apps/server/src/integrations/shellCommand.ts`, `scriptRunner.ts`, `captureProcess.ts`                                                  | Running a shell or script action, and the spawn they share                                                                                                                                               |
| `packages/contracts/src/sail/automationSets.ts` | The sets of automations the Turn on window ticks at once |
| `packages/contracts/src/sail/automationPrompts.ts`                                                                                           | The Ask an agent prompts: create, change this, fix this run                                                                                                                                              |
| `apps/web/src/components/sail/AddAutomationDialog.tsx`, `AskAgentButtons.tsx` | The Add gallery, and the change and fix menus |
| `apps/web/src/components/sail/TurnOn.tsx`, `turnOn.logic.ts`, `NeedsYouCard.tsx`, `RunsWindow.tsx` | Turning several on, the folded Needs you, and the run history's window |
| `packages/contracts/src/sail/automationSdk.ts`                                                                                               | What a script can read, and the snippets the editor's panel shows                                                                                                                                        |
| `apps/server/src/integrations/git/gitRemote.ts`                                                                                             | `remoteRepo`, `repoWebUrl` and the cached repository URL per folder                                                                                                                                      |
| `apps/server/src/db/variablesToInputs.ts`, `db/migrations/112_no_budgets_or_quiet_hours.sql` | Turning variables into inputs, and what goes with the budgets, caps, quiet hours and Preview everything |
| `apps/web/src/components/sail/SdkStatusBar.tsx`, `InsertChips.tsx` | The insert chips and the status line |
| `apps/web/src/components/sail/CustomAutomation*.tsx`                                                                                    | The custom automation editor and import page                                                                                                                                                             |
| `apps/web/src/components/sail/ScriptField.tsx`, `ScriptEditor*.tsx`, `scripts.logic.ts`                                                 | The script editor (CodeMirror, lazy), language notes, starters, the test run panel                                                                                                                       |
| `apps/server/src/services/testScript.ts`                                                                                                | Running a draft script once for the editor's test run                                                                                                                                                    |
| `packages/contracts/src/sail/automationBundle.ts`, `automationExamples.ts`                                                                   | The shareable file (version 2 with a script), and the recipes                                                                                                                                            |
| `packages/contracts/src/sail/automationDrafts.ts`, `apps/server/src/services/automationRequests.ts`                                          | Agents' drafts: the input, the check, the caps, and saving them switched off until the owner's yes                                                                                                       |
| `apps/web/src/components/recurring/`                                                                                                    | The rule rows in Settings → Automations (with their project picker), editor and examples                                                                                                                        |
| `apps/server/src/http/routes/sail.ts`                                                                                                   | The REST routes                                                                                                                                                                                          |
| `packages/contracts/src/sail/sailRunHistory.ts`                                                                                              | The run history's filter, query and page, and the delete's input, result and kept reasons                                                                                                                |
| `apps/server/src/db/migrations/034_autopilot_runs_automation_index.sql`                                                                 | The index the history page's filter and paging read                                                                                                                                                      |
| `apps/web/src/components/sail/RunHistory.tsx`, `RunHistoryRow.tsx`, `runHistory.logic.ts`                                               | The run history page, a run's row, and the URL-to-filter logic                                                                                                                                           |
| `apps/web/src/components/sail/SailPage.tsx`                                                                                             | Settings → Automations's tabs, the status strip and Needs you                                                                                                                                                   |
| `apps/web/src/components/sail/AutomationsSplit.tsx`, `automationList.logic.ts`                                                          | The list and detail: groups, rows, dimming, the Advanced section, its override pattern and change count                                                                                                  |
| `apps/web/src/components/sail/SailSettingsSection.tsx`                                                                                  | The Agent controls page, and a project's read-only Sail list                                                                                                                                             |
| `packages/contracts/src/sail/sailSentence.ts`                                                                                                | `automationSentence`, `limitsSummary`, `todaySummary`                                                                                                                                                    |
| `apps/web/src/state/sailRunHistory.ts`                                                                                                  | The history's infinite query, the delete preview and the delete                                                                                                                                          |
| `apps/web/src/components/sail/`                                                                                                         | The pill, epic button, their shared popover (`ScopePopover`), badge, panel section and settings (`sail.logic.ts` holds the tested logic, `activity.logic.ts` the words for what Sail is doing)           |

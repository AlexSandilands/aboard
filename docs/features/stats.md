# Stats

Board tasks: #64 (the API), #190 (the page), #191 (commits), #192 (flow and PR flow) and #197 (Back, spacing and the one-week view), epic #189; #263 (the model comparison) and #264 (its Models section), epic #261.

Weekly trends over the board's history: how much work is created and finished, how long it takes, how often
reviews loop, how many PRs merge, what Autopilot and agent sessions do, and where agents got stuck. The server computes them from data
it already keeps, and from git for commits; nothing is recorded for the purpose. The API is `GET /api/stats`; there is no MCP tool. The page that charts it is `/stats` ([The page](#the-page)).

## How it works

`GET /api/stats?weeks=&projectIds=` (`apps/server/src/http/routes/system.ts`) calls `services.stats.weekly`
(`apps/server/src/services/stats.ts`). `weeks` is 1, 4, 12 (the default) or 52, and anything else is a 400. One week is the exception to "by week": it is
charted **by day** ([One week, by day](#one-week-by-day)).
`projectIds` (comma-separated) limits every series to those projects (404 when any of them doesn't exist); `projectId` is
the same for one project. Without either the whole board counts. The stats page's project picker is a multi-select, and
opening or leaving the page carries the board's project scope both ways.

The response (`StatsResponse` in `packages/contracts/src/stats.ts`) holds:

- `buckets`: the calendar weeks of the period, oldest first, each `{ start, end }` as instants. A week starts
  on **Monday at 00:00 in the server's local time**; the last bucket is the current week, so it is partial.
- `bucket`: what a bucket spans, `"week"` or `"day"` (when `weeks` is 1). The rest of this doc says "week" for
  either; the client words labels from this field.
- `series`: a **map by name** to `{ unit, values, total, previousTotal }`. `values` has one entry per bucket.
  `total` covers the whole period and `previousTotal` the period of equal length just before it
  (`previousFrom` to `from`), for "up or down on last time".
- `breakdowns`: a **map by name** to `{ unit, items }`, the period split by a category rather than by week
  ([Breakdowns](#breakdowns)).
- `models`: the tasks finished in the period compared by the model that built them ([Model comparison](#model-comparison)).
- `from`, `to`, `previousFrom`, `projects` (`{ id, title }` for each project asked for, in the order asked; empty for the whole board), `weeks`.
- `machines`: where the period's work ran, a row per machine ([Machines](#machines)); empty when no machine is set up.
- `notes`: sentences about the numbers, e.g. a project whose commits weren't counted because its folder isn't a git
  repository. Empty when there is nothing to say.
- `prices`: where the cost series' prices came from, `{ source, asOf, status }` (LiteLLM's fetched list or the
  built-in table; [token-usage.md](token-usage.md#cost)), for the Tokens & cost description.

Counts and costs are `0` in a quiet week. Durations and ratios are `null` when nothing in the week had one. A
count's total is the sum, a duration's the median over the period (the mean for the `.average` series), and a
ratio's the mean over the period (not the mean of the weekly means). The one exception is `open_tasks.<status>`, a
level rather than events: its total is where the period ended, and its `previousTotal` where the previous one did.

### Series

Each is attributed to the week of the instant given. Fixed series are always present; the per-automation ones
appear only when that automation ran in the two periods.

| Series                                         | Unit         | What it counts                                                                                                                                                                                                                                                                                                                                 | Source                                     |
| ---------------------------------------------- | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| `tasks_created`                                | count        | Tasks created, epics left out                                                                                                                                                                                                                                                                                                                  | `task_events` `created`                    |
| `tasks_completed`                              | count        | Tasks that reached Done: the last move to Done or close of each task. Epics and closes as `wont_do` or `duplicate` are left out                                                                                                                                                                                                                | `status_changed`, `closed`                 |
| `cycle_time.in_progress_to_done`               | ms, median   | From the first move to In Progress in the last cycle (after any earlier finish, so a reopened task starts again) to finishing; tasks that never went through In Progress have none                                                                                                                                                             | `status_changed`                           |
| `cycle_time.created_to_done`                   | ms, median   | From creation to finishing                                                                                                                                                                                                                                                                                                                     | `tasks.created_at`, finish event           |
| `prs_merged`                                   | count        | PRs, by when the board first saw them merged; a PR linked to two tasks counts once                                                                                                                                                                                                                                                             | `task_links.pr_changes_json` `merged`      |
| `agent_sessions_started`                       | count        | Agent sessions, by when first linked to a task; a session on several tasks, or linked again later, counts where it was first linked, in that task's project                                                                                                                                                                                    | `agent_session` links                      |
| `review_rounds`                                | count        | Local review rounds opened                                                                                                                                                                                                                                                                                                                     | `task_reviews`                             |
| `review_rounds_per_task`                       | ratio, mean  | Local review rounds each finished task had in all (0 when none), taken in the week it finished                                                                                                                                                                                                                                                 | `task_reviews`, finish event               |
| `review_findings.<severity>`                   | count        | Findings raised, for `blocking`, `major`, `minor`, `nit`                                                                                                                                                                                                                                                                                       | `review_findings`                          |
| `autopilot.runs`                               | count        | Real runs, in the week they finished                                                                                                                                                                                                                                                                                                           | `autopilot_runs`                           |
| `autopilot.runs.<automation>.<status>`         | count        | The same, per automation and final status                                                                                                                                                                                                                                                                                                      | `autopilot_runs`                           |
| `autopilot.retries`                            | count        | Runs that followed a failed run of the same automation on the same task, both finished in the two periods; a retry of a failure from before the first week isn't counted                                                                                                                                                                       | `autopilot_runs`                           |
| `autopilot.cost_usd`                           | usd          | `cost_usd` of those runs                                                                                                                                                                                                                                                                                                                       | `autopilot_runs`                           |
| `commits`                                      | count        | Non-merge commits on each project's default branch, by committer time, summed over the projects in scope ([Commits](#commits))                                                                                                                                                                                                                 | `git log` in each project's folder         |
| `time_in_status.<status>.average`, `.median`   | ms           | How long tasks stayed in `backlog`, `planned`, `in_progress` or `review` before moving on, attributed to the week the stay ended. A task still in a status has no finished stay yet. Epics are left out                                                                                                                                        | `status_changed`, `closed`                 |
| `open_tasks.<status>`                          | count, level | Tasks in each of those statuses at the end of each week (at now for the current week). Archived tasks stop counting when they were archived                                                                                                                                                                                                    | `status_changed`, `closed`, `tasks`        |
| `pr_open_to_merged`                            | ms, median   | From the PR link being added to the board to the board seeing the merge, per merged PR, in the week of the merge. A PR linked to two tasks counts once, from its first link                                                                                                                                                                    | `task_links.created_at`, `pr_changes_json` |
| `autopilot.pr_review_rounds_per_pr`            | ratio, mean  | The highest Review PRs round reached on each merged PR (0 when Autopilot never reviewed it), in the week it merged. With [several reviewers](autopilot.md#several-reviewers), each counts its own rounds, so this is the most any one of them took. A PR linked to several tasks sums its links', since Autopilot reviews each link on its own | `autopilot_runs`                           |
| `autopilot.fix_attempts_per_pr`                | ratio, mean  | Fix PRs attempts on each merged PR, conflict-only ones included and skipped ones left out (0 when none), in the week it merged. Runs are matched to the PR by their `fix:pr:<link>:` dedupe key. Only a task's newest 2000 runs are read                                                                                                       | `autopilot_runs`                           |
| `autopilot.gave_up`, `.review_prs`, `.fix_prs` | count        | Times Autopilot gave up on a PR, in the week of the run: a Review PRs verdict that handed off as `gave_up` (`reviewRunGaveUp`: a lone reviewer's review, or the hand-off run of several reviewers, never one of several on its last round), or a Fix PRs run recorded under a `fix:gave_up:` key                                               | `autopilot_runs`                           |
| `friction.steps_blocked`                       | count        | Plan steps whose status changed to blocked; a step blocked twice counts twice                                                                                                                                                                                                                                                                  | `step_updated`                             |
| `friction.steps_skipped`                       | count        | Plan steps whose status changed to skipped                                                                                                                                                                                                                                                                                                     | `step_updated`                             |
| `friction.attention_requests`                  | count        | Times an agent (or anyone) asked for the user's attention on a task, `request_attention`                                                                                                                                                                                                                                                       | `task_events` `attention_requested`        |
| `friction.autopilot_flags`                     | count        | Real Autopilot runs that finished flagging their task as needing attention, in the week they finished; runs a restart cut short are left out, since the board flagged those (they count under `friction.runs_restarted`)                                                                                                                       | `autopilot_runs`                           |
| `friction.stalls.stale`                        | count        | Tasks found quiet for too long (`task_quiet` notices, and the retired Unstick's runs). A task counts once per week and kind, however often it was noticed                                                                                                                                                                                      | `notifications`, `autopilot_runs`          |
| `friction.stalls.waiting`                      | count        | Tasks whose thread or agent session waited on input, from the inbox's `thread_waiting`, `session_waiting` and `thread_waited` notices and the retired Unstick's runs, once per task and week                                                                                                                                                   | `autopilot_runs`, `notifications`          |
| `friction.runs_restarted`                      | count        | Runs cut short by the board restarting (`BOARD_RESTARTED_ERROR`), in the week they were marked failed                                                                                                                                                                                                                                          | `autopilot_runs`                           |

A stall and a restart-cut run are read as `board_activity` reads them: `stallKind` and `wasRestarted` in
`services/activity.ts` are the one definition. Friction isn't failure: a blocked step is often the agent working as
intended, so the page shows these tiles neutrally, like counts of PRs or runs, rather than colouring a rise red.

Series names are stable ids; the labels are the client's to write. A new metric is a new key, so adding one
doesn't change the shape.

### Breakdowns

A breakdown splits the whole period by a category, not by week. Each is `{ unit, items }`, with an item per category
`{ key, total, previousTotal }` (the period and the one before it), largest `total` first. A `null` key is the "none"
category: a task without a label or a tier suggestion. All three are always present, with no items when nothing
falls in them. They share the scope of the series: `projectIds` limits them to those projects.

| Breakdown             | What it counts                                                                                                                                                                                                  | Source                                |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| `completed_by_label`  | Tasks finished (as in `tasks_completed`), by the labels they carry now. A task with several labels counts under each; one with none under `null`                                                                | `task_labels`, finish event           |
| `completed_by_tier`   | The same tasks, by the model tier their plan suggested (`light`, `standard`, `deep`), `null` when none                                                                                                          | `tasks.suggested_tier`, finish event  |
| `sessions_by_harness` | Agent sessions and T3 Code threads, by when first linked, counted once each as `agent_sessions_started` is. The key is the session's harness (`claude-code`, `copilot-cli`) or `t3_thread` for a T3 Code thread | `agent_session` and `t3_thread` links |

Labels and tiers are read as they are now, not as they were when the task finished, since the board keeps no history
of either.

### Commits

The only series read from outside the database. For each project in scope with a folder (`workspaceRoot`; archived
projects too, like every other series), `defaultBranchCommits` (`apps/server/src/integrations/commitLog.ts`) runs
`git log <ref> --no-merges --since=<start of the previous period> --format=%cI` through the same `RunGit` Autopilot's
worktrees use, so the arguments are never a shell string. `<ref>` is `origin/<default branch>` when the checkout has
it, else the local branch; the default branch is found as Autopilot finds it (`defaultBranchOf`: origin's HEAD, else
`main` or `master`). Only what reached the default branch counts, not work on other branches, and a merge commit isn't
counted (the commits it brought are). Commit times are bucketed like every other series.

- Projects that point at one repository (a folder inside it, or a second clone) share its commits: the board-wide sum
  counts each commit hash once.
- A project without a folder is skipped. When it is one of those asked for, a note says so.
- Git failing (no folder on disk, not a repository, no default branch, a timeout) gives that project no commits and a
  note in `notes`, never an error, so the other series still load.
- Times are cached per project, folder and period start for 10 minutes, in memory (a restart clears them); a failed
  read is kept for 30 seconds only, as a timeout or a lock may pass. A new commit can take that long to show, and nothing is fetched for it: `origin/<branch>` is as fresh as the
  last fetch.

### Machines

`machines` is one row for this board (`id` null, named "This board"), then one per machine set up, in the order they
were added, each `{ id, name, tasksFinished, costUsd, autopilotRuns, failedRuns }` for the period shown (not the one
before). It is empty when the board has no machines, and then the page has no Machines section and the rail no entry
for it. It shares the series' scope: `projectIds` limits every column.

- **Tasks finished** are the `tasks_completed` tasks, each under the machine that held it when it finished: the
  task's `handed_over` and `released` events are replayed, by event order, up to its finishing event. A task a machine created logs no hand-over; it starts out held by the machine whose prefix its number carries (`#E7`), or, for a machine removed since, the one it ran on. A task handed
  back before it finished counts on this board. The events name the machine and not its id (backups leave machine ids
  out), so a held task is matched to a machine by name. One known limit follows: a machine renamed since gets
  its earlier tasks in a row under its old name (and two machines with one name share a row). Removing a machine
  first releases each task it holds by force (a `released` event with `forced: true`, actor `user`), so a task
  finished on this board afterwards counts on this board (`integrations/machines/removal.test.ts`).
- **Estimated cost** sums the priced cost of token usage (as `cost_usd.estimated`) by `session_usage.machine_id`, the
  machine that read it; null is this board.
- **Autopilot runs** and **failed runs** are the runs `autopilot.runs` counts, by `autopilot_runs.machine_id`.
- A machine removed since keeps a row while it has work in the period: under its id and the name its runs kept, or,
  for tasks, as `name:<name>`. Usage from a removed machine reads "Removed machine".

The page draws it as one table (`MachinesTable`): fixed column widths, figures and headers right-aligned, and the cost
cell `CostBarCell` (a bar on a full-width track, then the figure in a fixed slot, whole dollars on every row), so the
bars all start at the same x. It narrows rather than scrolls; below 35rem of the card the bar goes and the headers shorten to Tasks, Cost, Runs and Failed, so the machine's name keeps room. `CostBarCell` is
the cost cell for any stats table that compares costs.

## Model comparison

Answers "is a cheaper model actually cheaper once review and rework are counted?". Every task finished in the period
shown (as `tasks_completed` counts it; not the previous period, which has no comparison) gets its **whole** cost, on
every day, split by the phase of its life each usage row went to, and the tasks are grouped by suggested tier and the
model that built them. `models` (`StatsModelComparison`) holds the same tasks grouped two ways, so the client switches
without asking again:

- `byBuild`: one group per (tier, build model).
- `byPlanAndBuild`: one group per (tier, plan model, build model).
- `skipped`: tasks finished in the period with no build phase, which can't say what built them and so aren't grouped.

Groups come in tier order (light, standard, deep, then any other tier, then none), most tasks first. Each
(`ModelComparisonGroup`) has `tasks`, `medianCostUsd` (the median whole-task cost; tasks with no priced usage are
left out of it), `phases` (for each of `plan`, `build`, `review`, `fixes` and `other`: the mean cost per task and each
model's share of that phase's cost), `inProgressToDoneMs` (median, the same cycle as `cycle_time.in_progress_to_done`),
`reviewRoundsPerTask` (local rounds, as `review_rounds_per_task`), `seriousFindingsPerTask` (blocking and major
findings of its local reviews), `sentBackShare` (the share moved from Review back to In Progress at least once before
finishing) and `fixAttemptsPerTask` (Fix PRs attempts on all its PRs, counted as `autopilot.fix_attempts_per_pr`
counts them). Model names are normalised (`normalizeModelName`), so `Claude-Opus-5-5[1m]` and `claude-opus-5-5` group
together. `projectIds` limits it like everything else.

### Phases

The rows are the ones the cost series attribute ([token-usage.md](token-usage.md#attribution)): a session counts once,
under the task that linked it first, a thread folds the sessions behind it, and a run counts under its task. Each row
of a task then goes to one phase (`apps/server/src/services/modelComparison.ts`):

1. **By what a run was for.** A run's own row carries its purpose; a session or thread is matched to the task's
   Autopilot run that started it: the oldest run with that session id, or for a T3 thread the oldest run whose
   `threadUrl` is the thread, that began no later than the link. Autopilot links what it starts as it starts it, so a
   run that began after the link only went back to it (Fix PRs messaging the thread the user started from the hand-off
   menu) and the rules below decide. Start planned is **build**; Review PRs and the board's reviewer (`review`) are
   **review**; Fix PRs is **fixes**; any other run (import, ask, custom automations, Improve) is **other**, which counts
   toward the total but has no bar of its own. Orchestrate's task sessions carry on the work like a session the user
   started, so they go by the task's status when they began.
2. **Otherwise by the task's status when it began, and its label.** The status at the link's `created_at` (for an
   Orchestrate task session, the run's start), replayed from its moves with `statusStays`: In Progress is **build**,
   Review or Done **review** (a session linked after the task finished is looking back at it). Backlog or Planned is
   what the session's label says, when it is one the board gives the sessions it starts and the prompts tell agents to
   use (`sessionLabel`): "Planning #12" **plan**, "Implementing #12" or "Orchestrating #12" **build**. The session's own
   link's label counts first (an agent in a T3 thread labels its session, not the thread), then the label of the link
   it counts through. Without one it is **build** when the task went In Progress within 15 minutes (`PICKUP_MS`): an
   agent links itself as it picks a task up and moves it a moment later. Otherwise **plan**. A label only settles a
   session linked before the work started: one that reworks the change in Review is review, whatever it calls itself.
   The exception is "Fixing the PR of #12", which is **fixes** whenever it began.

Runs and labels are read because Autopilot and the hand-off menu link the thread or session they start while the task
is still Planned, before the agent moves it. A Fix PRs run that resumes the build's session, or messages its thread, is
matched to the run that started it, so its turns stay in the build: usage is stored per session, day and model, not per
turn.

### Which model

- **Build model:** the model the task's last succeeded Start planned run recorded (`autopilot_runs.model_json`), when it
  names a generation (an earlier build's model isn't used); a bare family or setting (`opus`, `inherit`) says nothing
  about which ran. Otherwise the model that spent most in the build phase (by cost, then tokens for an unpriced model).
- **Plan model:** the model that spent most in the plan phase; null when nothing was spent planning.
- A task with no succeeded Start planned run and no build-phase usage is counted in `skipped`.

## One week, by day

`weeks=1` has `bucket: "day"` and 7 buckets: **the last 7 days ending today** (today and the 6 before), each from
local midnight to the next. The previous period is the 7 days before those. A calendar week would be nearly empty
on a Monday, which is why it isn't used. Everything else is unchanged: the service builds 14 day boundaries with
`dayBoundaries` in place of `weekBoundaries` and the per-bucket code doesn't know the difference. `open_tasks.*`
are the levels at the end of each day.

## Tokens & cost

The `tokens.*`, `cost_usd.*` series and the `cost_by_*` breakdowns (unit `usd`) come from stored token usage, which
is kept for the purpose: see [token-usage.md](token-usage.md) for where it comes from, how a session is attributed and
how cost is estimated.

## The page

`/stats` (`StatsPage` in `apps/web/src/components/stats/`) is a route under the pathless `appRoute` that renders in a
floating window over the board, the same shell as Settings (`AppRouteModal`, see
[board-layout.md](board-layout.md#the-settings-page)). It is reached from the Stats icon in the sidebar footer and the
command palette's "Open stats" (`useOpenStats`, which carries over the projects the board is on). The window's header
holds the title, the project picker, the period and the close button; on a phone the controls take a second row. The
project picker is the board's own project menu (`ProjectScopeCombobox`, see
[saved-views.md](saved-views.md#the-project-scope)), with its search and favicons but without the per-project settings gear, behind an outline
button that names the scope and shows the favicon when one project is picked. Ticking every project writes no
`?project=` (`formatProjectScope`). The
close button, a press on the backdrop and Esc close it and return to the board as it was (`useLeaveWindow`): the board
stays visible behind the window, so the projects picked in Stats don't change its scope. `?project=` (project ids, comma-separated; none is the whole board)
and `?weeks=` (1, 4, 12 or 52; anything else reads as 12) hold the view, so links and reloads keep it.

The sections are 40 px (`space-y-10`) apart; the gaps inside a section are small. With `bucket: "day"` the axis
labels read "Mon 13", the tooltips "Mon, Oct 13", and the titles and blurbs say "per day" / "each day"; the page
passes the bucket kind to the charts through `BucketKindContext`, and the tiles compare with "previous week".

`useStats(weeks, projectIds)` reads `GET /api/stats`. Nothing is pushed over SSE for stats, so it is stale at once
and refetches when the window regains focus and when the period or projects change (a new query key). While a new key
loads, the previous charts stay up, dimmed. A selection that names a project that no longer exists (404) offers "Show all projects".

The sections, in page order, are Throughput (with the period's finished tasks by label and by suggested model tier),
Tokens & cost, Models ([The Models section](#the-models-section)), Cycle time, Flow, PRs, commits and reviews, PR flow, Sessions (with sessions by harness), Autopilot,
Machines (only with machines set up) and Friction. Their ids, titles and chart cards are listed once in `STATS_SECTIONS` (`statsNav.logic.ts`); the charts are
built in `StatsPage.tsx` from the series above, with labels and colours written there, and each section and card takes
its id from that list (typed, so a card the list doesn't know fails the typecheck). A later metric adds a section, or a chart in one, by reading its series by
name. The headline tile compares `total` with `previousTotal` (`changeVsPrevious`); only series where a direction is
plainly better (tasks finished, cycle time, time in a status, PR time to merge, review rounds, findings, retries, fix
attempts, Autopilot giving up) colour the change. A series missing from
the response (a per-automation one that didn't run) reads as quiet. When every series is zero in both periods the page
says nothing happened instead of drawing empty charts; `open_tasks.*` doesn't count, since tasks sitting open aren't
something that happened.

### The rail

A rail down the window's full height at its left (`StatsRail`, built like the Settings rail, with the header beside it
above the page as in Settings) lists the sections, each with an icon, and the
chart cards it draws beneath it. Picking one scrolls the page to it (smoothly unless reduced motion is on) and sets the
URL hash to its id with `replace`, keeping `?project=` and `?weeks=`; ids read `stats.flow` for a section and
`stats.flow.open-tasks` for a card. A link or reload with a hash lands there once the charts have rendered (up to
about two seconds); a hash that names nothing on the page is ignored, and a card not drawn this time falls back to its
section. Scroll-spy (the shared `useScrollSpy`, see [board-layout.md](board-layout.md#the-settings-page)) runs over the
sections and cards (`data-stats-nav`) and lights the one being read: a section while its tiles are in view, then each
card. A pick is lit at once and the spy waits until the scroll comes to rest. The rail keeps the lit item in view.

The rail lists exactly the sections and cards drawn (`visibleStatsSections`, `visibleStatsCards`): Runs by automation
only when some automation ran, and Machines only when `machines` has rows (so not while the stats load). While
the stats load, on an error, or when nothing happened, it lists only the sections, disabled.

A search box tops the rail, as in Settings (`StatsSearch`, without Settings' Ask row): typing lists the sections and
drawn cards whose label matches, or whose section does (`searchStatsNav`), with the section beneath each; arrows move,
Enter jumps, Esc clears the box and then leaves it, and `/` or Ctrl/Cmd+F focuses it. It is disabled with the list.

Below `md` the rail is the sections' icons with a search button that expands the box and the full list over the page
until a pick or its close button, as in Settings; the icon rail keeps its room meanwhile, so the page isn't laid out again underneath. The rail, the header and the page are
`StatsBody`, a child of the window, so the scroll area exists when the spy's effect runs.

### The Models section

`ModelsTable` draws `models` as one card, "Models compared", built to glance at, with the rest a click away. A
**Group by** switch picks `byBuild` (Build model, the default) or `byPlanAndBuild` (Plan → build; a pair whose task
had no planning reads "No planning → …", and one whose planning usage named no model "Unknown model → …", told apart by
the plan phase's cost, `planLabel`), and switching closes any open rows. The groups sit in a band per suggested
tier in the API's order (Light, Standard, Deep, then "No tier suggested").

Four columns, with fixed widths so the table narrows rather than scrolling at any width: the model (the header is
indented to line up with the names after the chevron), Tasks, **Cost per task** and one metric. The cost cell is a
bar in a fixed-width slot that splits the group's mean cost by phase (Planning, Build, Review, Fixes; `other` has no
segment, so the track shows through for it), then the **median** cost per task right-aligned; a key above the table
names the phase colours. The last column's header is a select of the five metrics (In progress → done, Review rounds,
Blocking + major findings, Sent back from review, Fix attempts). Numbers and their headers are right-aligned. Below
35rem of the card (a container query) the bar goes, the cost header reads "Cost" and the select shows a short name.

A click anywhere on a row, or Enter or Space on its name (a button with `aria-expanded`), opens it: all five metrics
and the mean cost, then each phase's mean cost and share with the models that spent it, and what other runs added.

A group under 5 tasks (`FEW_TASKS`) is greyed, its bar faded, with a "few tasks" badge; when more than half a band's
groups are, a line under the band suggests a longer period. A footnote gives the phase rules in short, says costs are
API-equivalent estimates (the figure a median, the bar a mean), and counts the `skipped` tasks. The grouping and the
picked metric are remembered in this browser under `storageKey("stats-models")`. The logic (bands, shares, metric
formats, the stored choice) is in `models.logic.ts`, tested in `models.logic.test.ts`.

### Charts

The charts are hand-rolled SVG with no dependency:

- `WeeklyBars` (grouped or stacked), `TrendLine` (a line per series; a week with no value breaks it) and `KpiTile`.
  `chartParts.tsx` has what they share: the drawing box, axes, legend, tooltip, and the frame.
- `SortedBars` draws a breakdown as horizontal bars, largest first, with the previous period's figure beside each; it
  is a plain list with the values written out, so it has no tooltip. `breakdownRows` (in `stats.logic.ts`) keeps the
  categories with something in the period and folds all past the seventh into one "Other" row, drawn muted because it adds several categories and can be the longest.
- Series colours are theme tokens (`SERIES_COLORS`), so charts follow light, dark and custom themes. Stacked
  segments and dots get a surface-coloured outline for the gap. Identity never rides on colour alone: a legend names
  each series and the tooltip repeats the names.
- A bucket's values show in a tooltip on hover, or with the arrow keys once the chart has focus. Each chart also
  renders an `sr-only` table. Nothing animates in; the dim while loading is `motion-reduce:transition-none`.
- Legend entries are buttons (`aria-pressed`): a click turns a series off or back on, and the y-axis rescales to what
  is still on (stacked bars to the sum of the visible series, lines and grouped bars to their largest). Hidden series
  leave the tooltip and the `sr-only` table too. The last series on can't be turned off: the entry shakes (not under
  reduced motion) and "One series always stays on." shows beside the legend. Everything starts on.
- A series that is zero or null for the whole period (`seriesInUse`) gets no legend entry and isn't drawn, so the
  cost legend doesn't list harnesses that weren't used. A chart where every series is empty keeps them all, so it
  still has an axis and a table.
- Axis ticks come from `niceScale`, or `niceDurationScale` for durations (ticks on 30m, 2h, 1d, 1w and so on).
  The duration line charts (median cycle time, median and average time in each status) have a Linear / Log switch
  in the card header; on Log the ticks are `niceLogDurationScale`'s 1m, 5m, 30m, 2h, 12h, 2d, 1w, 4w within the
  range, and values below a minute sit on the floor. Stacked bars have no log scale.
- Each card remembers its hidden series and scale in this browser (`useChartPrefs`, keyed by the card id through
  `storageKey`). Stored keys for series the chart doesn't draw now are ignored (but kept, so a series hidden before
  stays hidden when it has data again), and if the rest would hide everything, everything shows.

The scale, series and legend logic is in `stats.logic.ts` and tested in `stats.logic.test.ts`.

To try it with a history, run `pnpm sandbox --seed stats` (the showcase board plus twelve weeks of finished tasks and
runs; PRs, sessions and reviews aren't backdated, so those charts stay flat).

## Decisions

- **A map of series, not fixed fields.** The stats page and later metrics (commits, flow, friction) add
  series without a contract change, and a client can chart any series with the same code.
- **The period doubles.** The service buckets twice the weeks asked for and splits the result, so the previous
  period's totals come from the same code as the current ones and the two are always comparable.
- **Finished means the activity report's finished.** The last move to Done or close of a task, as
  `services/activity.ts` reads it, so a task is one completion however often it was reopened. Closing as a
  duplicate or won't-do isn't delivered work, so it doesn't count.
- **Local weeks, built by calendar date.** Boundaries come from `new Date(y, m, d + 7n)`, not by adding 168 hours,
  so a week with a clock change still starts at midnight.
- **Time in a status is rebuilt from the moves, with the activity report's code.** `statusStays` in
  `services/activity.ts` turns a task's `status_changed` and `closed` events into stays, and both the report's
  "time in each status" and these series read it, so the two can't disagree. A stay counts in the week it ended, so a
  long wait shows up when the task finally moves.
- **Open tasks are a level, replayed from the same stays.** There is no stored snapshot, so history from before this
  existed is still answered. The one inexactness: archiving isn't an event, so a task archived and later unarchived
  is missing for the weeks it was archived.
- **PR open time is when the board first saw the PR.** GitHub's own creation time isn't kept, and agents link a PR
  as soon as they open it, so the link's creation stands in for it. A PR linked long after it opened reads short.
- **The model comparison is its own field, not a breakdown.** A breakdown is one number per category; a group carries
  a cost split and several metrics, so it has a schema of its own. It covers the period shown only: tasks are few
  enough per group that a previous-period column would mostly say "not enough tasks".
- **Whole-task cost, every day.** A task that finished this week but was planned last month is compared by all it
  cost, so usage is read from every day there is, once, and the period's series filter it by day.
- **Merge time is when the board saw it.** GitHub's own merge time isn't kept; `pr_changes_json` stamps the poll
  that saw the PR merged. A PR merged while the board was off lands in the week the board next polled.

## Alternatives considered

| Option                                     | Why not chosen                                                                                                     |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| Call `activity.between` once per week      | It builds task-level detail for each week and was written for one report; the stats need only counts and durations |
| Store a stats table, updated on each event | Duplicates `task_events` and the run history, and can't answer for history from before it existed                  |
| An MCP tool                                | Not needed yet; agents have `board_activity` for what happened in a window                                         |

## Code map

| File                                                                          | What it does                                                                                                                                                   |
| ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/contracts/src/stats.ts`                                             | `StatsQuery`, `StatsResponse`, `StatsSeries`, the allowed periods                                                                                              |
| `apps/server/src/services/stats.ts`                                           | Week and day boundaries, the series, the previous-period split; gathers each finished task's phases for the model comparison                                   |
| `apps/server/src/services/modelComparison.ts`                                 | The phase rules (`runPhase`, `statusPhase`, `statusAt`), which model built or planned a task, the groups (`compareModels`; tested)                             |
| `apps/server/src/integrations/commitLog.ts`                                   | The `git log` reader for a project's default branch                                                                                                            |
| `apps/server/src/db/repos/links.ts`                                           | `prsMergedBetween` (with the link and its creation), `agentSessionsStartedBetween`, `sessionsStartedBetween`                                                   |
| `apps/server/src/services/activity.ts`                                        | `statusStays`, shared with the activity report; `stallKind`, `wasRestarted`: the stall and restart definitions the friction series share with `board_activity` |
| `apps/server/src/http/routes/system.ts`                                       | `GET /api/stats`                                                                                                                                               |
| `apps/server/src/services/stats.test.ts`, `http/stats.routes.test.ts`         | Week boundaries, scoping, totals; query validation                                                                                                             |
| `apps/web/src/components/stats/StatsPage.tsx`                                 | The route component: pickers, `StatsBody` (rail, scroll area, jumps, the hash) and the sections                                                                |
| `apps/web/src/components/stats/StatsRail.tsx`                                 | The rail: sections with icons, their cards, the icon rail below `md`                                                                                           |
| `apps/web/src/components/stats/ModelsTable.tsx`, `models.logic.ts`            | The Models section's table, its grouping and metric picker; bands, phase shares and metric formats                                                             |
| `apps/web/src/components/stats/StatsSearch.tsx`                               | The rail's search box and its results                                                                                                                          |
| `apps/web/src/components/stats/statsNav.logic.ts`                             | `STATS_SECTIONS` (section and card ids, rail labels), `visibleStatsCards`, `statsSectionOf`, `searchStatsNav` (tested)                                         |
| `apps/web/src/hooks/useScrollSpy.ts`, `scrollSpy.logic.ts`                    | The scroll-spy shared with Settings, `afterScroll` (the logic is tested)                                                                                       |
| `apps/web/src/components/stats/{WeeklyBars,TrendLine,KpiTile,chartParts}.tsx` | The SVG charts and what they share                                                                                                                             |
| `apps/web/src/components/stats/CostBarCell.tsx`                               | The cost cell of the stats tables: a bar on a fixed track and the figure in whole dollars                                                                      |
| `apps/web/src/components/stats/useChartPrefs.ts`                              | A card's remembered hidden series and scale, handed to its chart through context                                                                               |
| `apps/web/src/components/stats/SortedBars.tsx`                                | The sorted horizontal bars for a breakdown                                                                                                                     |
| `apps/web/src/components/stats/stats.logic.ts`                                | Scales (linear, duration, log duration), series in use and legend toggles, formatting, change against the previous period, run grouping                        |
| `apps/web/src/state/queries.ts` (`useStats`)                                  | The query                                                                                                                                                      |
| `apps/server/src/dev/seeds.ts` (`stats`)                                      | The sandbox seed with twelve weeks of history; `usageSeed.ts` (`ageLinks`) dates its sessions into phases for the model comparison                             |

The Autopilot series read `autopilot_runs`, which the user can delete by hand ([run history](autopilot.md#run-history)), so deleted runs drop out of past weeks. Digests and `board_activity` read runs the same way.

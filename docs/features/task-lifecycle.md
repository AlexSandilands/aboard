# Task lifecycle

How a task moves across the board: its statuses, the plan gate, closing without doing the work,
archiving, deleting and numbering. The rules live in `apps/server/src/services/tasks.ts`, so the UI, REST
and MCP all behave the same.

## How it works

### Statuses

`backlog → planned → in_progress → review → done`, shown as Backlog, Planned, In Progress, Review and Done.
Any move in any direction is allowed, subject to the plan gate. `status_changed_at` is set only when the
status really changes. A move logs `status_changed`; closing logs `closed` instead.

The first column was called Ideas (`idea`) until migration 006 renamed it. Status inputs (REST and MCP
`move_task`, `list_tasks`) still read `idea` as `backlog` through `TaskStatusInput`, so agents with older
instructions keep working; outputs only ever say `backlog`.

An epic is a task of kind `epic` that groups others. It skips most of this: it has no plan, its status
follows its tasks (an epic delivered through an integration branch stays in Review until the branch has merged into the
default branch), closing it closes its open tasks too and keeps it in Done until one of them is open again, and it
can't be archived while any of its tasks is open. See [epics.md](epics.md).

### Creating

- `add_to_backlog` (MCP) or **New task** (UI): no plan, lands in Backlog.
- `create_task` (MCP): requires a plan and lands in Planned. Like `POST /api/tasks`, it lands in Backlog
  instead when no phase of the plan has a step.
- A ticket key or URL of a configured [ticket system](ticket-systems.md), or a GitHub issue URL, as `sourceUrl` on `POST /api/tasks` (the palette's Import row): lands in
  Backlog titled after the issue, and its details are filled in in the background
  ([issue import](issue-import.md)).
- `add_to_backlog`, `create_task` and `POST /api/tasks` can set the task's Sail flag at creation; it
  defaults to unset ([sail.md](sail.md#the-per-task-flag)).
- New tasks go to the end of their lane. Links passed at creation are added in the same write, and ticket
  keys in the title are linked automatically for systems with **Link keys in titles** on. Those links are marked `auto`.
  Editing the title links only the keys it adds, so a link someone removed isn't brought back by an edit that leaves
  its key alone, and removes the `auto` links whose key left the title. Links added on request are never removed
  automatically; agents take a wrong one off with `unlink`.
- MCP tools find the project by `projectId`, by `repository` ([cortex.md](cortex.md#projects-by-repository)) or by `workspacePath`: the project whose folder contains the
  path, deepest first. For a path inside a linked git worktree (T3 Code's, Claude Code's, `git worktree
  add`) the same path in the main checkout is matched instead, so `<worktree>/apps/web` finds a project at
  `<main>/apps/web` or `<main>`. A project bound to the worktree itself (or a folder in it) still wins; any
  other match of the literal path doesn't, since Claude Code's worktrees sit inside the repo and would
  otherwise always land in its root project. `mainCheckoutOf` asks git for the checkout (`git rev-parse
  --show-toplevel`, so `GIT_CEILING_DIRECTORIES` and links count as git counts them), then reads its files: a `.git`
  file whose `gitdir` has a `commondir` pointing at a `.git` folder. Submodules (no `commondir`) and worktrees of bare
  repositories are left alone. `add_to_backlog`, `create_task` and `create_epic` create a project for an
  unknown path (at the checkout git finds for it, else the path itself; for a worktree, the main
  checkout's root, never the worktree) and unarchive an archived match. Their result then starts with "Created a
  NEW project …" and how to move the task, so an agent sees a stray lane in the same turn. Other write
  tools return `NOT_FOUND` for an unknown path; read tools treat it as an empty project. Adding a project
  from the UI takes the folder as given.
- **The General project** is a lane with no folder, for work that belongs to no code project. `startServer`
  (not `createContext`, so tests and seeds start empty) calls `projects.ensureGeneral()`, which makes it the
  first time only and stores its id under the `generalProjectId` setting (exported in backups, so a restore
  doesn't make a second one; a dump from before General existed has no such id, so restoring one gives the board a new General). The user can rename, archive or delete it; later starts never bring it back.
  `projects.general()` does: it returns the stored project, unarchiving it, or makes it again when it was
  deleted. It is what `POST /api/projects/general` (the palette's "New general task" action) and the
  `general: true` argument of `add_to_backlog` and `create_task` call. `general: true` is refused together with
  `workspacePath`, `repository` or `projectId`, and leaving them all out still fails, so work in a repo never lands there by
  accident. A new project is placed before General while General is the last lane, so it stays last until the
  user moves it. A task moves out of General like between any two projects (below). General has no folder, so
  hand-off to a T3 thread or terminal and Sail runs that need a checkout refuse with a clear message.

### The plan gate

A task can leave Backlog only if its plan has at least one step
([ADR 0004](../decisions/0004-plan-gate.md)). Otherwise `move` throws `PLAN_REQUIRED` (HTTP 422):

- MCP's `move_task` adds a hint: call `set_plan` and retry, or use `close_task`, which needs no plan.
- The UI shows a toast with **Write plan** when a drag is refused, and opens the plan editor when the
  status menu is.

The plan side of the gate (a plan can't be emptied outside Backlog) is in [plans.md](plans.md).

A **manual task** (`tasks.manual`, migration 035) skips the gate: it is a to-do for a person, not code, so it can
sit in any column with no plan. See [Manual tasks](#manual-tasks).

### Manual tasks

A boolean column, not a third `kind`, so a manual task is still a task: it can sit in an epic, block code tasks and
be blocked by them, and live in any project, General included. The rules are in `services/tasks.ts`:

- No plan gate in `create`, `move` or `plans.gate` (deleting its last step outside Backlog is allowed).
- It can't be flagged for Sail or say when it [checks with the user](#check-with-me) (`VALIDATION`); turning a task manual
  clears those flags, logged as one `updated` entry naming `manual` and each that was set (`sail`, `autoMerge`, `mockupFirst`). An epic can't be manual, and `makeEpic`
  refuses a manual task.
- Turning it back into a code task outside Backlog needs a plan, or it would sit past the gate with none.
- `reviews.effectiveAutoReview` is false for it, so entering Review opens no round, and `openRound` refuses one
  (Run local review, `start_review`). Turning a task manual closes a round still pending, running or stalled as `failed`, its
  review raises no attention, and the review watchdog skips it.
- Creating one skips any T3 thread or agent session link passed with it (agents in T3 Code pass their thread on
  every create) instead of refusing the whole create.
- Agents leave it alone: `handoffModeError` refuses every hand-off mode (the prompt, `start_task_thread`, the
  terminal launcher), `links.add` refuses an `agent_session` or `t3_thread` link, and `planTaskProblem` keeps it out of planning
  sessions. The web hides the hand-off menu (`showHandoffActions`).
- Sail skips it in every automation that works on tasks (see [sail.md](sail.md#manual-tasks)),
  except the unblocked notification and Auto-archive.

### Check with me

When a task's agent stops for the user. It is one choice with the same words on every screen (`CHECK_CHOICES` in
`packages/contracts/src/checkWithUser.ts`, which has all of its rules):

| Choice                         | Stored                                         | What happens                                                                                                      |
| ------------------------------ | ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| **Never**                      | `autoMerge` true                               | Its PR may merge without the user: Sail's Merge ready PRs or an agent's [`merge_task_pr`](github-prs.md#merge_task_pr) |
| **Before it merges** (default) | `autoMerge` null, or false once somebody chose | The user looks at the PR and merges it                                                                            |
| **Mockup first**               | `mockupFirst` true                             | The user picks a version of a mockup before it is built, and looks again before it merges                         |

- **Two flags, never both on.** Setting one clears the other, and a write with both on is refused. Everything that merges
  reads `autoMerge` alone and asks whether it is true, so nothing that merges knows of the choice. The false only says that
  the user was asked, so a planning agent doesn't ask again (`isCheckChosen`).
- **A task that goes into its epic's own branch** ([delivery](epics.md#delivery)) merges there without asking, whatever
  its flags say. It offers **With the epic** (the default) and **Mockup first**, which is a stop for the pick only.
- **Never also signs off** what PR reviewers have asked the user to settle so far, when the user sets it, on the board or
  through the connector ([sign-off](sail.md#sign-off)). An agent's Never doesn't. The user changing it from Never to another choice takes those sign-offs back.
- **Epics and tasks for a person** have no such choice.
- **What is enforced.** The merge, and that the mockup is in the task's links before the user is asked to pick
  ([below](#the-mockup-in-the-tasks-links)). The rest of Mockup first is told to agents: in the hand-off prompts, by
  `get_task` and in the shipped skills, with a hint while the plan has no step for the pick ([mcp.md](mcp.md)).
- **It can change at any time**, also after the pick. It is part of what a yes is for
  ([approval](cortex.md#approval)), but changing it later cancels no approval.

**A Mockup first task stays in In Progress until there is code.** Its plan has a Mockup phase that ends with the step "The user
picks a version" (`PICK_STEP`), and only outlines the build. The agent publishes the mockup, marks that step blocked and
calls `request_attention` with the mockup's address. Meanwhile its Sail slot is free, as its thread is idle, no review round opens, as
it isn't in Review, and Orchestrate leaves it alone (`waitsForPick`), also after the user dismissed the request. The user
answers in the thread. Then the agent marks the step done, saves what was decided in the plan context, adds the build
steps and builds it in the same thread, on a clean branch without the mockup's files. The added steps cancel no approval, as
the task has started ([approval](cortex.md#approval)). It goes to Review once.

#### The mockup in the task's links

At the pick (`isAtPick`: the task is In Progress, and that step is the current one, or was started or blocked while an earlier one was left open), `services/attention.ts` puts every web page the
request names in the task's links as a mockup (`links.addMockups`), and refuses the request while the task has none.

- A mockup is a plain URL link whose name has the word "mockup" (`isMockupLink`), so an agent can also link one itself with
  `link(value, label: "Mockup")`. There is no kind of its own to migrate or back up.
- Later rounds add a new address as "Mockup 2" and so on, one more than the highest there. An address that is linked already isn't added again; with another name it
  becomes "Mockup: <name>".
- Pull requests, issues, tickets, T3 Code threads and links to a task on a board (`?task=` at this board's address, or with a
  uuid on another's page) are left out. Any other page the message names counts, as the board can't tell a mockup from a page it
  refers to; the user can remove one.
- The panel lists the last request's pages first, in the order it names them, a page linked before included: `addMockups` sets
  their `created_at` anew.
- Only an http or https address counts, however it was linked: the user can't open a file on the agent's machine.
- A request at an earlier step is about something else, and the board's own requests (`fromBoard`) ask for no pick, so neither
  is held to it; the result of an agent's says when it added nothing. A plan with no step for the pick isn't either: `pickStepHint` asks for the step.

### Entering Review

- If every polled PR of the task is merged or closed (at least one merged), the move goes straight on to
  Done, as actor `github`. Not when the task comes back from Done (a deliberate reopen), nor for an
  archived task. Once a task was reopened, only a PR merged after that counts as merged, whichever way it reaches Review
  (`lastReopenedAt`, from the Logbook): what merged before wasn't enough. See [github-prs.md](github-prs.md).
- If the task is still in Review and local review applies to it, a review round opens. See
  [local-review.md](local-review.md).

### Closing without doing it

`close_task` (MCP), `POST /api/tasks/:id/close`, or the task menu in the panel:

| Resolution  | Meaning                           | `byTask`             |
| ----------- | --------------------------------- | -------------------- |
| `completed` | Another task already delivered it | Required             |
| `duplicate` | Another task covers the same work | Required             |
| `wont_do`   | No longer wanted                  | Must not be given    |

- The task moves to Done with no plan needed, and logs `closed`.
- It can't be closed against itself, or against a task that is itself closed against it.
- The other task's detail lists it under **Also resolved** (`detail.resolves`); this task's card shows
  "Done by #N" or "Duplicate of #N".
- **Reopening:** any later status change clears the resolution and the link, and unarchives the task.
- **An epic** can be closed the same way, not against one of its own tasks; its open tasks close with it as
  `wont_do` ([epics.md](epics.md#closing-an-epic)).
- Deleting the other task keeps the resolution but drops the link, and logs `resolver_deleted` on this
  task.

### Archiving

Archive clears a card away without resolving it. `archived_at` is set and the position kept. Archived
tasks drop out of the board and lists unless asked for (`includeArchived`, **Show archived**).
Moving an archived task out of Done unarchives it (`unarchived` logged with `reopened`), since it is open work again; moved between other
columns it stays archived.
Unarchiving puts the task at the end of its lane. Archiving an epic archives its Done tasks with it (same
`archived_at`, `archived` logged with `withEpic`), and unarchiving the epic brings back the tasks archived with it,
not ones archived on their own earlier. Unarchiving a task, or reopening one out of Done, inside an archived epic
unarchives that epic too and leaves its other tasks archived ([epics.md](epics.md#joining-and-leaving)). The Sail **Auto-archive Done** automation can archive
tasks that have sat in Done for N days (as the actor `sail`), and a finished epic together with its tasks
(its tasks are never archived on their own, so the epic stays Done; a Done task whose epic is already archived counts as
loose); see [sail.md](sail.md#automations).

### Deleting

Only the user deletes: the task menu's **Delete…**, the bulk menu's **Delete N tasks…**, the `task.delete` shortcut
(Delete, on the focused card or the open panel) or REST. There is no MCP tool; agents close or archive. Any task can
be deleted, archived or not, and every delete confirms first and then offers **Undo** in a toast.

A delete is a move to the trash, not a removal: `tasks.deleted_at` (migration 042) is stamped and the row stays.
Every read in `db/repos/*` skips a stamped row unless its name says otherwise (`getAny`, `byNumberAny`, the trash
functions), so the task is gone from the board, lists, search, `#N` lookups, relations, the PR poller, Sail,
stats and notifications without each caller checking. Rows that hang off a task (plan, links, events, reviews) stay
and come back with it; queries over them that don't join `tasks` use `liveTask(column)` from `db/repos/sql.ts`. A
reference to a trashed task (`#N` or its id) fails with `NOT_FOUND: Task #N was deleted…`, never another task.

- **Delete** (`tasks.delete(refs, {withTasks})`, `DELETE /api/tasks/:id?withTasks=1`, `POST /api/tasks/bulk-delete`):
  one write and one stamp per call, later than any stamp already in the trash, so two deletes never share one. Epics go
  last, so an epic picked together with one of its tasks takes that task with it (same stamp, same parent). Logs
  `deleted`, publishes `task.deleted`, republishes the cards that block it, are blocked by it or were closed against it,
  and logs `child_removed` (`deleted`) on its epic, which re-derives. Returns the ids that went, for Undo.
- **An epic** is deleted alone or **with its tasks** (the dialog's switch). With them, its tasks (archived ones
  included) get the epic's stamp, `deleted` with `withEpic`. Without, they are left loose at once
  (`epic_changed` with `epicDeleted`), and restoring the epic doesn't take them back.
- **Restore** (`tasks.restore(refs)`, `POST /api/tasks/restore`, the toast's Undo, Settings → Tasks → **Recently deleted**):
  clears the stamp and puts the task at the end of its lane in the same status (an archived one keeps its place),
  logs `restored`, and republishes it. It rejoins its epic while that one is live, unarchived and in the same
  project; otherwise it comes back loose. An epic brings back the tasks that share its stamp
  (`trashedWith`), not ones deleted on their own. Epics are restored first, so an Undo's full id list (an epic
  and its tasks) works in any order. A task already back is skipped, so a stale Undo still restores the rest; one purged since is `NOT_FOUND`.
- **Purge** (`tasks.purge(refs)`, Settings → Tasks → **Delete now**, `POST /api/tasks/trash/purge`; `purgeExpired()` at
  startup and every hour in `server.ts`) removes the row for good: the plan, links, events, review rounds and
  relations cascade, an epic takes the tasks deleted with it, tasks closed against it keep their resolution and log
  `resolver_deleted`, tasks it blocked or was blocked by log `blocker_deleted` / `blocked_deleted`, and its pasted
  images go after the commit. The scheduled purge acts as `trash`.
- **Retention** is the board setting `trashRetentionDays` (default 30, 1–365, exported in backups). `GET
  /api/tasks/trash` lists the trash, newest first, with each task's `purgeAt` and the epic it went with.

### Numbering

Tasks get a global, increasing `number`, shown as `#42`. It comes from the `counters` row
`task_number`, incremented inside the creating transaction (so a rolled-back create releases it). The
counter is a high-water mark: numbers of deleted tasks are never reused, and a task in the trash keeps its number. Anywhere a task is referenced
(REST `:id`, MCP `task`, `byTask`), a uuid, `#42` or `42` is accepted.

A task an older version made on a connected machine while the board couldn't be reached was numbered by that
machine: its prefix and its own counter, `#E7`, for good. Machines make no tasks of their own now: an agent's call on
one goes to the board, which numbers the task ([ADR 0042](../decisions/0042-runners-pass-every-call-through-to-cortex.md)),
so only older data has such numbers. The prefix is a second
column (`number_prefix`, empty for the board's own numbers), unique together with `number`, so `#7` and `#E7` are
two tasks and sorting stays numeric (`compareTaskNumbers`: the board's own first, then each prefix's). Such a task
is referenced as `#E7`, `E7` or `e7`. Code never builds `#${task.number}` itself: `taskLabel(task)` prints a
number, `parseTaskNumberRef` reads one, and a Logbook entry that names another task stores `taskNumberValue`
(`42`, or `"E7"`), all in `packages/contracts/src/taskNumbers.ts`. A prefix may hold a digit, so `#E27` could be
`E` 27 or `E2` 7: the first that is a task wins, shortest prefix first.

A board link can name its task by number too, `/?task=378` or `/?task=E7`, which is what **Copy link** copies. The web
app compares `?task=` with uuids, so the board route looks a number up before the board reads it and replaces it in the
address with the uuid (`resolveTaskNumber` in `apps/web/src/components/board/taskNumberLink.logic.ts`). An unknown number
stays, and the panel says the task wasn't found. Links with a uuid work as before and need no lookup. Numbers belong to
one board, so a link by number follows a task to another board only when it moved there, with its project or alone: the board it left
keeps a pointer per task and sends old numbers and links on ([Moving a project](project-moves.md)). Hand-off prompts
keep the uuid.

A task that moved to another board keeps its number where it is free on the other board: no task or pointer has it there, and it is past the numbers
that board has handed out. One whose number is taken there
gets the next one and keeps the old in `moved_from_json` (`movedFrom`), shown as **was #12 on Main**. The old board
doesn't give the number to another task: its pointer holds it. A task a machine numbered (`#E7`) gets the board's next
number when its board [migrates into Cortex](board-moves.md#migrating-into-cortex), shown as **was #E7**, and `#E7` still
finds it there (`sameBoard`).

Archiving, deleting or moving to another project a task that runs on a connected machine happens at once, as for any
task: the machine keeps no copy of it ([Fleet](fleet.md#tasks-on-a-machine-of-cortex)). A task that is archived or
finished is let go there, and the machine cleans up its worktrees.

### Ordering and moving between projects

Cards are ordered within a lane (project and status) by a fractional-index `position`. Moves take
`beforeId` / `afterId` (MCP: `beforeTask` / `afterTask`) and only that card's position changes. Moving a
task to another project is an explicit edit (`projectId`, or MCP `moveToProjectId` /
`moveToWorkspacePath`, never auto-created) and puts it at the end of the same-status lane there.

### Attention

Derived when cards are built (`deriveAttention` in `packages/contracts/src/derive.ts`) from board state, except an
agent's request, which is stored on the task. A task needs attention when it has:

- a blocked step;
- an open or draft PR with failing checks, changes requested, or conflicts;
- an agent session waiting for input or approval, or failed (see [Sessions](#sessions-any-provider));
- a local review that stalled, got stuck, failed, or was reviewed by the board with nobody fixing it;
- a machine holding it that the board has lost contact with, until it is Done ([Fleet](fleet.md#disconnected-machines));
- a standing request from an agent (`request_attention`, see [notifications](notifications.md#agent-requests)).

These drive the card's icon and the sidebar's **Needs attention** list. Every task keeps its own reasons (and its
card's icon), but the list shows one row per waiting or failed T3 thread, not per task: tasks linked to the same
thread (a bulk planning session) collapse into a row with the thread's title and the task numbers, which `attentionItems`
(`apps/web/src/components/board/board.logic.ts`) groups by `environmentId:threadId`. The row opens the first task,
each number its own. A thread with one task stays a task row, and a grouped task with another reason (failing
checks, a blocked step) keeps a row of its own for it. Grouping follows the tasks' reasons, not the links' statuses, so
a task whose flag for the thread was dismissed isn't in the row.

#### Sessions, any provider

A waiting or failed session raises `session_needs_input` or `session_failed` whatever runs it. `sessionHealth(link)`
(`packages/contracts/src/providers/sessionHealth.ts`) reads a `t3_thread` or `agent_session` link's snapshot as `working`,
`waiting`, `failed`, `ok` or `unknown`, with the noun the flag uses ("Thread failed", "Session failed"). It has one
reader per link kind: a new provider is added there and attention, its labels and its dismissal follow.

- A failed session stops flagging once its task is **Done**: the work finished, so the failure is history. In Review it
  still flags until dismissed. A session waiting on the user flags in any status.
- A Sail run's session (`finished` or `failed`, which only a run sets) raises no session flag: the `sail`
  reason already reports the run.
- Terminal sessions (Claude Code, Codex, Copilot CLI) have no failure the board can read today, so in practice only T3
  threads raise `session_failed`.

#### Dismissing flags

The user can dismiss any flag, one at a time or all of a task's at once, without unlinking what raised it (so a failed
thread's usage still counts). Every reason carries a `key` (what raised it) and a `fingerprint` (the state that
raised it). A dismissal stores both (`attention_dismissals`, one row per task and key) and hides the reason only while
its fingerprint is unchanged, so a new failure brings the flag back. Nothing is hidden for good.

| Reason                                    | Key                                  | Fingerprint                                          |
| ----------------------------------------- | ------------------------------------ | ---------------------------------------------------- |
| Session failed or waiting                 | `link:<linkId>`                      | The status and the session's last activity           |
| PR checks, changes requested, conflict    | `pr:<linkId>:checks\|changes\|conflict` | The head commit (`headOid`), else the PR's `updatedAt` |
| Blocked steps                             | `steps`                              | The blocked steps' ids, sorted                       |
| Review stalled, stuck, failed, unattended | `review`                             | The state and the round                              |
| Import failed                             | `import`                             | The error and when the import last changed           |
| Agent request                             | `request`                            | When it was asked                                    |
| Sail                                 | `sail`                          | The message                                          |

- `deriveAttention` returns the standing reasons and the dismissed ones apart. `TaskSummary.attention` has only the
  standing ones, so the card, the sidebar, the Needs attention filter, MCP results and Orchestrate
  (`orchestrateNeedsLooking`) all stop seeing a dismissed flag. `dismissedAttention` carries the hidden ones, with who
  dismissed them and when, for restoring.
- `POST /api/tasks/:id/attention/dismissals` dismisses the reason with the body's `key`, or every standing reason
  with no key. `DELETE` on the same path restores one (`?key=`) or all. `AttentionService` (`services/attention.ts`)
  does both. A key the task isn't flagged for is `CONFLICT`; dismissing one already dismissed does nothing.
- The agent's request and the Sail flag keep their own dismissal: dismissing them clears the request
  (`attention_cleared`) and sets `dismissed_at` on the task's flagged runs, as their own buttons do, and neither can be
  restored.
- Dismissing marks the matching notifications read (the PR's `checks:` and `changes:` keys, the thread's keys, the
  task's `review_finished` or `sail_failed`).
- The Logbook gets `attention_dismissed` and `attention_restored`, each with the flags' messages.
- **Only the user dismisses.** There is no MCP tool: a flag is how a problem reaches the user, so an agent can't
  silence one. Agents clear their own request with `request_attention(clear: true)`.
- A dismissal lasts while what it hid stands. When a write changes a task, `core.write` drops the task's dismissals
  that no longer match a reason (`dropLapsedDismissals`): a step that was unblocked and is blocked again is flagged
  afresh, though its fingerprint is the same. Dismissals of a link's reasons (`link:`, `pr:`) are kept instead: a
  link's snapshot is a cache that is empty after a restore and until the next poll, and their fingerprints already
  tell one failure from the next. The cost is that checks which pass and then fail again on the same commit stay
  dismissed. Rows cascade with the task and are part of its [backup](backup.md) bundle.
- A dismissed waiting thread also stops the "has waited on you" reminder (`reminders.ts`).
- In the UI, every standing flag is a row in the task panel's [Now](board-layout.md#now) (`NowCard.tsx`) with a **×** that
  dismisses it, plus **Dismiss all** from two flags. It is there rather than in each section so a flag
  can be dismissed whether its section is open, folded or hidden. A pull request's flag is on that pull request's row
  instead, and dismissed from its menu. The last row, **N dismissed**, opens to the hidden
  flags with who dismissed each, **Restore** and **Restore all**. The agent's request and a failed import have rows of
  their own (`stripFlags` leaves them out). **Dismiss all warnings** is also in the
  card's right-click menu and the panel's More menu (`TaskMenuItems`), shown while the task has a flag.
- A chip names a failed session as its message does (`attentionLabel`: "Thread failed" for T3 Code); other chips use
  the kind's label.

### Missing links

Task results over MCP end with **Missing links** while the task is open: ticket keys (of the configured systems) in its
description that aren't linked yet (and in its title, for a system that doesn't link title keys itself), a T3 thread or the caller's session when it has none and the task is in progress (see [agent sessions](agent-sessions.md#how-an-agent-links-itself)), and a PR when the local review loop has
ended but none is linked. Agents act on tool results more
reliably than on instructions they read once.

## Decisions

- **Closing is a status, not archiving.** Resolved tasks stay visible in Done with who resolved them;
  archiving is only for tidying.
- **Deleting goes through a trash.** It used to be permanent and only for archived tasks, so deleting took two
  steps and a slip lost the work. Now any task can be deleted in one, because it can be undone: the trash keeps it
  for the retention period. A stamp on the row rather than a separate table keeps the plan, links and history in
  place for a restore, and filtering in the repos means no caller can forget to hide it.
- **Only the user deletes.** Agents close (which keeps the why) or archive, so the trash only holds the user's own
  deletes, and nothing an agent does can empty a task of its history.
- **Numbers are never reused.** A `#N` in a commit, a PR or a note should never point at a different task
  later, so the counter only goes up even after deletes.
- **Backlog, not Ideas.** Not everything in the first column is an idea: some are known to-dos, Jira
  tickets or GitHub issues. "Backlog" fits all of them, and the MCP tool became `add_to_backlog` with no
  `create_idea` alias, since an alias would keep the old word alive in agents' tool lists.
- **Manual is a flag, not a kind.** A third `kind` would have meant rebuilding the table and teaching every
  `kind === "task"` check about it, and a manual task wants everything a task has (epics, relations, columns).
  The flag only turns things off.
- **Moving between projects is explicit.** A drag across lanes isn't allowed; changing project is a field
  edit, so a mis-drop can't move work to another repo.

## Code map

| File                                        | What it does                                                                   |
| ------------------------------------------- | ------------------------------------------------------------------------------ |
| `apps/server/src/services/tasks.ts`         | `create`, `update`, `move`, `close`, `delete` / `restore` / `purge` (the trash), `addNote`, `resolveId`, search  |
| `apps/server/src/services/core.ts`          | `write` (transaction, events, publish) and `positionAmong`                     |
| `apps/server/src/services/projects.ts`      | Project resolution from a workspace path                                       |
| `apps/server/src/db/repos/tasks.ts`         | Task SQL (skipping trashed rows), `nextNumber`, `lane`, `resolvedBy`, the trash queries |
| `apps/server/src/db/migrations/042_task_trash.sql` | `deleted_at`, the trash's stamp |
| `apps/server/src/db/migrations/002_task_resolution.sql`, `003_task_number_counter.sql` | Resolution columns and the number counter |
| `apps/server/src/db/migrations/006_status_backlog.sql` | Renames the `idea` status to `backlog` (rebuilds `tasks`) |
| `apps/server/src/commands/actions/newTask.ts`, `taskChanges.ts` | `add_to_backlog`, `create_task`, `move_task`, `close_task`, `update_task`, `add_note` |
| `packages/contracts/src/schemas.ts`         | `TaskStatus`, `TaskStatusInput`, `TaskResolution`, `CloseTaskInput`, `MoveTaskInput`              |
| `packages/contracts/src/derive.ts`          | `deriveAttention`, progress, current step                                      |
| `packages/contracts/src/providers/sessionHealth.ts`   | `sessionHealth`: a session link's state, whatever runs it                      |
| `apps/web/src/components/task/NowCard.tsx`, `attentionFlags.logic.ts` | The panel's flags, their Dismiss, and the dismissed list |
| `apps/server/src/services/attention.ts`, `db/repos/attentionDismissals.ts`, `db/migrations/051_attention_dismissals.sql` | Dismissing and restoring flags |
| `apps/web/src/components/task/CloseTaskDialog.tsx`, `useTaskStates.tsx` | Closing and "Also resolved" in the panel           |
| `apps/web/src/components/task/TaskMenuDialogs.tsx`, `deleteTasks.logic.ts` | The delete confirmation and its Undo toast |
| `apps/web/src/components/settings/backup/RecentlyDeletedSection.tsx` | Settings → Tasks → Recently deleted and the retention setting |

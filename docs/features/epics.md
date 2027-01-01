# Epics

Board task: #7.

An epic groups the tasks of a large feature ("One-page checkout") that would otherwise be scattered across a
project's lane. It shows as a band across the columns its tasks are in, with a roll-up of how far they've got,
and agents can create epics, put tasks in them and see every task's state in one call.

## How it works

### An epic is a task

An epic is a `tasks` row with `kind = 'epic'`; its tasks point at it with `parent_id`
([ADR 0007](../decisions/0007-epic-is-a-task-kind.md)). So it has a `#N`, a description, labels, links (such
as the T3 thread coordinating it), notes and a Logbook like any task. What differs:

| Rule                                 | Enforced in                                                    |
| ------------------------------------ | -------------------------------------------------------------- |
| No plan: `set_plan`, adding a phase and creating one with a plan are refused | `noPlanOnEpic` in `services/plans.ts`, `create` in `services/tasks.ts` |
| No status of its own: `move` refuses a status change (reordering within the column is fine), except marking an integration epic merged ([Delivery](#delivery)) and reopening a closed one ([Closing an epic](#closing-an-epic)) | `move` in `services/tasks.ts` |
| Can be closed like a task, but not against one of its own tasks; its open tasks close with it ([Closing an epic](#closing-an-epic)) | `close` in `services/tasks.ts` |
| Can't be reviewed, and its PRs merging doesn't move it as it would a task (for an integration epic the merge of its own PR from the branch is an input to its derived status, [Delivery](#delivery)) | `reviews.openRoundIn`, `links.completeIfPrsDone`, `links.setSnapshot` |
| Epics don't nest                     | `create` / `update` in `services/tasks.ts`                     |
| A task and its epic share a project  | `epicFor` in `services/tasks.ts`                               |
| Can't be archived while it has open tasks | `update` in `services/tasks.ts` |
| Archiving it archives its Done tasks too; unarchiving brings those back | `archiveWithEpic`, `unarchiveWithEpic` in `services/tasks.ts` |
| An archived epic is never re-derived | `syncEpicStatus` in `services/tasks.ts` |
| Reopening or unarchiving one of its tasks unarchives it | `unarchiveEpicFor` in `services/tasks.ts` |

Errors are `VALIDATION` with a message that says what to do instead (plan the tasks, move the tasks).

### Status follows the tasks

An epic's status is derived from its tasks that aren't archived (`deriveEpicStatus` in
`packages/contracts/src/derive.ts`): the furthest-back status any of them is in, Done once every one is done or
closed, Backlog while it has none. It is stored on the row, so lists, filters and column counts read it like
any other status. The exception is an epic delivered through an integration branch, which is Done only once that
branch has also merged into the default branch: until then it stays in **Review** even with every task done
([Delivery](#delivery)). Integration epics already Done when this rule arrived are counted as merged by migration 038
(`integration_merged_at` set to when they finished), so they stay Done.

`syncEpic` in `services/tasks.ts` recomputes it in the same write whenever a task joins or leaves the epic,
changes status, is closed or reopened, archived or unarchived, moved to another project, or deleted, and when what
an integration epic waits for changes: a PR on it is linked, unlinked or changes state, its delivery changes, or it is
marked merged. A change
logs `status_changed` on the epic with `fromChildren: true` ("follows its tasks" in the Logbook) and
moves the epic to the end of its new column. A closed epic is the exception: it stays in Done (below).

### Closing an epic

An epic that won't be finished, or was delivered or duplicated elsewhere, is closed like a task: **Close as…** in its
menu, `close_task`, or `POST /api/tasks/:id/close`, with the same three resolutions and `byTask` rules
([task-lifecycle.md](task-lifecycle.md#closing-without-doing-it)), and not against one of its own tasks. It reuses the
task's `resolution` / `resolved_by_task_id` columns.

- **Its open tasks close with it**, as `wont_do` whatever the epic's own resolution, in the same write; each logs
  `closed` with `withEpic`. Tasks already Done keep how they finished. Each is closed through the service's `close`,
  so each gets what closing one task gets. The web app confirms
  first, listing them (`CloseEpicDialog` in `TaskMenuDialogs.tsx`); an agent is told to ask the user.
- **It stays in Done** while it has a resolution, whatever its tasks add up to (`syncEpicStatus`). That is what
  finishes an empty epic, one whose tasks are all archived (which would otherwise sit in Backlog), and an integration
  epic whose branch never merged: closing that one leaves the branch as it is, and its `closed` entry says so
  (`abandonedBranch`). A closed epic waits for no merge (`awaitingBranchMerge` is false): no waiting badge, no **Mark
  merged**, and agents are told its branch was left unmerged.
- **It reopens by itself** once it has an unarchived task that isn't done: one reopened, added, moved in or
  unarchived. `syncEpicStatus` clears the resolution and derives the status as usual, logging `status_changed` with
  `clearedResolution` and `fromChildren`. A closed epic with no open tasks stays closed.
- **Reopen** in its menu, or `move` on it out of Done (to any status), clears the resolution and re-derives it, so it
  may land in Done again when all its tasks are done; the log says it was reopened. An archived epic is unarchived
  first.
- Bulk **Close as…** on picked cards still skips epics.

### Joining and leaving

- `epicId` on create or update (uuid, `#N` or `N`) puts a task in an epic; `null` takes it out. Each change
  logs `epic_changed` on the task and `child_added` / `child_removed` on the epic.
- Pasting a Jira epic, a GitHub issue with sub-issues, or a GitHub milestone, as a new task's title makes the task an
  epic once its import finishes (`tasks.makeEpic`, logging `became_epic`), with its child issues as its tasks; a child already on the board
  in the project joins it. The only way a task becomes an epic; see [Issue import](issue-import.md#epics).
- Moving a task to another project takes it out of its epic, unless the same update names an epic there.
- Moving an epic to another project takes its tasks with it.
- `create_epic` creates the epic and adds its `tasks` in one write (`tasks.createEpic`), and refuses a task
  already in another epic rather than moving it.
- Renaming an epic republishes its tasks, whose cards and panels show its title.
- An epic is archived only once none of its tasks is open: an archived epic leaves the board, and its open
  tasks would show loose while still claiming it. Restoring an epic from a backup takes back only the tasks
  still in its project.
- Archiving an epic (`update`, so UI, REST and MCP alike) archives its unarchived tasks, all Done by then, in the
  same write: each gets the epic's `archived_at` and an `archived` event with `withEpic`. They aren't archived
  through `update`, which would re-derive the epic from its remaining tasks and drop it to Backlog. Unarchiving
  the epic unarchives the tasks with that same `archived_at` (`unarchived` with `withEpic`, at the end of their
  lane) and re-derives it; tasks archived on their own earlier stay archived, and so do leftover tasks Auto-archive
  archived one at a time (the match is on the stamp, so it is best effort). `archiveFinishedEpic` uses the same helper.
- `syncEpic` does nothing for an archived epic, which keeps the Done it left with. A task of an epic archived before
  this (its Done tasks stayed unarchived and still point at it) can be archived without moving the epic, and
  Auto-archive treats such a Done task as loose. There is no migration for these.
- **Bringing a task back unarchives its epic.** Reopening a task in an archived epic (`move` out of Done) or
  unarchiving it (`update`) unarchives the epic in the same write (`unarchiveEpicFor`), then `syncEpic` re-derives
  its status from the tasks that are unarchived. Otherwise the open task would show loose while still saying
  "in epic #N". The epic logs `unarchived` with `becauseTask` and `reopened`. Its other archived tasks stay archived
  (unlike unarchiving the epic itself). Archiving that task again doesn't archive the epic with it: the epic stays
  unarchived and, with no unarchived tasks left, drops to Backlog; archive it by hand if that isn't wanted. Creating a task in an archived epic, or moving one into it, is still refused
  (`epicFor`: "unarchive it first"). Both paths go through the tasks service, so the UI, REST and MCP share the rule.
- An epic is also a Sail scope: its settings apply to the tasks in it while it isn't archived, and are deleted
  with it ([Sail](sail.md#switches-and-scopes)).
- Deleting an epic either takes its tasks to the trash with it (same stamp, restored together) or leaves them loose
  at once, logging `epic_changed` with `epicDeleted` on each ([task-lifecycle](task-lifecycle.md#deleting)). Deleting
  a task logs `child_removed` with `deleted` on its epic.
- The roll-up (`rollup` on `TaskSummary`: total, done and a count per status) ignores archived tasks; the
  epic's detail (`children`) still lists them.

After commit, a changed task also sends `task.detail_changed` for its epic, whose panel lists the tasks'
cards (`flush` in `services/core.ts`).

### On the board

Each lane stacks its epic bands above the loose cards, oldest epic first (`buildLanes` in `board.logic.ts`):

- A band covers only the columns from its first task's to its last's (`bandSpan`); an empty epic sits in
  Backlog. Each band gets its own grid row, and its cells sit on the lane's columns through a CSS
  `subgrid`, so its cards line up with the loose cards below.
- The header shows `#N`, the title, a roll-up bar and `done/total`; clicking anywhere on it opens the epic's panel,
  except on its own controls (`opensFromHeader` in `EpicBand.tsx`; the title is the button keyboards and screen
  readers use). An epic with an
  integration branch then gets an info **integration** badge (`EpicBranchBadge`, also on the Done card; the tooltip names
  the branch, a click opens the delivery popover; epics delivering to main show nothing, nor do those whose branch has
  merged: the panel's branch button still says so). Its threads and
  sessions and the start button (`EpicActions.tsx`, the chips and `HandoffMenu` of a task card) come next, then the Sail button, which sets what Sail does for the epic's tasks. It
  folds to the header alone (`collapsedEpics` in the board view store, per browser). One column wide, the header
  takes two rows: the chevron and title, then the roll-up and `done/total` with the badge and buttons
  on its right. One or two columns wide, the count drops "done" and the badge is compact (**awaiting merge**, the full sentence in its tooltip).
- When the header is short of room, the threads and sessions give way: those that don't fit go behind a **+N** that lists
  them with their titles and statuses, in the order of [a card's links](board-layout.md#links-on-cards), so one waiting
  for the user is the last to be hidden, and the +N then has a warning dot. The row measures itself (`EpicLinks`, `fittingChips`) and always keeps room for the +N. The
  title keeps a least width and ends in "…", and the number and `done/total` are never cut or covered.
- While an agent works in one of the epic's own sessions, that session's badge [spins](board-layout.md#a-card-an-agent-works-on), or the +N it is
  behind. While the epic is folded and an agent works on one of its tasks, the header ends in a spinning robot.
- Drag and drop is per **row**: a project's loose cards, or one band (`Row` in `board.logic.ts`; the drag
  data carries `rowId`). Cards change status by dragging within their band, but not across a band's edge;
  that is refused like a drag into another project. While a band's card is dragged, the band covers every
  column so the card can go anywhere.
- Filters keep the tasks that match in their band, and all of an epic's tasks when the epic itself matches.
  `?epic=<id>` shows only that band, also when the epic has no tasks. With other filters that none of its tasks pass, the
  board says that nothing matches.
- Under bands, a lane with no loose cards hides its empty loose row.
- **A finished epic is a card, not a band.** Once an epic is Done, its band would sit above everything in Done and
  several of them would push the column down. So it drops into the lane's Done cell as one card (`EpicCard.tsx`),
  ordered with the other Done cards by when it finished (its `statusChangedAt`, which `syncEpic` sets). The card is
  the one-column band's header in card form: the chevron, icon, `#N`, title and quick Archive button, then the roll-up
  bar, `done/total` and its threads, sessions and start button (`EpicActions`).
  Clicking its header opens the epic's panel. The chevron unfolds its tasks inside the card (folded by default; opening
  one of them from elsewhere unfolds it). Those tasks are in `Lane.epicChildren`, not in the lane's cells, so
  they don't also show loose. The card has no Sail button (nothing is left to run; the panel keeps it) and
  can't be dragged. When a task leaves Done, the epic's status changes and the band comes back.
  Filters, search, column counts and the collapsed-column preview treat the card like any Done card; a filter
  that matches only a task inside it keeps the card, listing only the matching tasks. `?epic=` is the exception:
  filtering to a finished epic shows its band, since that filter is for looking at its tasks.

### In the panel

- An epic's panel shows its **Tasks** in a card under [Now](board-layout.md#now), which has no step for it (`EpicChildren.tsx`): the roll-up, then
  each task by status with its progress, current step, attention and live T3 thread. **Show on board** toggles
  `?epic=`: it sets it (switching from another epic's filter), and while the board shows this epic it reads
  "Showing on board", is pressed and clears it. **Add task** opens the palette with the epic preselected.
- A **Sail** button in the top bar switches automations on or off for the epic's tasks
  ([Sail](sail.md#switches-and-scopes); the band's header has the same button).
- **Run on** in the top bar (the chip reads "Run on engine", or "Run on" while it follows the project) chooses where
  the epic's tasks run: a machine,
  [Any machine](fleet.md#any-machine), [several](fleet.md#several-machines), or none to follow the project. A task's own choice still wins. It saves the
  choice only; nothing is handed over until a task starts. An epic starts with no choice: a task that becomes an
  epic drops its own machine (`makeEpic`), and migration 082 cleared any an epic kept from before. A task follows its
  epic's choice through the summary's `epicRunOn` (`taskRunsOn`).
- The status in the top bar is read-only (`Epic · Backlog`), and a row in Now says as what it was closed. Plan and
  Reviews are hidden (Reviews shows once Sail has reviewed the epic's own pull request); **Close as…** is offered, and **Reopen** once it is closed. The Done card shows the
  resolution after its roll-up.
- A task's panel shows its epic as a chip under the title, and **More actions → Epic** moves it into another
  open epic in its project, out of its epic, or into a new one.
- **New epic…** is in the command palette and the lane header, next to **Suggest epics** (below).
- The hand-off menu offers the epic's one prompt, the orchestrating prompt: **Copy prompt to start its tasks**,
  **New T3 Code thread…** and **New Claude Code / Copilot CLI session…**, the last two without the planning menu (see
  [Orchestrating](#orchestrating-an-epic)). The same menu is on the band header and the Done card, and it stays on a
  finished epic. The epic's **Sessions** section lists what was started, and the band and card show those that
  fit as chips, so a click goes back to the orchestrating session. `get_task` asks an agent running on an epic
  to link its own session, labelled "Orchestrating #N".

### Over MCP

- `create_epic` creates one, optionally with existing `tasks`, all checked before anything is written.
- `add_to_backlog`, `create_task` and `update_task` take `epic`; `list_tasks` filters by it.
- `create_epic` and `update_task` (on an epic) take `delivery`, with `deliveryBranch` for a branch that exists ([Delivery](#delivery)).
- `close_task` closes an epic and names the open tasks it closed with it; `move_task` out of Done reopens a closed
  one ([Closing an epic](#closing-an-epic)).
- `get_task` on an epic, and `epic_overview`, list its tasks by status with each one's summary line, live T3
  thread, latest note and newest activity: enough to monitor tasks however they were started. The epic's
  render explains that it has no plan instead of asking for one.
- List lines mark epics `[epic]` with their roll-up (and `integration branch epic/…` when it has one), and tasks in one with `in epic #N`. `board_overview`
  counts only tasks and lists open epics per project.

### Delivery

Board task: #123. How an epic's tasks reach the default branch (`tasks.delivery`, `tasks.integration_branch`,
`025_epic_delivery.sql`; only an epic has them):

- **Pull requests to main** (null, or `main` once someone chose it): each task opens its PR to the default branch
  and the user merges it. A task blocked by it becomes startable after that.
- **Integration branch** (`integration`): the epic has a branch, `epic/<number>-<slug>` (`epicBranchName`) or [one that
  existed already](#delivery-existing-branch). Its tasks
  start from origin's copy of it and open their PRs against it; Sail's Merge ready PRs merges each one
  there once it is reviewed and green, and keeps a draft PR from the branch into the default branch, which only the
  user merges ([Sail](sail.md); [its title](../guide/sail.md#merge-ready-prs) is a Conventional Commits
  header when the task PRs' are). It suits an epic whose tasks build on each other, which would otherwise
  stop at every merge.

`TaskSummary.delivery` is the epic's choice (null for tasks and for an epic nobody chose for), and
`TaskSummary.integrationBranch` its branch: on the epic, and on each of its tasks too, so whatever starts a task
reads it from the task, through `taskTarget`: a task's own [target branch](github-prs.md#target-branches) wins over
the epic's branch.

- **Switching.** `PUT /api/tasks/:id/delivery` (the panel's branch button next to the Sail button, and the
  bottom of the epic's Sail popover: `EpicDelivery.tsx`), `update_task(epic, delivery)` and
  `create_epic(delivery)` all go through `Integrations.setEpicDelivery`. Switching to integration first makes the
  branch. Cortex has no checkout, so it makes it on GitHub with its login there, the app or this computer's `gh` ([Cortex](cortex.md#github)); a project
  without a repository address is refused. `GitHost.ensureBranch` reads the repository's default branch and newest commit and whether the branch exists in one
  GraphQL query, then `createRef` makes it from that commit. The same rules hold: never the default branch, and never a branch
  of that name that was there before (the board made it for the epic, or it is [chosen as an existing one](#delivery-existing-branch)). Such a
  branch, and a refusal (not connected, not installed, an empty
  repository, a rule) leaves the delivery as it was, with the reason; `create_epic` still creates the epic and says why
  its delivery wasn't set. A machine that starts a run of one of the epic's tasks makes the branch in its own checkout
  if it is missing (`ensureEpicBranch` in `sail/epicBranch.ts`: fetch origin, then push `origin/<default branch>` to
  it; one already on origin is used as it is). Then
  `tasks.setDelivery` stores it, logs `delivery_changed` and republishes the epic's tasks.
- <a id="delivery-existing-branch"></a>**A branch that exists already.** `PUT /api/tasks/:id/delivery {delivery: "integration", branch}`, the Delivery menu's
  picker, or `deliveryBranch` on `create_epic` / `update_task`. It has to exist on the host and not be the default
  branch, another unfinished epic's branch or an open task's own, in any project of the repository. The board uses it as it is (`integration_branch_adopted`,
  `integrationBranchAdopted`): it never makes it again when it is gone, never deletes it, and Fix PRs never pushes to it. An open PR from it
  into the default branch is linked on the epic; Merge ready PRs opens a draft one only when there is none, or only ones that were closed or merged before the last
  of the epic's work went in, and writes the
  description only of one it opened itself (`describesPr`). One it opened that somebody closed is followed by another only
  once more of the epic's work has gone in. While one was closed, or merged before the last of the work went in, and the epic isn't Done, the
  poller looks for the one somebody opened after it and links it (`releasePrs.ts`): one merged since the epic's last work went in, even while a later release is
  open, else the open one. So the epic finishes with it whether or not Sail would open one. Without a repository on the project
  no pull request counts, and only **Mark merged into main** finishes the epic. Only pull requests of the project's own repository count, for this and for
  finishing, as other repositories have a `develop` too. **Sail merges the epic's reviewed and green tasks into it as
  into a branch of the board's**, with no flag on the task, so choosing `develop` here lets Sail merge there. An agent's
  choice takes back the approval of the epic's tasks that haven't started, and once one has started only the user can
  choose one. `branch: null` goes back to one the board makes; leaving `branch` out keeps the one it has.
- **Finishing.** An integration epic is Done only once all its tasks are Done **and** its branch has merged into the
  default branch; until then `deriveEpicStatus` gets `awaitingMerge` and holds it in Review. The board knows the branch
  merged when a PR linked on the epic whose head is the branch (`snapshot.headRef`) shows `merged` in the poller's
  snapshot (`epicBranchMerge` in `packages/contracts/src/delivery.ts`): Sail's draft PR, or one the user links by
  hand. No git is run for it. A branch that existed already merges more than once, so there only a PR into the default branch counts, and only one that
  merged after the last of the epic's tasks went into the branch (`epicPullRequest`): a release cut before that took only part of it.
  So a task's pull request read, linked or removed later re-derives the epic too (`syncEpicsOf` in `services/links.ts`).
  `TaskSummary.integrationMerge` carries `{ merged, by: "pr" | "manual" | null, pr }` for
  such an epic (null for any other). While all its tasks are Done and it hasn't merged, the band's integration badge
  reads **waiting for merge into main** (warning colour) until it goes with the merge, and the delivery popover names the PR (a link) or says to link
  one. The popover's line names the repository's default branch, as the epic's own PR has it, else as GitHub answers, else "the default branch". Its merge status names that PR's base instead (`epicMergesInto`), which may be another branch.
- **Its tasks stay in Done.** A task whose PR merged into the branch is finished, so it is Done while the epic waits in
  Review. Until the branch merges, its card and panel show an info **on epic branch** chip (`OnBranchChip`; the
  tooltip names the branch and says it isn't on main yet), `get_task` says "Delivery: merged into epic/…; not on the
  default branch yet", and a [follow-up](agent-handoff.md#follow-up-finished-tasks) on it starts from the branch
  (`codeBranch` in `delivery.ts`). All of these go once the epic merges; on a branch that existed already each
  task's go with the first release after its own merge, and work added to the epic later doesn't bring them back.
- **Marking merged.** For a merge with no PR to watch (Merge ready PRs is off, GitHub polling is off, or the
  branch merged some other way), **Mark merged into main** in that popover, or `move_task(epic, done)`, stores
  `integration_merged_at` on the epic (`integration_marked_merged` event) and `syncEpic` makes it Done (`status_changed`
  with `markedMerged`; a PR merge logs `mergedPr` instead). It is refused while the epic has open tasks or none, and for
  any epic that doesn't deliver through a branch; other status moves of an epic are refused as before. Changing the
  delivery clears the mark, and so does a task of the epic being open again (reopened, or added): the mark covered the
  branch as it stood, so the epic waits for a merge again once its tasks finish. On a branch the board made, a merge seen through the epic's PR stays on record (that PR did merge); Merge ready PRs doesn't open another PR once the epic's has merged, so that new work is delivered by hand. Unlinking the merged PR (or reopening a task) pulls a Done epic back to Review or the
  task's column, and a later merge or finish brings it back.
- **Going back** to main, or on to another branch, is refused once one of its tasks has started (`startedEpicTasks`: In Progress, Review, or
  Done without being closed), since their branches and PRs already target the epic's branch. A task with a target of its own doesn't
  count. An agent is refused any change of the branch
  when work on a task ever began, one moved back to Planned, archived or closed since included, the board's own branch too
  ([Changing it](github-prs.md#target-branches)).
- <a id="another-repository"></a>**Another repository.** The board owns the branch it made in the repository it made it in, and nowhere else: one of
  that name elsewhere may be somebody's. So an epic delivered through a branch can't move to a project of another repository
  (change its delivery to main first), and when its project gets another address, which may be the same repository
  renamed or a different one, `disownEpicBranches` marks the epic's branch as one that existed already. The change's `note`
  names them. A finished epic stays Done, and one whose branch existed already is looked at again
  (`syncEpicsByRepository`): a merge read while the project had no address counts once it has it back. `delivery_changed` notes the repository, so the board takes a branch found on
  GitHub for its own only if it made it there.
- **A fork's pull request is never the epic's.** Its branch may have the same name (`develop`, say), so the board skips a
  cross-repository pull request when it looks for the epic's own, and when it reads whether the branch was merged.
- **Starting tasks.** Start planned passes the branch as `workspace.prBase`; `taskHandoffPrompt` adds
  `targetBranchLine` to work and subagent prompts, and the orchestrating prompt says how the epic is
  delivered; `start_task_thread` defaults `baseRef` to the branch with `startFromOrigin`; the launch dialog opens
  on a new worktree from it (`initialWorkspaceChoice`). `get_task` shows a `Delivery:` line on the epic and its
  tasks, and `epic_overview` on the epic.
- **Asking the user.** `deliveryHintApplies`: an open epic with no delivery chosen whose open tasks block one
  another (two or more), or that has three or more Planned. Then `create_epic`, `set_plan` / `create_task` for one
  of its tasks and `epic_overview` add **Epic delivery not chosen**, which explains both options and tells the agent
  to ask the user and call `update_task(epic, delivery)` only once they answer (`deliveryHint`, `epicDeliveryHint`).
  Choosing either answers it for good.

### Orchestrating an epic

The point of an epic is to start its tasks together rather than one by one. Handing off an epic (the hand-off
menu, or `get_handoff_prompt` over MCP) gives the agent an **orchestrating prompt** (`taskHandoffPrompt` with
mode `orchestrate`, in `packages/contracts/src/handoff.ts`). The agent that runs it is the **orchestrator**:

1. It reads `epic_overview`.
2. It drafts plans for tasks still in Backlog, shows them to the user together, and once the user approves
   saves each with `set_plan` and moves it to Planned. No task starts before its plan is approved.
3. It works out which tasks can run in parallel and tells the user the order.
4. It starts each task by the first route the harness supports:
   - **T3 Code threads**, when `epic_overview` says T3 Code is available: `start_task_thread(task)` per task (see
     [below](#t3-code-threads)).
   - **Subagents** (Claude Code's Agent tool, Copilot CLI's subagents or the equivalent), one per task, each
     given `get_handoff_prompt(task, subagent: true)`, on its own git worktree and branch when they run in
     parallel.
   - **Manual**: the prompts from `get_handoff_prompt(task)` for the user to paste into new sessions.
5. It monitors through `epic_overview`, which shows what every route writes over MCP: progress, current step,
   blocked steps, review rounds and notes. It talks to a T3 thread with `message_task_thread`, to a subagent
   directly where the harness allows it, and to any other session through `add_note` on its task, which that
   session reads on its next `get_task`.
6. It runs the review loop for subagent tasks (below), and leaves an `add_note` handover on the epic.

The prompt names harnesses only as examples, so the same text reads right in any of them.

#### T3 Code threads

Cortex has no T3 Code of its own: T3 runs on the user's machines. `start_task_thread(task)`
(`apps/server/src/commands/actions/taskWork.ts`) does what the card's code hand-off does, without the dialog, on the machine
the task runs on: the one holding it, else its Run on (task, epic or project), else the Any-machine pick. `via: "t3"`
(the default) starts a T3 Code thread there through `launchT3TaskThread`, the unattended launch custom hand-offs use;
`via: "session"` starts a CLI session in tmux there (`harness`, default Claude Code), with the dialog's own defaults
for model, effort and worktree (`initialModel`, `initialEffort`, `initialWhere` in contracts `sessionLaunch.ts`). Both
build their input in `integrations/agents/taskLaunch.ts`, and the thread's `commandId` is fixed per task and per thread linked
so far, so a retry after a lost answer gets the same thread from T3 Code instead of a second one.

It checks, in order: the mode; that the user turned on **Let agents start threads** (`agentT3Threads`; a Sail run's
own board tools skip it, since the user turned that automation on); that the task is approved (`assertApproved`: an
agent's call never approves a task); its blockers; that no agent is at work on it (`agentAtWorkOn`; a follow-up is
exempt); then which machine takes it, with the launch's own machine check (`launchOn.startsOn`); and, on Cortex, that
the caller may reach a thread there (`threadCallerRefusal`: not an app added by hand, a machine at Ask or another
machine than that one; [mcp.md](mcp.md)). Anything refused
points at `get_handoff_prompt(task, subagent: true)` and the pasted-prompt route.

`epic_overview` reports the same thing from the same check (`startLine` in `commands/actions/epics.ts`): for each open task
left to start, whether T3 Code is available and on which machine, whether only a CLI session can start (the machine's
T3 Code isn't connected), or why it can't start now.

`message_task_thread(task, text)` still works: it posts into the task's
[implementing thread](agent-handoff.md#follow-up-threads) on the machine that has it, never into a follow-up the user
opened. With no such thread it is refused and says to leave an `add_note` instead. It uses the same
`message.dispatch` as the [review nudge](local-review.md), prefixed "From an orchestrating agent (sent through the
board)". Each call is a new message, so a retry can post it twice. It needs the same setting as `start_task_thread`.

While **Let agents start threads** is off, a coding agent's list of tools has neither
([mcp.md](mcp.md#tools-off-the-list)). The owner needs no setting: `tasks start` and `tasks message` in their own terminal always
work, and so does `message_task_thread` in [an app they talk to](mcp.md#the-connector). What the owner sends from a terminal is
passed on as they wrote it, and an app's message starts with "From the user, passed on by" and the app's name.

A Jira import run, which reads untrusted issue text, denies tools named with `message`, `dispatch`, `launch` or
`start` among its write verbs, so an injected instruction can't drive these tools.

T3 threads the user starts are top-level sessions, so they run their own review loop.

#### Subagent tasks

A subagent can't ask the user anything, and most harnesses don't let it start subagents of its own, which the
[review loop](local-review.md) needs. So a subagent gets its own variant of the work prompt
(`subagent: true`):

- when it needs an answer, it marks the step blocked with a note and reports back;
- when its `move_task` to Review opens a review round, it doesn't run the loop or open a PR: it reports the
  round number and stops;
- it ends with a short report for the orchestrator, and doesn't link a T3 thread (it has none of its own);
- the suggested model line goes to the orchestrator in `get_handoff_prompt`'s result, since only the
  orchestrator can choose the subagent's model.

The orchestrator then runs the loop for it. It reads the task first: when the board's own reviewer already
submitted the round and left blocking or major findings open, it goes straight to the fixes. Otherwise `start_review(task)` returns the brief of the round that is already
open (it doesn't open another), a fresh reviewer subagent in the task's worktree submits its findings, an implementer subagent in the
task's worktree fixes them and calls `resolve_finding`; the board opens the next round once the last blocking or major finding is resolved, and `start_review` returns its brief.
When the loop ends, the implementer opens and links the PR. If the board's own reviewer has already taken the round
(`start_review` says it is being reviewed), the orchestrator waits for it. The `move_task` result still describes
the loop to the subagent, so its prompt says to ignore that. Sessions the user started run their own loop.

### Suggesting epics

Grouping an existing backlog into epics by hand means reading every task. The lane header's **Suggest epics**
(a sparkles icon) hands that to an agent instead:

- **Copy prompt to suggest epics** works in any harness. There is no thread to start from here: a thread starts in
  a machine's T3 Code for a task that runs there, and a project's has no task.

The prompt (`suggestEpicsPrompt` in `packages/contracts/src/handoff.ts`) has the agent:

1. read the project's open tasks and its existing epics;
2. propose groups, each with a title, a one-line description and its tasks, including tasks that belong in an
   existing epic, and leave stand-alone tasks out;
3. wait for the user to agree;
4. call `create_epic(tasks: [...])` for new epics and `update_task(epic)` for existing ones.

It doesn't plan, start or move anything. Starting an epic's tasks is the epic's own hand-off.

On the server, a launch is for a task or a project (`launchContext` in `integrations/t3/t3.ts`). A project
launch has no suggested model and returns the thread instead of a link.

## Decisions

- **An integration epic isn't delivered until its branch is.** Without this, an epic whose tasks all merged into its
  branch read Done while nothing had reached the default branch, and Auto-archive could take it away with its PR still
  open. Review is the nearest honest column (the work is finished and waits on the user's merge), so no new status
  exists. The merge is read from the epic's PR rather than from git, so a board that can't run git still works, and
  the manual mark covers the cases where no PR is watched.
- **Derived and stored status.** Deriving keeps an epic honest without anyone moving it, and storing it
  means every list, filter and count works unchanged. The cost is that every change to a task's status,
  epic, project or archive state must call `syncEpic`.
- **Furthest-back open task sets the column.** An epic in Review whose last task hasn't started would claim
  more than it has done; the furthest-back task is where attention is needed.
- **Bands span only their tasks' columns.** From the user's sketch: the band reads as "this feature is
  between Planned and Review" at a glance, and short bands don't push the loose cards far down.
- **Subagents report back at a review round.** The alternative, letting each subagent run its own loop, fails
  in harnesses where a subagent can't start subagents; it would review its own work. The orchestrator has a
  subagent tool, so it runs the loop for all of them.
- **One orchestrating prompt for every harness.** The prompt describes routes in order of preference and names
  harnesses only as examples, rather than the board guessing which harness will receive a copied prompt.
- **Delivery is chosen, not inferred.** Integration delivery lets Sail merge into a branch and changes where
  every task's PR goes, so the board only ever asks (through the agent) and never switches by itself.
- **The board makes the branch, on origin.** Agents and T3 threads start from origin's copy, and Sail merges
  on GitHub, so a branch only in the user's checkout would help nobody; making it at the switch means a git
  problem shows up then, not when the first task starts. The server makes it through GitHub's API, from the default
  branch's newest commit; nothing brings the branch up to date with the default branch afterwards: the user merges it by
  hand, since a repository that merges epic branches with Rebase and merge may refuse one main was merged into.
- **A frame, not a colour.** An epic's band and Done card are told apart from task cards by shape (a 2px border at
  `foreground/14`, a larger radius, a faint fill on the header like a folder tab: `epicStyle.logic.ts`), not by a
  colour, since a coloured border would be read as the selection state (blue). A selected card inside a band keeps its
  blue border and fill against the neutral frame. A thin left accent bar in a colour hashed from the epic's title
  (`epicAccentHue`, skipping 195–285°) is built behind `EPIC_ACCENT_BAR`, off until the user has judged it; it has no
  per-epic override yet, which would need storing.
- **No dragging across a band's edge (yet).** A drop at a band's edge is easy to make by accident and would
  silently change the task's epic; the panel's Epic menu makes that change on purpose.

## Alternatives considered

| Option                                       | Why not chosen                                                                                       |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| A separate `epics` table                     | Duplicates numbering, links, notes, labels and the Logbook, which an epic needs as much as a task does  |
| Epics as a label                             | No roll-up, no description or links of its own, and nothing stops a task carrying two                |
| An epic as an ordinary card in its column    | Its tasks would be scattered around it; the band shows them together (a finished epic is the exception: it is a card in Done, with its tasks folded inside) |
| Nested epics                                 | Not needed for a feature-sized grouping, and every rule above would need a recursive version         |

## Code map

| File                                                   | What it does                                                          |
| ------------------------------------------------------ | --------------------------------------------------------------------- |
| `apps/server/src/db/migrations/009_epics.sql`          | `kind` and `parent_id` on `tasks`                                     |
| `apps/server/src/services/tasks.ts`                    | `epicFor`, `syncEpic`, joining and leaving, the epic rules            |
| `apps/server/src/services/summaries.ts`                | `parent` and `rollup` on summaries                                    |
| `packages/contracts/src/derive.ts`                     | `deriveEpicRollup`, `deriveEpicStatus`, `describeEpicRollup`          |
| `apps/web/src/components/board/board.logic.ts`         | Bands, rows, the `?epic=` filter (tested)                             |
| `apps/web/src/components/board/EpicBand.tsx`           | The band and its Sail button                                     |
| `apps/web/src/components/board/EpicActions.tsx`, `epicStyle.logic.ts` | The band header's and Done card's sessions and start button; the frame, header fill and accent bar (tested) |
| `apps/web/src/components/board/EpicRollupBar.tsx`      | The roll-up bar, shared by the band, the card and the panel           |
| `apps/web/src/components/board/EpicCard.tsx`           | The finished epic's card in Done, with its folded tasks               |
| `apps/web/src/components/task/EpicChildren.tsx`, `epic.logic.ts` | The epic's Tasks card; the Epic menu's options (tested)     |
| `apps/server/src/commands/actions/epics.ts`, `taskLists.ts`  | `create_epic`, `epic` arguments, `epic_overview`, `get_handoff_prompt` |
| `packages/contracts/src/handoff.ts`                     | The orchestrating prompt and the subagent work prompt                 |
| `apps/web/src/components/handoff/HandoffActions.tsx`, `T3LaunchDialog.tsx` | Suggest epics in the lane header; the dialog launching for a task or a project |
| `apps/server/src/commands/actions/taskWork.ts`                  | `start_task_thread`, `message_task_thread`                            |
| `apps/server/src/integrations/t3/t3Launch.ts`              | `autoLaunchSettings`: a launch without the dialog                      |
| `apps/server/src/mcp/format.ts`                        | `renderEpicChildren`, epic lines and events, `deliveryLine`, `deliveryHint` |
| `packages/contracts/src/delivery.ts`                   | `epicBranchName`, `startedEpicTasks`, `deliveryHintApplies`, `epicBranchMerge`, `awaitingBranchMerge` |
| `apps/server/src/sail/epicBranch.ts`              | Making the integration branch on origin                               |
| `apps/server/src/integrations/git/githubHost.ts`       | `ensureBranch`: making it on GitHub                                   |
| `apps/web/src/components/task/EpicDelivery.tsx`        | The Delivery control with its branch picker, the panel's branch button, `OnBranchChip` |

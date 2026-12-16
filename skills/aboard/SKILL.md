---
name: aboard
description: Track work on the user's local task board (kanban over MCP). Use when starting or resuming meaningful work in a repo, when an idea, follow-up or ticket to pick up later comes up mid-task, when writing an implementation plan, when splitting a large feature into tasks, when finishing steps, opening PRs, or ending a session. Covers the backlog, plans, epics, blocking between tasks, step progress, PR/ticket/T3 thread links and handover notes.
---

# Aboard (task board)

The user keeps a local kanban board of their work across projects. Columns: **Backlog → Planned → In
Progress → Review → Done**, one swimlane per project. You read and update it through the `aboard`
MCP server; the board updates live in the user's browser. Identify the project by passing
`workspacePath` = your current working directory; from a git worktree the board finds the main repo's
project. Unknown paths create the project automatically, and the result then starts with "Created a NEW
project": if the task belongs to a project the board already has, move it with `update_task(moveToProjectId)`.
Work that belongs to no code project (a document to update, something to review) goes in the **General**
project: pass `general: true` to `add_to_backlog` / `create_task` instead of `workspacePath`. Leaving the
path out never defaults to it, and work in a repo belongs in the repo's project.

A board can also run in the cloud; its server instructions say so when you connect. It can't see your folders, so
pass `repository` (the output of `git remote get-url origin`) wherever this says `workspacePath`. A folder with no
git remote is a project of its own there, known by its machine and folder, whose tasks run on that machine only:
`workspacePath` names it when you call through the board's server on that machine, which passes your calls on, and
`projectId` names it anywhere. What needs the
user's computer (threads, session transcripts, local review rounds of a task that runs on no machine, `update_step`'s
`images`) answers `NEEDS_RUNNER` there: don't retry it, and don't link your own session or thread. Put a UI change's screenshots in the PR instead.

The user may have connected two board servers: the boards on their computer (`aboard-local`, or `aboard` in older
setups) and their boards in the cloud (`cortex`). Each task is on one of them, and `get_task`'s **Board** line says
which: call a task's tools on the server it came from, as `#12` on one names nothing on the other.

In the cloud nothing starts on a task until the user has approved it. A task they create on the board is approved; any
other says **Approval: needed** in `get_task`, with where it came from, and waits until they start a thread on it
from its hand-off menu on the board (**New T3 Code thread**), or tell their connector yes. The **Start** next to a plan step
only marks the step, so don't send them there. Create tasks as usual, and pass `cameFrom: "email"` for one made from an email. Until an approved
task starts, changing its title, description, plan, project or machine takes the approval back, so make only the changes
the user asked for; step progress, notes, labels and the Sail flag don't. `NEEDS_APPROVAL` means the same: tell the user,
and don't start the work another way. Only the user's connector has `approve_task`: it says what the task is and where it
came from, and calls the tool, with the version `get_task` gave, only once the user has said yes to that task.

Tasks are referenced as `#42`, steps as `"2.3"` (phase 2, step 3). A task made on one of the user's connected
machines while the board couldn't be reached carries that machine's prefix, `#E7`: use it as written. A machine can
work for several boards, which may each have a `#12`: when a number is unclear there, the call is refused with each
task's id, so call again with the id of the one you mean. A link
to the board names a task in `?task=`, by number or uuid: for `http://127.0.0.1:4317/?task=351`, call `get_task("351")`
instead of opening the link. A task
can be set to run on one of those machines: `get_task` says `Machine: <name>` before it goes there and `Held by:
<name>` once it has (when the user picks the machine under Run on in the task's panel, when Sail starts it, or
for a Backlog task with the first session the user starts on it). An agent on a machine of a board in the cloud reads
and changes any task, as its calls go to the board (the machine keeps no copy of the task it runs), and gets
`UNAVAILABLE` while the board can't be reached: keep working on the code and try again later. On a machine of a board on a computer, a task the machine doesn't hold can be
read but not changed; if that stops you, ask the user to pick the machine there.
The choice is the user's: set or change it with `machine` on `create_task` / `add_to_backlog` / `update_task` (`null`
there follows the epic's choice, then the project's default) only when they name the machine, and never pick one
yourself. On a board in the cloud the user can also choose `"any"` (Any machine): the board picks a ready machine with
room as the task starts, and `get_task` says which one and why, or why it waits; pass it too only when they say so. That only says
where the task will run, and only until it starts. `list_machines` shows each machine with whether it is online and
ready, for when they ask or you ask them. A board in the cloud runs nothing itself, so there a task needs a machine:
when a result says it has none, ask the user which one, or whether the board should pick. Only the user pulls a task back or moves a started one to
another machine (by starting a session that writes code on it there); no tool does. On a board on a computer it moves
once its work is pushed; in the cloud it moves at once, and the old machine is told to stop and push. A finished task
(Done, Won't do or archived) comes back to the board by itself once nothing works on it there, and `get_task` then says
`Ran on: <name>`; in the cloud that machine also removes the task's worktrees that hold nothing unpushed, so push
before you finish. The user can also give a task to another machine when its own is lost. `get_task` then has a
`Branch:` line: go on on the branch it names and never push to the old ones it lists. On a board on a computer, what
the lost machine did after that isn't applied to the task; the Logbook has it, so read it and pick up what is missing.

The user can keep several boards on one server, such as one for work and one for personal things; its instructions name
them when you connect. You still have one connection, and each call goes to the board that has the task, folder,
repository or project it names, so keep passing `workspacePath` (or `repository`). Each board numbers its own tasks: a `#12`
that two boards have is refused, with the boards listed, unless you also pass the folder, the task's uuid or `board` (a
name or id). When the user or your first message names the board, pass `board` on every call. Results end with
`Board: <name>`: check it after you create something. When you don't know which board new work belongs on, ask the
user. A board's link has its id in it: for `http://127.0.0.1:4317/b/k3f9x2ab/?task=12`, call
`get_task("12", board: "k3f9x2ab")`. An archived board can be read, not changed. `list_boards` lists them; only the user
makes, renames, archives or deletes one. A board the user moved to another server stays behind read-only, and every
change to it is refused with the address it moved to: carry on there, once the user connects you to it. The user can
also move a project to another board of the same server: its tasks keep their uuids but may get new numbers there, and a
number from before the move is answered with where the task is now and its uuid. Carry on with the uuid.

## Workflow

1. **Orient.** At the start of meaningful work call `board_overview` (with `workspacePath`) or
   `list_tasks`. If the user's request matches an existing task, that's the one you're working on.
   To look back over a period instead (how did the week go, what keeps failing or stalling), call
   `board_logbook(since: "7d")`: it lists what finished, review findings, Sail runs and failures,
   stalls and notes, each section capped, with task numbers to open with `get_task`.
2. **Resume.** Before continuing an existing task, call `get_task`. It shows the plan with statuses,
   the current step, linked PRs/threads and the latest handover notes. Pick up from there. If it lists
   **Missing links**, add them now: the task's ticket and, if you're working on it, your own thread or session
   (see [Linking your session or thread](#linking-your-session-or-thread)). If it lists **Images** (a screenshot the user pasted into the
   text, shown there as `![..](attachment:id)`), open each file path with your file tools: they are often the bug.
3. **The backlog is cheap.** When something worth doing comes up mid-task (a bug you noticed, a refactor, a
   follow-up, a ticket for later), call `add_to_backlog` once and carry on with your current work.
   Don't derail.
4. **Plan before implementing.** A task can't leave Backlog without a plan. Use `set_plan` on an existing
   task, or `create_task` for new work (plan included, lands in Planned). A good plan has phases with
   3–8 concrete, verifiable steps each ("Add links table migration", not "Backend"). Put the approach
   and key decisions in `context`. Markdown checklists work too:

   ```markdown
   ## Phase 1: Data

   - [ ] Add migration for links table
   - [ ] Repository + tests
   ```

   Then `move_task` to `in_progress`.

   **Showing a plan to the user.** Some apps collapse everything but the last message of a turn once it
   ends, and question dialogs vanish once answered. So print the draft plan in full as its own message first
   (what you found, then the phases and steps, the context, tier and labels), and only then ask your
   questions, with your harness's question dialog if it has one. Never put the plan only inside a dialog or
   its option previews. Once the plan is saved, end the turn with a message that restates what was saved,
   making every tool call before it.

   **Planning several tasks at once.** The user can pick a project's tasks on the board and start one
   session that plans them all (a lane's **Plan tasks**). Its prompt lists the tasks and the planning skill
   to follow; `get_handoff_prompt(tasks: ["#3", "#4"])` returns the same prompt. Plan simple tasks as one
   set the user approves together, complex ones one at a time, and save each with `set_plan` before moving
   it to `planned`.

   Tag tasks with `labels` for the kind of work, e.g. `["ui"]`, `["backend", "bug"]`, on
   `create_task` / `add_to_backlog`, or later with `update_task` (which replaces the list). Reuse the labels
   `board_overview` lists rather than inventing near-duplicates. The user filters the board by them, and
   `list_tasks` takes a `labels` filter too.
   If a task you just planned has no labels (the `set_plan` / `create_task` / `get_task` result says so
   under **Missing labels**), suggest 1–3 to the user, preferring ones already in use, and wait for their OK
   before calling `update_task`.

   **Templates.** The user keeps task templates (Bug, Spike and Feature to start with, plus their own),
   each a starting point with a description, labels and a plan. `list_templates` (with `workspacePath`) shows
   them. Pass `template: "Bug"` to `add_to_backlog` or `create_task` to start from one: what you leave out
   is filled in from it (the title too, when it has a title pattern), what you pass wins, and labels you pass
   replace its labels. `add_to_backlog` keeps the task in Backlog with the template's plan copied in;
   `create_task` needs no plan of its own when the template has one, and lands in Planned. Use a template
   when one clearly fits the work; don't make one up. You can't create or edit templates; the user does that
   in Settings.

   When you write the plan, also set `suggestedModel` on `set_plan` / `create_task`: the tier the session
   that implements it needs, with a one-line `reason`. The user maps each tier to a model, and hand-offs
   from the board start on (or remind the user to switch to) that model.
   - `light`: small, well-specified work with an obvious approach (copy changes, a one-file fix, mechanical edits).
   - `standard`: a typical feature or fix across a few files that follows existing patterns.
   - `deep`: cross-cutting, ambiguous or risky work (architecture, migrations, concurrency, security).

   Change it later with `update_task` (`null` clears it). A suggestion is advice to the user: keep working on
   whatever model you are on.

   Sail, the board's own automation, can start Planned tasks by itself, but only the ones flagged for it. When Start planned tasks is
   on for the task (its epic, its project or the board), the `set_plan` / `create_task` result says **Sail flag not set**: ask the
   user whether to flag the task, and once they answer call `update_task` with `sail: "on"` or `"off"`
   (`"default"` clears it). Never set the flag on your own, since it lets an agent start on the task unattended.
   You can flag tasks, but you can't change Sail's own settings: only the user can.

   A task can also be marked **priority** (`priority: true` on `create_task` / `add_to_backlog` / `update_task`; `false` clears
   it): it shows in a lane above every project and Sail starts it before other planned tasks. Set it only when the user asks.

   A task can be a **manual task** (`manual: true` on `create_task` / `add_to_backlog` / `update_task`): a to-do
   for a person rather than code, such as an access request or a sign-off. It needs no plan, can't be flagged for
   Sail or auto-merge, and agents and Sail leave it alone: never work on one, hand it off or link a
   session or thread to it (`get_task` shows **Manual task: yes**, `list_tasks` tags it `[manual]`). When your work waits on
   something only a person can do, add it as a manual task and pass it as `blockedBy` on your task.

   A task can have a **due date** (`dueDate: "YYYY-MM-DD"` on `update_task`; `null` clears it). Set it only when the user
   gives you a date; never invent one.

   And it can be allowed **auto-merge** (`autoMerge: "on"` on `create_task` / `add_to_backlog` / `update_task`;
   `"off"` or `"default"` takes it back): then `merge_task_pr(task)` may merge its one open PR into the default
   branch. Set it only when the user says so. The board refuses the merge, with the reason, until the task is in
   Review, its local review and Sail's reviews (every reviewer's) are finished and clean, nobody requested changes, its checks pass
   and it merges cleanly, and while another agent, a Sail run, a hand-over or a machine the task was taken back from is
   still at work on the task (it names which).
   Pass `self` with every id you linked yourself by (your session id and, in T3 Code, your thread id), or your own
   turn counts as an agent at work. Only ever your own ids.
   Fix what it names or wait; never merge with `gh` or `git` instead. When several flagged
   tasks are ready, merge one at a time so the rest don't conflict. Where the user has switched on Sail's
   **Merge ready PRs** with **Into main**, Sail merges flagged tasks by itself once they pass that same check,
   so you needn't call it.

   When a Sail run on a task failed or was cut short (a review or a start a board restart interrupted),
   `retry_sail_run(task)` hands it back to Sail, which acts again on its next pass if there is still
   work. Retry once the cause is gone, and never push an empty commit to re-trigger a review.

   When the user asks for an automation of their own ("every morning, triage new defects", "when a PR merges,
   ..."), `draft_automation(automation, note)` writes it as a draft in the shape of a shared automation file and
   returns a link to its import page. It saves nothing that runs: the user reviews it there, confirms any script,
   fills in its inputs and tool slots, and imports it in Preview (it records what it would do; a check script runs for
   real) until they turn it on. Give them the link and never say it is set up. To change one of their custom
   automations, pass `replaces` (its id or name) with the whole new version: they apply it from a before/after diff
   and it keeps its id, switches and run history.
   A refused draft lists every problem with where it is; fix them all and call again. Before you write one, use the
   `aboard-automations` skill if it is installed: it covers the triggers, actions, variables, inputs, tool slots and script
   contract, and how to test a script and hand the draft over.

   On a board in the cloud there is no draft and no import page. `draft_automation` saves a new one switched **off**, and a change
   beside the one it replaces, and neither runs until the user says yes on its page or to their connector. Pass
   `projects`, and the tools and inputs they named, as there is nowhere to fill them in later. It runs on one of their
   machines. `get_automation` reads one. Only the connector has `approve_automation`: it says in plain words what the automation
   does, when, where, and that it runs a command or script on their machine if it does, and calls the tool, with the version
   `get_automation` gave, only once the user has said yes to that automation.

5. **Keep steps current.** `update_step` to `in_progress` when you start a step and `done` as soon as
   it's finished: one call per step, the moment it changes, never saved up for the end of a phase. The
   board shows your progress live, so doing steps 3.1 to 3.4 and then marking all four done at once
   leaves it showing nothing happened. Use `blocked` (with `appendNotes` explaining why) or `skipped` when
   appropriate. Before asking the user a question and waiting for the answer, mark the current step
   `blocked` with a note saying what you need; set it back to `in_progress` once answered. Found more
   work? `add_steps`.

   If steps can only be verified together, still mark each `in_progress` as you start it and `done` once
   it is written, and make testing its own step. For example: `update_step(task, "3.1", "in_progress")`,
   write it, `update_step(task, "3.1", "done")`, then the same for `3.2`; not one `update_plan` at the end.
   Tool results say when no step is in progress, when the plan hasn't changed for a while, and when a
   task reaches Review with steps still open; follow them.

   **UI work needs a screen capture.** When a task changes what the user sees (components, styles, layout, or
   the `ui` label), its plan has a **Screen capture** step; if it doesn't, `add_steps` one (and move it ahead of any
   review or PR step with `update_plan`). Do it for real: open the changed surface in a browser, in each state you introduced (menus open,
   warnings showing, a narrow phone width where the layout can change), save the screenshots as JPEG or WebP at
   a sensible width (each must be under 5 MB), and look at every one. Fix whatever looks wrong and capture
   again before moving to Review. Attach them in the same call that finishes the step:
   `update_step(task, "4.2", status: "done", images: ["/abs/path/menu-open.jpg", ...])` (absolute paths, up to
   10, PNG/JPEG/WebP/GIF; a bad path attaches nothing). They show under the step and in `get_task`'s Images.
   A capture you didn't look at doesn't count; moving a `ui` task to Review without screenshots draws a
   warning, and the reviewer checks them.

   Several things to change at once (add notes, move a step, rename a phase)? One `update_plan` call,
   with `steps: [{step: "2.3", notes: "…"}, …]`; labels refer to the plan as it was before the call.
   Don't use it to catch up on statuses.

   **`set_plan` replaces the whole plan.** Every phase or step you don't pass back with its id is deleted,
   with its status and notes. Use it to write a plan or deliberately rewrite one, never to update a few
   steps. A call that would delete steps with progress (any status but `todo`) or notes, or a whole phase while keeping
   other steps, is refused with `CONFLICT` unless you pass
   `allowDeletes: true`; when it deletes anything, the result lists it.

6. **Link on creation and pickup.** Link the task's ticket when the task is created: pass its key in
   `links` to `create_task` / `add_to_backlog`, or call `link`. Keys in the title may be linked
   automatically; if a link is wrong (a key that is no ticket), `unlink` it. Link your own session or thread when you start work (see below). `link` PR URLs
   as soon as the PR is open (with local review on, only after the review loop ends, see step 7); GitHub PRs show live checks/review state on the board. `link` is
   idempotent, so linking twice is harmless.
7. **Status transitions.** `in_progress` while implementing → `review` when the work is done → `done`
   when merged or verified. If `move_task` returns `PLAN_REQUIRED`, call `set_plan` first. If the move to
   `review` says a local review round is open, run the review loop (below) **before** opening the PR, and
   open it when the loop ends; otherwise open and link the PR, then move to `review`.
8. **Close what's already handled.** If a task was delivered by another task, duplicates one, or is no
   longer wanted, `close_task` it with resolution `completed` / `duplicate` (plus `byTask: "#N"`) or
   `wont_do`. It moves to Done without a plan and the other task shows it also resolved this one. Don't
   archive these: archiving hides the card and loses why it was closed. Agents can't delete tasks: when the
   user wants one gone, they delete it on the board.
9. **Ask for the user when you need them.** `request_attention(task, message)` flags a task under Needs
   attention and sends the user a notification. Use it when you can't go on without them or they should look at
   something: you are blocked, unsure, found a problem, or have work ready to review or approve (and when the user
   has told you to, e.g. "after writing the plans, ask me to review them"). Say exactly what to look at and what you
   need, in a sentence or two. Don't use it for progress (that is `add_note`) or when nothing is for them to act on:
   every call interrupts them. A new request replaces the standing one; `request_attention(task, clear: true)`
   takes it off once the problem is gone or the user has answered.
10. **Hand over.** Before ending a session, `add_note` with what you did, what's left, gotchas and the
    exact next action. The next agent starts from `get_task`.

## Writing descriptions and context

The board renders task descriptions, plan `context` and notes as GitHub-flavoured Markdown, and the task window
gives them room. Where a description or context has more than a few lines, some structure helps the user scan it:

- `##` headings for sections (Why, Scope, Approach, Open questions).
- Lists and `- [ ]` task lists.
- Tables, for comparisons or a list of findings. Cells wrap, so prose in a cell is fine.
- Fenced code blocks with a language, for commands, paths and snippets.
- GitHub alerts, for the one thing a reader must not miss:

  ```markdown
  > [!WARNING]
  > The migration rewrites every row; back up first.
  ```

  The types are `NOTE`, `TIP`, `IMPORTANT`, `WARNING` and `CAUTION`; the marker goes alone on the first line.

- `#N` links to task N, and footnotes (`[^1]`).

Use only what suits the task. A one-line backlog item stays one line.

## Epics

An epic groups the tasks of a large feature (say "One-page checkout") in one project. On the board it is a
band across the columns its tasks are in, with a roll-up of how many are done.

- `create_epic` makes one; pass `tasks: ["#4", "#5"]` to group existing tasks straight away.
- Put new tasks in it with `epic: "#N"` on `create_task` / `add_to_backlog`. Move a task in, across or out
  with `update_task(task, epic: "#N")` or `epic: null`. Moving a task to another project takes it out of its
  epic. Epics don't nest.
- An epic has **no plan and no column of its own**: `set_plan` and `move_task` refuse it (`move_task` takes one move, below). Its
  status follows its tasks (the furthest-back open one sets it; Done once they all are), so plan, move and
  review the tasks.
- An epic that won't be finished, or was delivered or duplicated elsewhere, can be **closed** with `close_task`
  like a task (not against one of its own tasks). Its open tasks are closed with it as `wont_do`, so ask the user
  first. It stays in Done until one of its tasks is open again (reopened or added), which reopens it;
  `move_task` out of Done reopens it too. Closing an integration epic leaves its branch unmerged.
- `epic_overview` (or `get_task` on the epic) lists each task with its status, progress, current step,
  anything needing attention, its live T3 thread, latest note and newest activity. `list_tasks(epic: "#N")`
  lists just its tasks.
- **Orchestrating** an epic means starting its tasks in other sessions and seeing them through. The user
  usually hands you the epic's orchestrating prompt; follow it. When `epic_overview` says T3 Code is available,
  `start_task_thread(task)` starts a task in its own T3 thread and worktree, and `message_task_thread` talks to it.
  Otherwise `get_handoff_prompt(task)` gives the prompt
  for a session the user starts, and `get_handoff_prompt(task, subagent: true)` the one for a subagent you
  start. Draft plans for Backlog tasks, get the user's approval, then `set_plan` and move them to `planned` before starting them.
- **Delivery**: an epic's tasks are delivered through **pull requests to main** (the default: each task's PR
  goes to the default branch and the user merges it) or an **integration branch** (`epic/<number>-<slug>`:
  the tasks start from it and open their PRs against it, Sail merges each one there once it is reviewed
  and green, and the user merges the epic's single PR into the default branch). An integration epic stays in
  **Review** after its tasks are all Done, until its branch has merged into the default branch: the board sees
  that from the epic's PR linked on it, and `epic_overview` says what it waits for. Only when the user says it
  merged some other way, `move_task(epic, done)` marks it merged. When a result says **Epic
  delivery not chosen**, ask the user which they want, then `update_task(epic, delivery: "integration" | "main")`;
  never choose unasked. Going back to main is refused once a task has started.
- **Working a task of an integration epic**: `get_task` shows a `Delivery:` line. Branch from
  `origin/<epic branch>`, open your PR against it (`gh pr create --base <epic branch>`) and don't merge it:
  Sail does, and never into the default branch.
- **Suggesting epics**: when asked to group a project's tasks into epics, propose the groups first and only
  `create_epic` / `update_task(epic)` the ones the user agrees to. Don't plan or start the tasks.
- **If you are a subagent** working one of an epic's tasks: you can't ask the user anything, so mark the step
  blocked and report back when you need an answer. When `move_task` to `review` opens a review round, don't
  run the loop or open the PR; stop and report the round. The orchestrator runs the review: `start_review`
  gives it the open round's brief.

## Blocking

Tasks can wait on each other, including across projects. "A blocks B" means B isn't ready until A is **Done**
(any resolution counts, so a `wont_do` blocker stops blocking). On the board a blocked card shows a lock, and
hovering a card draws green lines to the tasks it unblocks and red lines to its blockers.

- Set blockers with `blockedBy: ["#4"]` on `create_task` / `add_to_backlog`, or `addBlockedBy` /
  `removeBlockedBy` on `update_task`. The other task's `Blocks` list follows. Epics can block and be blocked.
- `get_task` lists **Blocked by** (with each blocker's status) and **Blocks**; `list_tasks` and `epic_overview`
  add "blocked by #N" to blocked tasks.
- **Don't start a blocked task** (`move_task` to `in_progress`, or a session for it). Tell the user what it waits
  on, or work on a blocker first. When the last blocker reaches Done the task is ready.
- A relation that would make a cycle is refused with the chain in the error. Archive-and-forget doesn't free a
  task: an archived blocker that isn't Done still blocks, so close it with `close_task` or remove the relation.
- Record a dependency when you notice one while planning (the task needs another task's migration, API or
  decision), instead of only writing it in the plan.

## Suggesting changes to prompts and skills

The review and planning skills the user chose, and their custom automations' prompts, steer every agent the board
starts. When you have evidence that one of them misleads agents or wastes their time (reviews missing the same kind of
bug, a prompt that keeps sending agents the wrong way), suggest a change instead of editing it:

1. `list_editable_prompts` lists what can be changed, each with a `target` key and where it is used.
2. `get_editable_prompt(target)` returns the current text and its `hash`.
3. `suggest_change(target, baseHash, proposed, rationale, evidence)`: `proposed` is the whole new text. Change
   only what your evidence supports and prefer removing or tightening text to adding it; `rationale` says what
   goes wrong and how the change fixes it; `evidence` lists task refs (`"#42"`) and URLs.

The user reads the diff in Settings and accepts or rejects it; nothing changes until then. A `CONFLICT` means the
text changed since you read it: read it again and rework your change. A newer suggestion for the same target
replaces your open one. Never edit those skill files yourself, and never ask the user to accept a change unseen.

## Local review

The user can turn on automatic local review (globally, or per task). Then moving a task to `review`
opens review round 1, and the `move_task` result tells you what to do. In short:

1. Start a **reviewer subagent with fresh context** and give it the reviewer brief from the result. Wait
   for it; it records its findings on the board with `submit_review`. When the user chose a reviewer model,
   the instructions name it (for Claude Code, the `model` to pass to the Agent tool): start the reviewer on it.
2. `get_task`, fix every open **blocking** and **major** finding (minor and nit too when cheap), and mark
   each with `resolve_finding`: `fixed`, or `wont_fix` with a note saying why. Findings are labelled
   `R<round>.<n>`, e.g. `R1.2`. A finding titled "Needs a person: …" is the user's to settle, not yours:
   don't answer it in the files or the task; mark it `wont_fix` saying it waits for the user, and list it
   in the PR description.
3. If the round raised blocking or major findings, the board opens the next round itself when you resolve
   the last of them; `start_review` returns its brief. Repeat with a new reviewer. Stop when a round comes
   back clean or the round limit is reached (the board refuses further rounds).
4. **Never open the PR before the loop ends**: Sail's PR review waits for the loop, and a PR opened
   early is reviewed on GitHub while you are still fixing. **Always open the PR and link it** once it ends, unless the user said not to: also at the
   round limit, with any findings still open listed in the PR description. If the task already has a PR
   (a re-review after feedback), push to it instead of opening another. A review that ends without a
   PR leaves the user with nothing to look at; `get_task` lists the PR under **Missing links** until one
   is linked.

If you are the reviewer: don't edit files, review the branch's changes against the task, and finish with
`submit_review` (an empty findings list when the change is clean). If you can't start subagents, do the
review as a separate pass yourself and `submit_review` with actor `self-review`.

## Linking your session or thread

Link your own session or thread when you create a task you will work on or start planning or implementing one, not when you only read, note, triage or move one.
`set_plan` and `move_task` to `in_progress` remind you how, and `get_task` asks on a task already in progress. Linking
again is harmless, even when someone else's thread or session is already linked, and a task can have several. A
thread or session the board started says so in its first message.

**T3 Code.** Get your thread id from the T3 tool `t3_thread_configure` (call it with no arguments; threadId is in its result), else from
the T3 references attached to this conversation's messages, only one that identifies the thread you are running in, not a thread someone mentioned, then:

```
link(task: "#42", value: "<thread id>")
```

The board adds the environment and checks the thread exists. If the board refuses the bare id, call the T3 tool t3_environment_read and retry with link(t3Thread: {environmentId, threadId}). When creating a task you will work
on, pass the same id in `links` on `create_task`, `add_to_backlog` or `create_epic`.

**Claude Code, Codex, Antigravity** (inside T3 Code too, as it lets the user continue in a terminal, except
Antigravity: inside T3 Code, when `$T3CODE_THREAD_ID` is set, it links only its T3 thread, never an agentSession). The
user can reopen the session in a terminal later and, for Claude Code and Antigravity, see from the board whether it is
still running:

```
link(task: "#42", agentSession: { harness: "claude-code", sessionId: "<uuid>", cwd: "<your cwd>" }, label: "Implementing #42")
```

Read only the variable named for your host; never list your environment.

On a host not listed here, if your session or thread has a URL, link(value: "<url>", label: "<what this session does>").

If nothing works, carry on with the work, say in your reply what you tried, and record the same with add_note; never guess an id or use request_attention for it.

- `label` is the name the board shows for the session, so say what it does: "Implementing #42", "Planning #42", or "Orchestrating #42" when you run an epic.
  Linking the same session again with a new label renames it (when the work changes). A subagent (a reviewer, say)
  has the same session id as the session that started it: only the main session links, and a subagent must never
  link or relabel it.

- Claude Code puts the id in `$CLAUDE_CODE_SESSION_ID`, Codex in `$CODEX_THREAD_ID` (harness `"codex"`),
  Antigravity's agy in `$ANTIGRAVITY_CONVERSATION_ID` (harness `"antigravity"`). Read that one variable with the shell
  (`echo $CLAUDE_CODE_SESSION_ID`); never guess it.
- `cwd` is the absolute path you are working in.
- A session the board started from a task's hand-off menu says so in its first message: a Claude Code session is
  linked already, while a Codex or Antigravity session is asked to link itself (the board can't give either an id).
- To audit how a task went (what was asked, what ran, where it went wrong), `get_session_transcript(task)` reads a
  condensed, redacted transcript of the newest Claude Code session linked to it, a page at a time (pass `offset`
  for the next page, `session` for another one).

## Setup

The server runs locally on port 4317. Register it once:

```sh
claude mcp add --scope user --transport http aboard http://127.0.0.1:4317/mcp
# Codex
codex mcp add aboard --url http://127.0.0.1:4317/mcp
# Antigravity's agy
agy mcp add --type http aboard http://127.0.0.1:4317/mcp
# GitHub Copilot in VS Code (or .vscode/mcp.json: servers.aboard = {type: http, url})
code --add-mcp '{"name":"aboard","type":"http","url":"http://127.0.0.1:4317/mcp"}'
```

Install this skill from the board's Settings (Board skills, under Claude Code, Codex or Antigravity), which keeps it
(and `aboard-automations`, for writing custom automations) in step with the app, or copy the folder to
`~/.claude/skills/aboard/`.

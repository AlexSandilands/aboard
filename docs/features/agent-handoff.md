# Handing tasks to agents

Board tasks: #9, #185 (threads on a machine). Verified against T3 Code 0.0.46 (nightly, October 2026).

The board tracks work, but the work itself happens in an agent harness: Claude Code, Copilot, T3 Code and
similar. This document covers how a task on the board becomes a running agent session, and how that session
finds its way back to the task.

## How it works

### How the board and a harness talk to each other

There are two directions, and they use different channels.

**Agent → board: MCP.** Every agent session talks to the board through the MCP server at
`http://127.0.0.1:4317/mcp`. The agent reads the task (`get_task`), writes the plan (`set_plan`), updates
steps, links PRs and leaves handover notes. The skill in `skills/aboard/` teaches agents that workflow.
This direction works with any MCP-capable harness and needs no configuration on the board's side.

**Board → agent: a hand-off.** Starting a session is the harness's job, so the board can only help in a
harness-specific way. It offers two levels:

| Hand-off                                                        | Works with                                 | What the board does                                                                                                                              | What you do                                                                                   |
| --------------------------------------------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| **Copy prompt**                                                 | Any harness with the MCP server registered | Copies a ready-to-paste prompt                                                                                                                   | Open a session, paste, send                                                                   |
| **New T3 Code thread**                                          | T3 Code, with a token set                  | Creates the T3 thread, starts the agent and links the thread to the task                                                                         | Pick model and workspace, press Send                                                          |
| **New Claude Code / Codex / Copilot CLI / Antigravity session** | The CLI installed (PATH or Settings)       | Makes a worktree (or uses the task's), opens the CLI in a terminal with the prompt and links the session (Codex and Antigravity link themselves) | Pick model and workspace, press Send ([agent sessions](agent-sessions.md#starting-a-session)) |

Both hand-offs send the same kind of prompt, so the agent behaves the same either way. The user's own saved prompts
start the same threads and sessions with a prompt of theirs instead: see [Custom hand-offs](#custom-hand-offs).

### The hand-off prompt

The prompt is deliberately short. It points the agent at the task rather than copying the task's content,
so the agent always reads the current plan and notes from the board:

- the task reference (`#9 Easier way to hand an idea…`) and its board link (`<board>/?task=<id>`);
- "call `get_task` on the board's MCP server and follow the board's skill";
- for T3 launches, a note that the thread is already linked to the task, so the agent shouldn't link it again;
  otherwise, a request to link the Jira issue and, in T3 Code, the agent's own thread. Task results also
  list any **Missing links** until they are added.

It is built by one pure helper in `packages/contracts` (`taskHandoffPrompt`), so the copy button and the T3
launch can't drift apart.

#### Plan with me

A task in Backlog usually needs a conversation before it needs code. The **Plan with me**
option switches the prompt to a planning brief:

- the task has no plan yet, and the user wants to shape the plan together;
- explore the task and the relevant code, then ask clarifying questions;
- propose phases and steps, and wait for agreement;
- only then call `set_plan` and move the task to Planned. Don't implement anything.

The option only changes the prompt. T3 threads always start in T3's default interaction mode: T3's own plan
mode is a legacy beta behind a client setting the board can't read, and a thread started in it could be left
with no visible way to switch back. The option is on by default for tasks in
Backlog or without a plan, and off otherwise. The copy button offers "Copy prompt" and "Copy planning prompt".

#### Suggest epics (projects)

A project has two hand-offs in its lane header. The first is **Suggest epics**, as a new T3 Code thread or a copied prompt. An
agent proposes epics for the project's open tasks and creates the ones the user agrees to. The launch dialog is
the same, without **Plan with me** or a task to link
([epics.md](epics.md#suggesting-epics)).

#### Plan tasks (several tasks at once)

The second, **Plan tasks…**, starts one session that plans several of the project's tasks with the user. Ctrl/⌘-click
picks cards on the board (`useBoardPick` in `state/ui.ts`, not persisted; a plain click on a card or Esc drops the
pick, and a Ctrl/⌘-press never starts a drag), and the button shows how many of the lane's cards are picked. Any card
can be picked (a task card, not an epic), since the pick also drives the card menu's bulk actions (see
[board-layout.md](board-layout.md#the-card-menu)); only the plannable ones count here. Its menu
offers a new T3 Code thread, a session for each installed CLI, or the prompt to copy; each opens a picker
(`PlanTasksDialog`) listing the tasks a planning session can take, with the picked ones ticked. Those are the open
tasks still in Backlog or without a plan, never an epic (`planTaskProblem` in contracts, which the server checks too);
one session takes up to 50 (`isPlannable` in `boardSelection.logic.ts` filters the pick down to them, for the button's count
and the picker's ticks). The card menu's **Plan with an agent** offers the same menu (`PlanTasksMenuItems`) for the
picked cards.

The prompt (`planTasksPrompt` in `packages/contracts/src/planPrompt.ts`) lists each task with its `get_task` call and
says how to plan: the built-in **aboard-plan** skill's text (`BUILTIN_PLAN_SKILL_BODY`, shipped as
`skills/aboard-plan/SKILL.md`; a test keeps them identical), or a pointer to the skill chosen in Settings → Tasks →
Planning or, per project, under Settings → Projects → This project's overrides (`planSkill`, the same shape as the review skill; the project's wins).
The skill has the agent research each task, print the draft plan before asking anything, approve simple tasks as a
set and complex ones one at a time, then save each (`set_plan` with a tier, labels, `move_task` to planned) and ask
about the Autopilot flag. It ends each turn by restating what was saved, since T3 Code folds every message of a
finished turn but the last.

- **T3 Code**: the launch dialog, without **Plan with me** and starting in the project's checkout (planning writes no
  code). `POST /api/projects/:id/plan-thread` checks the tasks before anything starts, starts the thread titled
  "Planning #3, #4: <project>" and links it to every task.
- **Claude Code, Codex, Copilot CLI or Antigravity**: `POST /api/projects/:id/plan-session` opens the CLI in the project's checkout and
  links the one session to every task, labelled "Planning #3, #4"
  ([agent-sessions.md](agent-sessions.md#starting-a-session)).
- **Copy prompt** copies it for any harness; that agent links itself to each task.

Agents get the same prompt from `get_handoff_prompt(tasks: ["#3", "#4"])`, which is also where a CLI session's short
prompt sends it when the full one can't go on the command line.

#### Orchestrate (epics) and subagents

An epic has no plan of its own, so it gets a third prompt, mode `orchestrate`: start the epic's tasks in other
sessions (subagents, or prompts for the user to paste), plan the unplanned ones with the user first, monitor
them and run the review loop for subagents. It is the only prompt an epic offers. A work prompt can also be
built for a **subagent** of that orchestrator, which reports back instead of asking the user or running its own
review loop. Both are described in [epics.md](epics.md#orchestrating-an-epic).

An orchestrator in any harness can also start an epic's tasks in T3 Code threads itself, with
`start_task_thread`. That is the launch below without the dialog: [epics.md](epics.md#t3-code-threads) says what it
picks instead.

#### Follow-up (finished tasks)

A task in Done still has a hand-off menu, to start a session that tests, investigates or fixes something about the
finished work. Its prompt is mode `followup` (the default, and the only prompt, for a Done task; never for a
subagent or an epic; also allowed on a task in Review): read the task with `get_task`, where the code is (its PRs;
the epic's integration branch while the task's code is only there, see
[epics.md](epics.md#delivery); else the default branch), then ask the user what they want. It must not move the
task, change its plan or reopen it; new work becomes a backlog task once the user agrees, and a fix the user asks
for goes on a new branch and PR linked to the task (against the epic's branch while the code is only there, so the
PR doesn't carry the unmerged epic to the default branch).

- The menu offers **New T3 Code thread…**, **New … session…** and **Copy follow-up prompt**; the dialogs have no
  Plan with me, and start their worktree from `origin/<epic branch>` while the code is only there
  (`useFollowupEpicBranch`, `unmergedEpicBranch`).
- A thread started this way is linked with `role: "followup"`, like any thread opened from the card on finished work,
  so board messages keep going to the thread that did the work. The prompt asks the agent not to link a T3 thread
  itself, since an agent-made link has no role. A CLI session is labelled "Follow-up on #N".
- `start_task_thread(task, mode: "followup")` does the same over MCP, beside a thread still busy on the task.

Agents get the same prompts over MCP with `get_handoff_prompt(task, mode?, subagent?)`, which defaults the mode
like the menu does. Its board link points at this server when it serves the built web app, else at the Vite dev
server (`boardUrl` in `apps/server/src/mcp/shared.ts`). Under `pnpm dev` with a `dist/` left from an earlier
build, that means the server's stale copy on :4317 rather than Vite.

### Suggested model

Planning often wants the strongest model; implementing a well-planned task often doesn't. So the agent that
plans a task suggests a **model tier** for implementing it, and hand-offs use it.

- **The task stores a tier, not a model:** `suggestedModel` is `{tier: light | standard | deep, reason}` or
  null. Agents set it with `set_plan`, `create_task` or `update_task` (`null` clears it), and never need to
  know any harness's model names. The user can change or clear it under Details in the task panel. A change
  is logged as `suggested_model_changed`.
- **Settings → Agents → Models** says what each tier means for you, one row per tier: a free-text description (e.g.
  "Sonnet 5.5, medium effort") for any harness; when T3 Code is connected, a T3 model with its effort and fast
  mode; and a `--model` and `--effort` for each CLI found (Claude Code, Copilot CLI; `modelTiers[tier].cli` and
  `cliEffort`), picked from the models the CLI lists, see [agent-sessions.md](agent-sessions.md#choosing-a-clis-model). A provider that
  isn't set up has no field, unless a value is already saved for it. The T3 model's label is saved with it, so
  prompts can name it without asking T3. An edit sends only its own tier, so quick edits to two tiers can't
  overwrite each other; the server replaces a whole tier, so a second edit within a tier builds on the one still
  saving rather than on the cache (`createTierEdits`). The T3 Code, Claude Code and Copilot integration sections each have a
  **Models per tier** row that opens the page.
- **Custom models.** Under the tiers, **Custom models** (`modelProfiles`, `services/settings.ts` stores the whole
  list; `modelProfiles.logic.ts` builds each edit on the one still saving) are named models with a tier's fields
  plus task labels. A task carrying one of a model's labels runs on it instead of its tier everywhere a model is
  picked (`resolveTaskModel`, under any choice an operation's settings make, see [Models](autopilot.md#models); the first model in the list wins a label several claim): the copied prompt names it
  (`Model: Codex 6.1 (…), picked by the task's label codex61.`), the T3 dialog starts on its T3 model, the session
  dialog fills in its CLI model, the task panel's Details says "Runs on …", and `get_task` / `epic_overview` show
  **Runs on**. Autopilot uses the same rule, under an automation's own Model setting
  ([autopilot.md](autopilot.md#models)).
- **Copied work prompts** get one line: `Suggested model: standard (Sonnet 5.5, medium effort): <reason>.
Switch your session's model if it differs.` The tier is named by its description, else its T3 label, else
  just the tier (`suggestedModelLine`).
- **The T3 launch dialog** starts a work launch on the task's model's T3 model (a label's custom model, else the
  tier's), and shows it under the composer (`T3LaunchSuggestion`: its name, and whether a label or the tier picked
  it). When the model has no T3 model, its provider isn't ready or T3 no longer offers the model, it stays
  on T3's default and says why. Effort and fast mode values the model no longer supports are dropped.
- **Planning ignores it.** Planning prompts leave the line out, and turning on **Plan with me** switches the
  dialog to T3's default model (and back when turned off), unless you picked a model by hand. A
  board-started thread's prompt leaves the line out too: the thread already runs on the chosen model.

### Starting a thread in T3 Code

#### Setup

The board needs a T3 session token with two scopes:

```sh
t3 auth session issue --scope orchestration:read --scope orchestration:operate --token-only
```

Paste it in Settings → Agents → Providers → T3 Code. `orchestration:read` powers live thread status and the launch dialog's
options. `orchestration:operate` allows starting threads. The token is stored in the board's local
database and never sent to the browser.

The flag is `--scope`, repeated once per scope. Older instructions in this repo said `--scopes`, which T3's
CLI doesn't accept.

#### When the menu appears

The hand-off menu (a terminal icon) sits at the right of the card's bottom line and in the task panel
header. It only shows on open work: not on Done or archived tasks.

It offers "Copy prompt" and "Copy planning prompt", with the one that suits the task marked _Suggested_. An epic
offers only "Copy prompt to start its tasks" (its orchestrating prompt), and its T3 dialog has no
**Plan with me**. **New Claude Code session…**, **New Codex session…**, **New Copilot CLI session…** and **New Antigravity session…** follow T3's entry on any task but
an epic, when the provider is added and on in Settings → Agents → Providers and `GET /api/providers` finds its CLI
([agent sessions](agent-sessions.md#starting-a-session)).
**New T3 Code thread…** is added at the top when all of these hold (`canStartT3Thread`):

- T3 Code is added and on in Settings → Agents → Providers;
- T3 Code is running (auto-detected from `~/.t3/userdata/server-runtime.json`);
- a token is set;
- the project has a T3 project id or a workspace folder T3 could know.

Each of these entries also has a **Show in hand-off menus** switch in Settings → Agents → Providers (T3 Code, Claude Code,
Copilot), stored as `handoffMenus` (each switch merges in, like notification kinds). Turning one off takes it out of the hand-off, Plan tasks, Suggest epics
and Fix PR menus (`canStartProjectT3Thread`, `handoffClis`), for someone who has the tool but doesn't want it offered.
Sessions and threads already linked still open, and agents can still start threads (`agentT3Threads`).

After those entries comes **Custom hand-offs**, listing the user's saved prompts shown on the task's project whose
target can start here (see [Custom hand-offs](#custom-hand-offs)). With none, it stays and leads to their settings.

Linked threads don't hide it: a task can have several (a follow-up for conflicts, a review). Each linked
thread shows on the card while it is active, as a button that opens it in T3 Code; settled and archived
threads are listed in the panel only ([board-layout.md](board-layout.md#links-on-cards)).

Whether T3 really has the project (by its id, or the same folder) is checked when the dialog opens. If it
doesn't, the dialog says so and offers to copy the prompt instead.

**Right after a restart.** The board looks for T3 when it starts and then every minute, and the first look can
catch T3 mid-start. So anything that acts on T3 (launch options, a launch, the model catalog, posting into a
thread) that finds it not detected looks again first (`ensureDetected` in `integrations/t3.ts`), and a launch whose
shell request gets no answer looks again once in case T3 moved. Only then does it fail, with "T3 Code is not running"
or the shell's error, tagged `details.t3 = "unreachable"` (`isT3Unavailable`) so a caller can tell a T3 that isn't
there yet from one that refused. Autopilot waits on those ([Runners](autopilot.md#runners)). Settings → Agents →
Providers does the same: **Re-check** runs a full T3 check, and the open page follows the minute timer by patching
the cached detection on `integrations.changed` ([Providers and detection](agent-sessions.md#providers-and-detection)).

#### The launch dialog

**New T3 Code thread…** opens a dialog modelled on T3's own new-thread screen:

- the prompt, editable before sending, and the **Plan with me** toggle;
- **images**: paste or drop them into the prompt, or pick them with the image button; up to 10, sent with the first
  message (see [attachments.md](attachments.md#in-the-launch-dialogs));
- **model**: providers down the side with favorites first, search, a Legacy models section and NEW badges;
- **effort** (and fast mode where the model has it) and **access**: Supervised, Auto-accept edits, Auto or
  Full access, limited to what the provider supports;
- **workspace**: Current checkout, New worktree or Previous worktree;
- **branch**: a searchable list of refs, labelled current, worktree, remote or default, with the task's own branches
  pinned above it (see [The task's branches](#the-tasks-branches)). The list holds the first 100 refs T3 returns,
  searched in the browser; a branch beyond that can't be picked yet, unless it is one of the task's in a worktree.

The choices start from your T3 settings, resolved the way T3 resolves them for a new thread: the project's
default model, then the environment default, then the first ready provider's default model. A work launch
for a task with a suggested model starts on that tier's model instead (see [Suggested model](#suggested-model)). Runtime mode,
worktree default and "start new worktrees from origin" come from the same settings, project overrides first.

The thread is titled `#<number> <task title>`. Ctrl+Enter in the prompt sends it.

**Where the task runs.** The strip under the composer (`HandoffWhereStrip`, shared by the T3 window and the Claude Code /
Codex / Copilot session dialog) reads left to right as one statement of where the work runs: machine › folder › branch.
Once a machine is connected it starts with the task's machine (**This machine**, or the machine's name), the same
choice as the task panel's chip, saved onto the task ([remote-machines.md](remote-machines.md#choosing-the-machine)).
That chip is outlined because it is saved; the folder and branch pickers after it are plain because they are for this
launch only. A task a machine holds shows that machine as a fixed chip, since its thread or session starts there
([remote-machines.md](remote-machines.md#interactive-work)). No machine chip for an epic, a PR fix's branch, or a project.

A line under the chips shows only for a warning or an error, never a hint, and the machine chip takes its colour
(`launchElsewhere` in `components/task/runOn.logic.ts`, [ADR 0020](../decisions/0020-code-location-and-session-location.md)):

- **Warning, a Backlog task**: any thread or session hands the task to its machine first and runs there
  ([hand-over at launch](remote-machines.md#choosing-the-machine)). The line says so: "This hands #5 to engine first.
  The session runs on engine, and the task stays there until you pull it back." For this task the machine menu's header
  reads "This session runs on" (whichever machine is picked), since the pick is where the session runs (`runOnMenuLabel`). A Planned or started task
  keeps the header "Run on" and the two lines below, because for it the pick is where Autopilot starts the task.
- **Error, a Planned task**: its work can't start in a thread or session from here, which would run on this machine;
  Autopilot's Start planned starts it on its machine. Send is off and the line says to pick **This machine** or plan it
  with Plan with me.
- **Warning, a Planned task being planned**: Plan with me (a planning session) doesn't start it, so it runs on this
  machine; the line says "This runs on this machine, not engine."
- **Error, a T3 thread on a machine that can't start it** (a held task, or a Backlog task handed over at launch:
  `sessionMachine`): the machine isn't connected, its T3 Code is read-only, not running or not connected, or the
  project's checkout isn't a project in T3 Code there (`useHeldT3Entry`, `heldT3Entry`). The hand-off menu's entry reads
  "New T3 Code thread on engine…", disabled with the same reason. A runner too old to say counts as able: the launch
  then says.

**Loading.** The options (models, refs, defaults) come from T3, so they take a moment. The prompt, the image button and
**Plan with me** work straight away; the model, effort, access, workspace and branch controls show skeletons until the
options arrive, and Send stays disabled. What you typed is kept. The choices are made from the options when they
arrive, and follow a refresh of them (the task's model may have changed since the cached copy) until you pick something;
after that a refresh only updates the lists and never moves a model, access or workspace you picked.
Opening the hand-off menu (and Suggest epics, and Fix in →) starts loading the options, and they stay cached for 30
seconds after the dialog closes, so opening it again shows them at once while they refresh in the background. If a
background refresh fails the dialog stays as it is; the error panel only replaces a dialog that never had options.

Both launch dialogs are `max-w-220` wide, enough for the toolbar with a long model name. The toolbar stays on one row:
on a narrower window the model picker is the one control that shrinks, truncating its name (the full name is its
tooltip), so Send is never pushed out of the composer. The Claude Code / Codex / Copilot session dialog has the same composer,
model and effort pickers and loading (see [agent-sessions.md](agent-sessions.md)).

Launches carry a `commandId`, which T3 uses to de-duplicate them, and a `threadId` the dialog makes with it
(T3 files uploaded images under the thread, so it needs the id up front). After a timeout or lost connection the
dialog keeps both, so pressing Send again returns the thread T3 may already have started instead of a second
one (with that first attempt's settings and images, even if you changed them). After T3 rejects a launch, T3 would
keep rejecting that id, so the dialog starts the next attempt with a fresh pair.

Not mirrored from T3 (yet): defaults from a repo's `t3.json`, per-project provider enable/disable
overrides, and hidden or reordered models. The dialog shows every model of every enabled provider.

#### How the launch works

T3 Code has no HTTP endpoint for starting threads. The board's server uses the same WebSocket RPC that T3's
own web client uses:

1. `POST <t3-origin>/api/auth/websocket-ticket` with the token as a Bearer header returns a short-lived ticket.
2. Connect to `ws://<t3-origin>/ws?orchestrationProtocol=2&wsTicket=<ticket>`.
3. Send Effect-RPC JSON requests and wait for each reply:
   - `server.getConfig` (providers, models, settings) and `vcs.listRefs` (branches) fill the dialog, and
     `server.getConfig` alone fills the model pickers in Settings → Agents → Models;
   - for each pasted image, `attachments.createUploadUrl` (`{type: "image", name, mimeType, sizeBytes}`) returns a
     pending attachment id and a signed `relativeUrl`; the server `POST`s the image's bytes to `<t3-origin><relativeUrl>`
     (no token: the URL carries its own, valid for 10 minutes). A refused upload stops the launch before anything starts;
   - `orchestration.launchThread` creates the thread and sends the prompt, with the images as
     `initialMessage.attachments` and an explicit `threadId`, as its first message, which starts the agent. T3
     passes the images on to the harness itself (Claude and Codex get the image; others a path line).
4. On success, give the images to the task (they are then backed up, deleted with it and listed by `get_task`) and add
   a `t3_thread` link to it. The card shows the thread straight away, and the 20-second live status poll takes over
   from there. A Suggest epics or Plan tasks thread has no one task, so its images stay unclaimed.

#### On a machine

For a task a connected machine holds, the dialog, the launch and every message to the thread go to that machine's own
T3 Code, through the machine ([remote machines](remote-machines.md#t3-code-on-the-machine)): the options are its T3's
providers, models and branches, and the thread's link carries its T3's environment id and `ref.machine`. The board
never reaches that T3 Code itself. Its token is set on the machine.

For a Backlog task set to run on a machine, the dialog's options come from that machine's T3 Code before the task is
handed over (`projectOptions`, by the project rather than a held task; a runner says it can with `launchHandOver`), and
Send hands the task over, then starts the thread there ([remote machines](remote-machines.md#choosing-the-machine)).
Changing the strip's machine loads the options again.

### Follow-up threads

Messages the board sends by itself (the review nudge, Fix PRs, `message_task_thread`) go to the thread
that did the work, not to one the user opened afterwards to ask about it. A thread started from the card's plain
launch dialog (`POST /api/tasks/:id/t3-thread` with `followUp: true`, which the web sends for neither a task's
"Fix in →" nor an epic) while the task is in Review or Done is saved with `role: "followup"` on its
link (stored in `ref_json` next to the ref, like an agent session's `window`, so there is no migration). Only the
board sets it: `start_task_thread`, Fix PRs sessions, planning threads, threads started earlier in the task's life
and threads an agent links itself have no role, and agents can't pass one.

`implementingThread(task)` (`packages/contracts/src/runThreads.ts`) picks the target for every sender. It ignores
archived threads and follow-ups, then takes the newest busy thread, else the newest on an open PR's branch, else
the newest. It returns null when none is left: `message_task_thread` refuses and points at `start_task_thread`, which
a follow-up never blocks, and Fix PRs starts its own session. The role can't be changed in the UI yet.

The browser only talks to the board's REST API (`GET /api/tasks/:id/t3-launch-options`,
`POST /api/tasks/:id/t3-thread`, and `GET /api/integrations/t3/models` for settings). Each request opens one WebSocket session and closes it when done.
Loading the launch options does not wait for the shell snapshot: the ticket, the WebSocket and `server.getConfig` start
while the snapshot loads (the session is dropped if that fails or T3 turns out to have moved), and `vcs.listRefs` goes
out as soon as the T3 project is known. A load that takes 1.5 seconds or more is logged with the time each stage took.

**This protocol is not a public API.** It was worked out from T3 Code's source, so a T3 update can break it.
Failures to load the dialog's options are shown in the dialog, with an offer to copy the prompt instead.
Launch failures are shown as a toast with the reason (for example "the token lacks `orchestration:operate`"
or "T3 Code's protocol may have changed"). The copy-prompt hand-off keeps working regardless.

#### Workspace and branch

The workspace and branch choices map to T3's `workspaceStrategy`:

| You choose                                                       | T3 does                                                                                                                                                                                                              |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| New worktree, from branch X                                      | Creates a new worktree on a new `t3/xxxx` branch based on X. T3 renames the branch after the first message. With "start new worktrees from origin" on, a local X starts from `origin/X`; a remote ref is used as is. |
| A branch that already has its own worktree, or Previous worktree | Runs the thread in that existing worktree folder. The workspace reads "Task worktree" when the branch is one of the task's, else "Current worktree".                                                                 |
| Current checkout                                                 | Runs the thread in the project folder on whatever branch is checked out.                                                                                                                                             |

#### The task's branches

Both launch dialogs (T3 and the CLI sessions) pin the task's own branches in a **This task** group at the top of the
branch picker (`BranchPicker`), so a quick session on the work already under way doesn't need the branch's name. Each
shows where the board found it, as chips: `PR #61 open`, `T3 thread`, `Codex session`. The search filters the group
too, and each branch also stays in its usual place in the full list.

- **Where they come from.** `linkBranches` (contracts) reads the task's links: an open, draft, merged or closed PR's
  head branch (not a fork's), a T3 thread's branch (not an archived one), and for each agent session, of any harness,
  the branch of the worktree its `cwd` is in. The server answers that last one, and which worktree each branch is
  checked out in, with one `git worktree list --porcelain` in the project's folder (`integrations/taskBranches.ts`);
  a session in the project's own folder is skipped, as that folder's branch is whatever is checked out now. Nothing is
  stored: it is worked out when the launch options load (`t3-launch-options`, `session-launch-options`), with no git
  call for a task without such links. A git failure only leaves the group out.
- **Order.** Branches of open PRs first, then the other active ones, newest link first, then those whose PRs all merged
  or closed, dimmed. A branch found several ways is listed once with each source.
- **Left out.** The default branch and the epic's integration branch: they are bases, not the task's work. A task with
  no known branch has no group, and the picker looks as before. So do Plan tasks, Suggest epics and a PR's **Fix in →**.
- **Picking one with its own worktree runs the session there**, whatever workspace was chosen: in T3 the dialog switches
  to Current checkout on that branch ("Task worktree"), which T3 runs as `existing_worktree`; the board adds the
  worktree to T3's refs (`withTaskRefs`) when T3 didn't list it or its folder. The CLI dialog sends the new
  `existing_worktree` workspace ([agent-sessions.md](agent-sessions.md#starting-a-session)). To branch a new worktree
  from such a branch instead, pick it in the full list.
- **One without a worktree** follows the rules of any ref: a base under New worktree (its local copy, else origin's),
  disabled under Current checkout.

Agents aren't asked to report a branch. A session that moves itself into a worktree after linking keeps the folder it
linked from, since Claude Code finds a session to resume, and its title, by the folder it started in; its branch shows
once it has a PR or a T3 thread.

### Custom hand-offs

A custom hand-off is a prompt the user saved (Settings → Agents → Custom hand-offs) for something they ask of tasks
often, such as "run this task's worktree in a sandbox so I can test it". It starts a T3 Code thread or a Claude Code,
Codex, Copilot CLI or Antigravity session on a task, through the launch dialog filled in or at once.

**What one holds** (`CustomHandoff` in `packages/contracts/src/schemas.ts`; the list is the `customHandoffs` setting,
20 at most, in menu order, replaced whole on a save and included in backups):

| Field        | Meaning                                                                                                                      |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| `name`       | Its name in the menu                                                                                                         |
| `target`     | What it starts: `t3-code`, `claude-code`, `codex`, `copilot-cli` or `antigravity` (the `HandoffTarget` of the menu switches) |
| `prompt`     | The first message, with placeholders                                                                                         |
| `workspace`  | `new_worktree`, `task_worktree` or `current` (the project's checkout)                                                        |
| `skipDialog` | Start at once instead of opening the dialog                                                                                  |
| `model`      | A `ModelChoice`; `inherit` runs each task on what a plain launch of it would                                                 |
| `projectIds` | The projects whose tasks offer it; null is every project                                                                     |

**The prompt** (`renderCustomHandoffPrompt` in `packages/contracts/src/customHandoffs.ts`, used by the dialogs and by
the server alike):

- `{{task}}` is the task's reference: `#9 "Title"`, its board link and the `get_task` call that reads it. Unlike the
  work prompt it prescribes no workflow; the hand-off's own text says what to do.
- `{{task.number}}` (`#9`), `{{task.title}}`, `{{boardUrl}}` and `{{task.branch}}`: the first of the task's branches
  its links name (an open PR's first, see [The task's branches](#the-tasks-branches)), or "(no branch yet)". A
  session's branch needs git, so it isn't counted.
- A prompt without `{{task}}` gets the reference on top, so the agent always knows which task it is on. A blank prompt
  sends the reference alone.
- The values are put in in one pass, so a title that holds `{{task}}` stays as it is.
- It ends with what every board-started session is told about linking: the thread or session is linked already, or,
  for Codex and Antigravity, how to link itself, under the name "<hand-off> on #N".

**In the menu** (`CustomHandoffItems` in `components/handoff/CustomHandoffMenu.tsx`): one **Custom hand-offs** entry
with a count, after the built-in launch entries, opens the list as a submenu, so the menu's height doesn't grow with
the list. An entry marked **starts now** skips the dialog; one ending in "…" opens it. **Edit hand-offs…** goes to the
settings section. On a window narrower than 640px or a touch screen the list opens in place instead of as a flyout.
Which hand-offs a task offers is `customHandoffsFor` (contracts): those shown on its project whose target can start
here, by the same rules as the built-in entries (`canStartT3Thread`, `handoffClis`, the **Show in hand-off menus**
switches). An epic, a manual task and an archived task offer none, and show no entry. Elsewhere, with no hand-off to
offer (none saved, or none for this project or what can start here), the entry stays without a count, and its submenu
explains the feature and links to **Set up custom hand-offs…**, so the feature isn't only found in Settings. The entry
is hidden only when nothing at all can start here (no T3 Code and no CLI in the menu).

**With the dialog.** The entry opens its target's own launch dialog (`openT3Launch` / `openSessionLaunch` with the
hand-off as `preset`) with the rendered prompt, and a badge beside the title naming the hand-off. The dialog has no
**Plan with me**: a hand-off's text has no planning variant. Everything can be changed before sending.

- The model: the dialog loads its options with `?handoff=<id>`, and the server resolves the task's model with the
  hand-off's choice on top (as an automation's choice is), so the dialog opens on it.
- The workspace: `presetWorkspaceChoice` (T3) and `presetWhere` (CLI). The task's worktree is the first of the task's
  branches that has one; a task without one opens on the dialog's usual choice.
- A CLI session is linked under the hand-off's name (`StartSessionInput.label`), and a T3 thread is titled
  `#N <hand-off> · <task title>` (`StartT3ThreadInput.title`, `customHandoffThreadTitle`), with or without the dialog,
  so several threads on one task can be told apart in T3 Code.

**Without the dialog** (`POST /api/tasks/:id/custom-handoffs/:handoffId`, `integrations/customHandoff.ts`): the server
renders the prompt and starts it, after checking what the menu checked (the project, the provider, its menu switch).

- **T3 Code** goes through `launchTaskThread`, the launch Autopilot and `start_task_thread` use, so the access is never
  above T3's default. The hand-off's workspace is passed as `AutoLaunchChoice.workspace` (the project's checkout, or
  the task's worktree from `git worktree list`); only a custom hand-off passes one, so agents' and Autopilot's tasks
  keep a worktree each. Like the card's own dialog, a thread started on a task in Review or Done is a follow-up.
- **A CLI** goes through the session launch (`sessionLaunch.start`) with the model and effort the hand-off's choice
  gives that CLI (`customHandoffModel`).
- A new worktree for an integration epic's task starts from the epic's branch.
- The task's worktree **falls back to a new worktree** when the task has none, and the result says so (`fellBack`).
- The toast (`runCustomHandoff`, `customHandoffs.logic.ts`) says what started, on which model and where, with **Open
  thread**; a fallback and a model that wasn't used are said in it. A failure's toast has the reason and **Open
  dialog**, which opens the same hand-off's dialog. A CLI whose terminal won't open offers the command, as its dialog
  does.

**The model warning** (`customHandoffModel`): in settings, and in the toast after a launch, when the hand-off's own
choice has nothing for its target: a tier or custom model with no model set for it (a custom model with no T3 Code
model on a T3 thread starts on T3's default), a model typed for another provider, or a custom model since deleted.
`inherit` warns of nothing, since what it comes down to depends on the task. For a CLI target the picker only offers
that CLI's models.

**In settings** (`settings/agents/CustomHandoffsSection.tsx`): see
[board-layout.md](board-layout.md#the-settings-page).

**Agents see none of this**: no tool lists or starts a custom hand-off. An agent started by one reads its prompt like
any first message.

### Linking an existing thread

(Sessions run in a terminal, in Claude Code, Codex, Copilot CLI or Antigravity, link themselves with `agentSession` instead; see
[agent sessions](agent-sessions.md).)

**Add link** (panel) and `link` (MCP) accept what T3 gives you for a thread, besides `t3code://threads/…`:

- A bare thread ID, as T3's "Copy thread ID" produces (a UUID, or `thread:…`). It carries no environment, so
  it needs a detected T3 (`classifyLink`'s `t3` option, `packages/contracts/src/links.ts`); without one the
  panel says T3 isn't running.
- A browser URL of the detected T3, `<origin>/<environmentId>/<threadId>`. Other URLs stay plain links.

The REST route, the `link` tool and the `links` of `add_to_backlog`, `create_task` and `create_epic` call `Integrations.resolveLinkInput` before `links.add`
(`T3Integration.resolveThread`), which asks the live shell whether the thread exists (exact ID, archived
threads included):

| T3                                   | Result                                                                                                                                 |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| Connected, thread exists             | Linked in the detected environment                                                                                                     |
| Connected, no such thread            | Rejected: "No T3 Code thread with ID …"                                                                                                |
| Detected but unpaired or unreachable | Linked unchecked; the response carries a `warning` (a toast in the panel, a `Warning:` line from `link`)                               |
| Not detected                         | A bare ID is rejected (when creating a task, the task is still made and the result says it wasn't linked); a browser URL is just a URL |

## Thread usage

The board reads a linked thread's token usage with `GET /api/orchestration/threads/:threadId`, with the same token
and protocol header as the shell call: the provider sessions behind it and each turn's usage. See
[token-usage.md](token-usage.md).

## Decisions

### No branch switching in the current checkout

In T3's own screen, choosing Current checkout and then a different branch runs `git checkout` in the
project folder before the thread starts. The board deliberately doesn't do that. Under Current checkout you
can pick the checked-out branch or a branch that has its own worktree. Other branches are disabled, with a
hint to use New worktree.

**Why.** Switching the branch of the main project folder from a board button has wide side effects:

- Everything using that folder sees its files change: your editor, terminals, other T3 threads in the root
  checkout, and running dev servers. For this repo, that can include the board's own `pnpm dev`.
- Git refuses the checkout when uncommitted changes would be overwritten, so the launch fails.
- The checkout and the launch are two separate calls. If the launch fails after the checkout succeeded, the
  folder is left on the new branch with no thread.
- It needs a third scope, `source-control:write`, which also allows cloning and creating branches and
  worktrees. That makes the token stored on disk more powerful.

**What you give up.** You can't start a thread that works directly on an existing branch X in the main
folder. New worktree from X is not a substitute: it makes a new branch based on X, so commits don't land on
X. To work on X directly, either run `git checkout X` yourself first (X then shows as current), or launch
on the current branch and ask the agent to switch to X in the prompt.

**Changing this later.** The alternative is to add `source-control:write` and call T3's `vcs.switchRef`
before launching, exactly like T3. If that's ever wanted, make the switch an explicit, clearly labelled
choice, warn which folder will change, and refuse when the folder has uncommitted changes.

## Alternatives considered

For starting T3 threads:

| Option                                            | Starts the agent?            | Why not chosen                                                                                                                                                               |
| ------------------------------------------------- | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Deep link `t3code://new?prompt=…&repo=owner/name` | No, it only fills in a draft | You still press Send in T3, and T3 picks the project by GitHub repo rather than by project id. No token needed, so it would suit a lighter, read-only integration.           |
| T3's MCP server (`/mcp`, tool `t3_thread_launch`) | Yes                          | Only accepts OAuth MCP-client sessions, which need a browser or pairing-code approval. CLI tokens are rejected.                                                              |
| A T3 scheduled task with a webhook trigger        | Yes                          | One-time setup over the same WebSocket, then a plain HTTP POST per launch. It adds a hidden scheduled task in T3 and gives less control over model and workspace per launch. |
| WebSocket `orchestration.launchThread`            | Yes                          | **Chosen.** One request, full control over model, mode and workspace, and the thread id comes back so the board can link it immediately.                                     |

The chosen option means the board writes to T3 Code, which it originally never did. It still never touches
T3's database or files; it only acts through T3's own API, with a token you issue. [Local review](local-review.md) uses the same channel for one more write: when nobody runs a review
round, it posts a message into the task's linked thread (`orchestration.dispatchCommand`, `message.dispatch`).
Epics add the only writes an agent can trigger: `start_task_thread` and `message_task_thread`. They stay off until
the user turns on **Let agents start threads** ([epics.md](epics.md#t3-code-threads)).

## Code map

| File                                                                                                         | What it does                                                                                                                                                                                                                                                          |
| ------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/contracts/src/handoff.ts`                                                                          | The hand-off prompts (`taskHandoffPrompt`: work, plan, orchestrate, subagent), the suggested model line and the default mode                                                                                                                                          |
| `packages/contracts/src/customHandoffs.ts`                                                                   | Custom hand-offs: rendering a prompt, which a task offers (`customHandoffsFor`), the model per target and its warning (tested); the schema is in `schemas.ts`                                                                                                         |
| `apps/server/src/integrations/customHandoff.ts`                                                              | Starting a custom hand-off without its dialog, on the T3 or the CLI path (tested)                                                                                                                                                                                     |
| `packages/contracts/src/planPrompt.ts`                                                                       | Plan tasks: the built-in planning skill, `planTasksPrompt` and its short CLI prompt, which tasks can be planned, the launch inputs                                                                                                                                    |
| `apps/server/src/services/planning.ts`                                                                       | Checks a planning session's tasks (`tasksToPlan`) and resolves the project's planning skill                                                                                                                                                                           |
| `packages/contracts/src/modelTiers.ts`                                                                       | Model tiers, the task's `suggestedModel` and the tier settings                                                                                                                                                                                                        |
| `packages/contracts/src/modelProfiles.ts`                                                                    | Custom models, `ModelChoice` and `resolveTaskModel`, a task's own model; `operations.ts` resolves an operation's (tested)                                                                                                                                             |
| `packages/contracts/src/t3Launch.ts`                                                                         | Launch options and launch input schemas, runtime modes and clamping, the default base ref                                                                                                                                                                             |
| `apps/server/src/integrations/t3Rpc.ts`                                                                      | Minimal Effect-RPC client: ticket, socket, request/Exit frames, error mapping                                                                                                                                                                                         |
| `apps/server/src/integrations/t3Launch.ts`                                                                   | Lenient schemas for T3's responses, defaults, the suggested tier's model (`resolveSuggestion`), workspace → `workspaceStrategy`, a launch without the dialog (`autoLaunchSettings`)                                                                                   |
| `apps/server/src/integrations/t3.ts`                                                                         | `launchOptions`, `startThread` and `launchTaskThread`, and linking the new thread to the task; `startProjectThread` for a project's Suggest epics                                                                                                                     |
| `packages/contracts/src/taskBranches.ts`                                                                     | The task's branches: `TaskBranch` and `linkBranches` (sources, order, exclusions)                                                                                                                                                                                     |
| `apps/server/src/integrations/taskBranches.ts`                                                               | Sessions' branches and each branch's worktree from `git worktree list`; `findWorktree` checks an `existing_worktree` launch                                                                                                                                           |
| `apps/web/src/components/handoff/CustomHandoffMenu.tsx`, `customHandoffLaunch.ts`, `customHandoffs.logic.ts` | The Custom hand-offs submenu, running one (its dialog, or the launch and its toast) and the toast's text (tested)                                                                                                                                                     |
| `apps/web/src/components/handoff/`                                                                           | Buttons, the dialog (for a task, a project or a set of tasks to plan) and its pickers (`BranchPicker.tsx`: the branch picker with the pinned group), `PlanTasksDialog`; pasted images (`LaunchImages.tsx`, `launchImages.logic.ts`); pure logic in `handoff.logic.ts` |
| `apps/web/src/components/board/boardSelection.logic.ts`                                                      | Ctrl/⌘-click picking of cards, and which of them a planning session can take                                                                                                                                                                                          |
| `apps/web/src/components/settings/agents/ModelsSection.tsx`, `modelTiers.logic.ts`                           | Settings → Agents → Models; which providers' rows show and the per-tier update (`modelTiers.logic.ts` is tested)                                                                                                                                                      |

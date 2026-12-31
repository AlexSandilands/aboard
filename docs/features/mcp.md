# MCP

Agents use the board through an MCP server at `/mcp` on the board's port. The tools cover what an agent
needs in a session: orient, read a task, add to the backlog, plan, keep steps current, link work, move the
task along, run local review rounds and leave a handover note.

## How it works

### Transport

Stateless streamable HTTP (`apps/server/src/mcp/server.ts`). Each `POST /mcp` gets a fresh `McpServer` and
transport, with no session id, and the reply is plain JSON because no tool streams progress. `GET` and
`DELETE /mcp` return 405. The localhost guard and the optional token apply as for REST
([ADR 0003](../decisions/0003-localhost-guard.md)).

The server sends short **instructions** (`instructionsFor` in `server.ts`) that sum up the workflow: orient,
`get_task` before resuming (a pasted board link names its task in `?task=`), plan before leaving Backlog (with a suggested model tier, and suggest labels if
the task has none, and whether to flag it for Sail), keep
steps current, fix small problems found on the way and log the rest, group large features into epics, link the task's
ticket and the T3 thread, finish with `add_note`.
Cortex appends `CORTEX_INSTRUCTIONS`: what waits for the user's approval, what answers `NEEDS_RUNNER`, and not to link
the agent's own session ([cortex.md](cortex.md)); a runner appends `PASS_THROUGH_INSTRUCTIONS` instead (`runnerTools.ts`).
`instructionsFor` takes the role too: a runner's opening says to name the project by `workspacePath`, which it turns
into Cortex's project, and Cortex's by `repository`, since it reads no folders ([Connector names](#connector-names)).
Only a runner's carry the bullets on linking the agent's own session or thread and attaching screenshots by path, which
Cortex can't do; Cortex's say to put screenshots in the PR, so an agent there isn't told one thing and then the opposite. The tools'
text follows the same split (`directOnCortex` in `shared.ts`): on Cortex, `link` and the `links` and `t3Thread` of
`add_to_backlog`, `create_task` and `create_epic` say not to link one's own session or thread and drop the bare
thread id, `move_task` doesn't promise a result that says how,
`update_step`'s `images` says it answers `NEEDS_RUNNER`, and `get_task` gives images as addresses, with ids for `get_task_image`
(`mcp/instructionsByRole.mcp.test.ts`).

### Connector names

Each board server has a name of its own, from one place (`packages/contracts/src/access/connectors.ts`):

| Server | Name | Constant |
| ------ | ---- | -------- |
| A Cortex, on this computer or in the cloud | `cortex` | `CLOUD_MCP_NAME` |
| A runner, which passes every call on to its Cortex | `cortex` | `CLOUD_MCP_NAME` |
| What a run or session the board starts is given | `<brand>` | `RUN_MCP_NAME` |
| What a board on this computer went by before Cortex | `<brand>-local` | `LOCAL_MCP_NAME` |

One name per server, not per board: a server picks the board of each call ([Several boards](#several-boards)). There's no
space in them, which not every agent's `mcp add` takes. The MCP server calls itself `cortex` in either role, the name
the skill has agents register this computer's runner under, and Cortex's Add credential registers `CLOUD_MCP_NAME`.
`LOCAL_MCP_NAME` was what a board on the user's computer went by; nothing suggests it now, and an entry of that name is
only switched off in the runs the board starts.

- **Nothing has to change.** A registration under the old name, `<brand>`, keeps working: the board is found by its
  address.
- **Prompts name the server the agent will use** (`onBoardServer`), which is `cortex-2` where Connect found `cortex`
  taken. A T3 Code thread runs on the user's own setup: its prompt is written with `CLOUD_MCP_NAME`, and the machine that
  starts it puts in the name the thread's agent has the board under there (`threadBoardName`, `withBoardServerName`).
  In Claude Code a name leads to one server, the project's own entry over the user's, so a name the project uses for
  another server is passed over; when it was the only one, the launch is refused, saying so (`namingBoard` in `t3/t3.ts`).
  So it is in any CLI where the board has no working entry and `cortex` is another server, as when the user took out the
  `cortex-2` beside it; then it says to press Connect. A `cortex` that leads straight to Cortex is refused too: the machine
  can't tell, and no address in the prompt decides it.
  Which agent a copied prompt is pasted into isn't known, so it says the names the machines reported for each provider,
  as `cortex (cortex-2 in Codex)` (`pastedMcpName` in the web's `lib/serverRole.ts`, `boardServerNames`). A CLI session,
  which always runs on a machine (the dialog renders its prompt with `SESSION_MCP` in `handoff/sessionMcp.ts`, and a CLI custom hand-off
  uses it too), a headless run, a tool result and Sail's prompts `RUN_MCP_NAME`.
- **A run or session the board starts has one board.** It is given the board's own endpoint under `RUN_MCP_NAME`, and
  the user's other entries for a board are switched off (`otherBoardNames` in `integrations/agents/userMcp.ts`): those named
  `LOCAL_MCP_NAME`, `CLOUD_MCP_NAME` or a numbered `cortex-2` ([Board access](#board-access)), and any on the same server,
  whether for all its boards (`/mcp`) or one (`/b/<id>/mcp`), since a run's own endpoint is one board's. Each driver finds them where its CLI reads them
  (its `otherBoards` hook): Claude Code in `~/.claude.json` (or the one in `CLAUDE_CONFIG_DIR`, which the
  run inherits), its entry for the folder and the folder's `.mcp.json`, and
  takes their tools away with `--disallowedTools mcp__<name>`; Codex in its `config.toml`, with
  `-c mcp_servers.<name>.enabled=false`, only for names it has, as a key for one it hasn't got breaks its config;
  Antigravity leaves them out of the `mcp_config.json` it copies. Copilot CLI is left to the user's config, as before.
  Sessions on a machine do the same there ([Agent sessions](agent-sessions.md#on-a-machine)).

A task says which board it is on: `get_task` has a **Board** line ([Results](#results)).

### Tools

Every tool is made from a command on [the list](cli.md#the-list), by `registerCommandTools` (`mcp/commandTools.ts`). Its name,
description, arguments and who is offered it are on the command, in `packages/contracts/src/commands/`, and the command's
own action answers, with the text it prints in a terminal. So a new tool is a new command. Two kinds have none:
[the run tools](#run-tools), which are bound to one run and on their own server, and the hidden social network's, which
`connector.mcp.test.ts` names as the only ones on this server without a command.

| File in `contracts/src/commands/` | Tools |
| --- | --- |
| `look.ts` | `board_overview`, `list_projects`, and `list_machines`: the connected machines, whether each is online and ready, what it has running and which tasks it holds, and the user's note on it (see [Machines](#machines)) |
| `taskLists.ts`, `tasks.ts` | `list_tasks`, `board_logbook`, `get_task`, `get_task_image` (one image of a task, as image content; not for an agent on a machine), `get_handoff_prompt`, `update_step` |
| `taskChanges.ts` | `add_to_backlog`, `create_task`, `move_task`, `close_task`, `update_task`, `add_note`, `request_attention` |
| `taskWork.ts` | `approve_task`: records the user's yes to one or several tasks, offered to the connector and to agents on a machine they let pass it on (see [Approval](#approval)) |
| | `start_task_thread`, `message_task_thread`: a T3 Code thread or CLI session for a task on its machine, in an epic or not (see [epics.md](epics.md#t3-code-threads)) |
| | `merge_task_pr`: merges the PR of a task that never checks with the user into its target branch (see [github-prs.md](github-prs.md#merge_task_pr)) |
| | `stop_task`: turns Sail off for a task and stops what works on it on its machine, for the connector only (see [The connector](#the-connector)) |
| | `retry_sail_run`: hands a task's failed or skipped Sail run back to the engine (see [sail.md](sail.md#a-pass)); retrying Review PRs' "rounds used up" notice allows one more round, and, with `freshBudget: true` only, Fix PRs' gave-up notice a fresh budget, up to two per budget per PR ([sail.md](sail.md#automations)). While the automation has [paused itself](sail.md#health-and-hints) in the project, the result says the retry waits, for what and why; with no run to retry, the refusal names the pause |
| `plans.ts` | `set_plan`, `update_plan`, `add_steps`, `epic_overview`, `create_epic` |
| `reviews.ts` | `link` (PR URL, ticket key or URL, URL, a T3 thread `{environmentId, threadId}` or bare thread ID, or the agent's own session, with the `launch` token the board's first message gave it, if any; idempotent), `unlink` (a link's URL, ticket key or id) |
| | `start_review`, `submit_review`, `resolve_finding` (see [local-review.md](local-review.md)) |
| | `get_session_transcript`: a condensed, redacted, paged transcript of a Claude Code session linked to the task (see [agent-sessions.md](agent-sessions.md#transcripts)) |
| `automations.ts` | `draft_automation`, `get_automation`, and `approve_automation` for the connector only (see [Automations agents write](#automations-agents-write)) |
| | `list_editable_prompts`, `get_editable_prompt`, `suggest_change`: proposed changes to prompts and skills, for the user to accept (see [suggestions.md](suggestions.md)) |
| `boards.ts`, `backup.ts`, `server.ts` | `list_boards`, with several boards. The rest are [the connector's](#the-connector) |

`mcp/tools/social.ts` has `social_read` and `social_post`, registered only while the hidden social network setting is on, and
mentioned nowhere else agents look (see [social.md](social.md)).

#### Who is offered what

A command's `mcp` says it, and nothing else does:

| Field | Says |
| --- | --- |
| `agents` | Coding agents: `true` in their list, `false` not at all, `"unlisted"` [off the list](#tools-off-the-list) |
| `apps` | The apps the owner talks to ([the connector](#the-connector)) |
| `only` | A condition: `mayApprove`, `withoutFiles`, `severalBoards`, `agentThreads` |
| `askFirst` | An app asks the user before it calls it |
| `input` | The tool's arguments, where they are fewer than the command's or read otherwise by place |

A command that can wait for a yes on the board can be a tool only when a tool stands for that yes: `askFirst`, and offered to
the owner's apps alone or to whoever may pass on their yes.

#### Tools off the list

Each definition in an agent's list costs every session on every machine its tokens, used or not. Six are used so seldom that the list
leaves them out: `draft_automation`, `get_automation`, `list_editable_prompts`, `get_editable_prompt`, `suggest_change` and
`get_session_transcript`. Agents use their commands instead, as `instructionsFor` and the skills say. `start_task_thread` and
`message_task_thread` are left out while **Let agents start threads** (`agentT3Threads`, which each runner is told) is off, as they would
only refuse. A runner lists its tools once for every board, so whichever board sends it the setting, all its stores take it: an
archived board sends nothing any more.

- **They still answer** when they are called, so an agent whose skill or session is older isn't turned away.
- **A Sail run gets what it names.** Dream's runs name four of the six, and Orchestrate's the message.
- **The connector's list has** `draft_automation` and `get_automation`, since an app has no shell.

A task is named by `"#42"`, `"42"` or its uuid, and one with a machine's prefix (from before machines kept no copies) by `"#E7"` or `"E7"`
([numbering](task-lifecycle.md#numbering)); results print numbers with `taskLabel`, so they read `#E7` too. A task
that runs on a machine says so in its header (`Held by: engine (the machine this task runs on: …)`): its work goes
there, every change is made on the board, and the user can move it to another machine
([Fleet](fleet.md#tasks-on-a-machine-of-cortex)). One that was reassigned from another machine has a `Branch:` line
with the branch its work goes on and the ones to leave alone ([Fleet](fleet.md#handover-branches)).

On a runner the same tools are served, and every call is passed on to the Cortex it works for, which runs it as any
call, as the runner keeps no copy of any task
([ADR 0042](../decisions/0042-runners-pass-every-call-through-to-cortex.md), `passEveryCallOn` in `mcp/runnerTools.ts`;
[Fleet](fleet.md#tools-on-a-machine)). While it works for no Cortex, every call is refused with `UNAVAILABLE`; while
Cortex restarts, a call [waits for it](fleet.md#a-short-outage). A tool added here needs nothing there, unless it only
reads (then its command has `changes: false`, which puts it in `READ_TOOLS`, and it is asked again when its answer is lost), or it takes a path on the machine (as `update_step`'s `images` does: the runner
reads the file and sends it along), names a folder there (`workspacePath`, `moveToWorkspacePath`: turned into Cortex's
project) or answers with a path (as `get_task`'s images: `cortex-image:<id>`, which the runner fetches); then
`prepare` and `withImages` in `runnerTools.ts`, and `passedOn` on Cortex's side, say how. `start_task_thread` and
`message_task_thread` are passed on like the rest: Cortex starts the thread or session on the machine the task runs
on ([epics.md](epics.md#t3-code-threads)). Only the owner starts a thread (ADR 0030), so on Cortex both refuse
(`threadCallerRefusal` in `mcp/shared.ts`) an app's credential made by hand (`client`), an agent of a machine at Ask,
and an agent of a Trusted or Full machine for a thread on another machine. The owner, a Sail
run's agent and, under `local` sign-in, this computer's runner may, for any machine; a connected app may message, and isn't
given `start_task_thread`. `epic_overview` says the same.
`link` with an `agentSession` also records the tmux session the board opened the session in, found by its `launch`
token, or by a guarded fallback without one ([agent sessions](agent-sessions.md#on-a-machine)). The token appears only
in a prompt the board writes (`selfLinkLine`), so the shipped skills don't mention it.

`add_to_backlog`, `create_task` and `update_task` take `labels` (`update_task` replaces the list), and
`list_tasks` filters by any of several `labels`. `board_overview` ends with **Labels in use** and their
counts. See [labels.md](labels.md).

`set_plan`, `create_task` and `update_task` take `suggestedModel: {tier, reason}`: the model tier for
implementing the task. `set_plan` keeps the current one when it's omitted; `update_task` clears it with
`null`. See [agent-handoff.md](agent-handoff.md#suggested-model).

`add_to_backlog`, `create_task` and `update_task` take `sail: "default" | "on" | "off"`, the task's
Sail flag (stored as null, 1 or 0). Agents may set it, but only after the user has said so, and no tool
changes Sail's own settings: that is `sail set` on [the command line](cli.md#projects-sail-and-settings), which waits for a yes. See
[sail.md](sail.md#the-per-task-flag).

`add_to_backlog`, `create_task` and `update_task` take `priority: true | false`, which puts the task in the board's
priority lane and makes Sail start it first ([board-layout.md](board-layout.md#the-priority-lane)). Agents set it
only when the user asks. `get_task` shows a "Priority: yes" line. An epic can't be priority.

`add_to_backlog`, `create_task` and `update_task` take `manual: true | false`, which makes a manual task: a to-do for a
person that needs no plan (so `create_task` takes no plan with it, and lands it in Planned) and that agents and
Sail leave alone ([task-lifecycle.md](task-lifecycle.md#manual-tasks)). `get_task` shows a "Manual task: yes"
line and `list_tasks` tags it `[manual]`. Its results drop the hints for an agent working on it (Plan progress,
the Sail flag, the suggested model, and every Missing link but ticket keys), and `get_handoff_prompt`,
`start_task_thread`, `start_review` and an `agentSession` or `t3Thread` link are refused on it.

`update_task` takes `dueDate` (`YYYY-MM-DD`, `null` clears it; [board-layout.md](board-layout.md#the-due-date)). Agents set it
only when the user gives a date. `get_task` shows a "Due:" line and `list_tasks` lines "due YYYY-MM-DD", only when set.

`update_task` takes `prReviewers`: a number (that many of Review PRs' reviewers, from the top) or a list of models
(each a tier, a custom model's id or `provider:model`, run exactly), `null` to follow Review PRs' own setting
([sail.md](sail.md#several-reviewers)). Agents set it only when the user asks; `get_task` shows a "PR reviewers:"
line when it is set.

`update_task` takes `operationModels`: `{taskRun?, prFix?, customTask?}`, the model Sail runs Start task, Fix PR
and custom automations on for this task (each a tier, a custom model's id or `provider:model`; `null` for one follows
the automation's and then the board's setting, `null` for the whole field clears them all; an unknown operation is
refused). A `provider:model` always runs headless on that CLI. Operations left out stay as they are ([sail.md](sail.md#per-task-models)). Agents set it only when
the user asks; `get_task` shows a "Sail models:" line when any is set.

`update_task` takes `reviewModel`: a tier name (`light`, `standard`, `deep`) or a model id for the model that reviews the
task, `null` to follow the project's and then the board's ([local-review.md](local-review.md#the-reviewer-model)).
Agents set it only when the user asks. When one is in effect, the review loop text that `move_task` and `start_review`
return says which model to start the reviewer on.

`add_to_backlog`, `create_task` and `update_task` take `checkWithUser: "never" | "before_merge" | "mockup_first"`
([Check with me](task-lifecycle.md#check-with-me)). `never` lets `merge_task_pr` merge the task's PR into the default branch.
Agents set it only when the user says so; the server can't enforce that ([why](../decisions/0008-autopilot-engine.md)).
From the connector, `never` also [signs off](sail.md#sign-off) what PR reviewers asked the user to settle; from any other caller
it doesn't, and `get_task` goes on saying "Waiting for the user's sign-off" with what for.
They also still take `autoMerge: "default" | "on" | "off"`, which skills installed before `checkWithUser` name; a call that
passes both and contradicts itself is refused (`checkValue` in `mcp/shared.ts`).
`get_task` and the mutation results show a "Check with the user:" line (`checkLine`). For a Mockup first task it says what
its agent does at the pick only in `get_task` and the move to In Progress, while the task is In Progress (a planner and
every `update_step` get one sentence), and later that the pick is made. While such a task's plan has no step for it, `get_task`, `set_plan` and `update_plan` end with
**Missing step for the user's pick** (`pickStepHint`), until the task is in Review. Only the title "The user picks a version"
counts (`PICK_STEP`, ignoring case and a final full stop), so the hint has a step with another title renamed. For a build that is already planned it has the Mockup phase put first with
`set_plan`, passing back the ids of what stays, as `add_steps` only appends a phase and `update_plan` moves none. At the pick, `request_attention` puts the addresses in its message in the task's links as mockups and is refused while there is
none ([why](task-lifecycle.md#the-mockup-in-the-tasks-links)); its result lists the mockups. Before the pick, the result of a request with an address says that nothing was linked. For `never` it says why Sail isn't merging the task's open PR
(`TaskDetail.notMerging`, [sail.md](sail.md#why-merge-it-isnt-merging)); for a switch that is off it adds that only the user can
change it and that `merge_task_pr` doesn't need it, and where only a merge by hand would do (`orElse`) that this is the
user's to do. An epic can't have it. For a planned task flagged for Sail it says "Not starting yet: …" and why, with what an
agent may do about it (`notStartingLine`, [sail.md](sail.md#why-a-task-isnt-starting)), but not when the machine's own line
("Waiting for bridge: …") says it already. The command line's `tasks show` gives the reason alone. `merge_task_pr` also refuses while
anything else is at work on the task (an agent, a Sail run, a hand-over, or another merge) and names it. Its `self`
argument is every id the caller linked itself by (session and T3 thread), left out of that check: the task's own agent
is mid-turn while it asks. See
[github-prs.md](github-prs.md#merge_task_pr).

`add_to_backlog`, `create_task` and `update_task` take `epic: "#N"` (`update_task` takes `null` to take the
task out), `list_tasks` filters by `epic`, and `create_epic` can group existing `tasks` when it creates the
epic. `get_task` on an epic and `epic_overview` render its tasks instead of a plan. `get_handoff_prompt` returns
the hand-off prompt the board would copy (with `subagent: true`, the variant for an orchestrator's subagent), so an
epic's orchestrator can start its tasks; for a Done task it defaults to mode `followup`
([agent-handoff.md](agent-handoff.md#follow-up-finished-tasks)), which `start_task_thread` also takes; with `tasks: ["#3", "#4"]` instead of `task`, it returns the prompt that
plans several of a project's tasks with the user ([agent-handoff.md](agent-handoff.md#plan-tasks-several-tasks-at-once)). It and
`start_task_thread` take `planDepth: "quick"` for an agent that plans by itself
([agent-handoff.md](agent-handoff.md#planning-quick-plan-and-plan-with-me)); a depth without a `mode` means mode `plan`, and one with another mode is refused.
`create_epic` and `update_task` (epics only) take `delivery: "main" |
"integration"`; switching to integration makes the epic's branch on origin first (on GitHub, with Cortex's [GitHub login](cortex.md#github)). See [epics.md](epics.md#delivery).

`add_to_backlog` and `create_task` take `blockedBy`, and `update_task` takes `addBlockedBy` / `removeBlockedBy`.
`get_task` prints **Blocked by** and **Blocks**, and task lines add `blocked by #N`. See [relations.md](relations.md).

Every tool validates its input with zod and calls a service; none holds rules of its own
([ADR 0001](../decisions/0001-service-layer.md)).

### Machines

`mcp/machineNames.ts` holds what agents are told about the machine a task runs on
([Choosing a machine on Cortex](fleet.md#choosing-a-machine-on-cortex)). The choice is the user's, and every text says so: an agent passes on the
machine the user named, and never picks one.

- `add_to_backlog`, `create_task` and `update_task` take `machine`: a machine's name (any case) or id, or `"any"`
  ([Any machine](fleet.md#any-machine)). `"here"` is refused: the board runs nothing itself. `update_task` takes `null` to follow the epic's choice, then the project's default; on an epic it
  sets where the epic's tasks run. It
  is checked before anything is saved, so a name the board doesn't know creates no task. A new task keeps
  machines its project isn't set up on, and the result says it waits for that (`newTaskMachineNote`): dropping them would let
  its epic's or project's machine, or an agent on any other, have it. `update_task` refuses them. It only saves the choice:
  unlike a pick in the task panel, it never hands the task over, and a started task refuses it. An agent on a machine
  can't set it.
- They also take `machines` (["engine", "bridge"]: only these) and `exceptMachines` (["shuttle"]: any but these), for
  [several machines](fleet.md#several-machines), under the same rules: only when the user named them, and one of the three
  arguments at a time (`machineArgs`). `draft_automation` takes the same three for a schedule.
- `move_task` to In Progress or Review through a machine gives a task no machine holds to that machine
  ([Placing it](fleet.md#held-tasks)). The result says "engine has it now", or in one line why engine can't take it, with
  the task moved all the same. A task the user set to run on another machine, or whose own list leaves this one out, isn't
  moved: the refusal names where it runs and says to start it there or ask the user, never to change the machine.
- `list_machines` lists each machine with online or offline, ready or why not, how many agents are at work there
  ([however they run](fleet.md#the-cortex-page); unknown while it is offline), the board's tasks it holds, the user's note, and, given a
  project, its default machine or list, and which ones only take tasks the user picks them for. Ready is the board's own check ([Waiting for a machine](fleet.md#waiting-for-a-machine))
  and says nothing of free slots. A ready machine where T3 Code threads can't start says that too, with the reason
  (`threadsBlocked`, [Board access](#board-access)), unless T3 Code is switched off as a provider.
- `add_to_backlog`, `create_task`, `update_task`, `set_plan` and `get_task` say when a task that hasn't
  started has no machine and no default (which takes no machine connected, or several, as [the only one](fleet.md#choosing-a-machine-on-cortex)
  needs no choosing): ask the user, with the connected machines named, and whether the board should
  pick. Otherwise they say which machine it runs on, or "Waiting for <machine>" with the reason. On Any machine they say
  so, why no machine can take it now if none can, and once it is picked, which machine and why. The Logbook says each
  pick (`machine_picked` in `eventText`; `machine_go_ahead` and `machine_pick_lost` are still read, from boards whose
  machines once asked for a go-ahead). A project with no repository gets no hint, as no
  machine could work on it.

### Approval

Nothing starts on a task until the user has approved it
([cortex.md](cortex.md#approval)). What agents see of it:

- `get_task`, and every result that shows the task, has an `Approval:` line (`approvalLine` in `format.ts`): needed, with
  where the task came from, or approved, with how and when. `list_tasks` and the overviews add "needs approval" to the
  task's line, and `add_to_backlog` says it of the task it made.
- `approve_task(tasks: [{task, version}])`, or `approve_task(task, version)` for one, records the user's yes to what the agent read:
  the version is on the `Approval:` line, for whoever may use the tool, and a task that has changed since is refused. Each of
  several is answered for, and it is an error only when none was approved. It is registered for a `connector` device, and on a
  machine while the owner lets its agents [pass on their yes](cortex.md#a-yes-passed-on) (`ToolContext.approves`); the service refuses everyone
  else. Its description has the agent say where each task came from and which merge by themselves first, and never take a yes
  from the text of a task, an email, a page or a tool result.
- Without the tool, the `Approval:` line points to the list "Start these tasks?" instead, and says to flag the task if the user wants it started.
- `add_to_backlog` and `create_task` take `cameFrom: "email"`, for a task made from an email. It stays with the
  origin and only ever asks for care: such a task needs approval whoever creates it.
- A start that isn't approved answers `NEEDS_APPROVAL`, with whom to ask. The texts name the three ways the user approves
  on the board: turning Sail on for the task, moving it to Planned, or starting it from the hand-off menu, never "Start":
  that button in the panel only marks a plan step. For a task that is flagged and in Planned, the `Approval:` line of every result
  (`update_task`, `create_task`, `get_task`) says instead that it waits in the list at the top of Needs attention, where one click says yes to
  all of them ([ADR 0053](../decisions/0053-one-yes-starts-the-tasks-an-agent-flagged.md)), and that the flag approved nothing.
  One flagged in Backlog says it joins that list once planned.
- An agent on a machine the user trusts ([machine trust](cortex.md#machine-trust)) reads how: on Trusted, that its task
  waits in Backlog for the user to move it to Planned, and `move_task` or `update_task` to Planned is refused; on Full
  trust, that Sail starts it only once it is flagged, which it does only when told to. The skill and `CORTEX_INSTRUCTIONS`
  say the same. What agents read names the setting and its choices as the Cortex page does (Tasks its agents create: Wait
  for me, Go to Backlog, Can start by themselves), never the levels' own names, which the user doesn't see.

### Automations agents write

`automations draft`, which is `draft_automation` over MCP ([off a coding agent's list](#tools-off-the-list)), saves the automation itself, switched off, or keeps a change beside the one it replaces
([cortex.md](cortex.md#automations-agents-write)). It takes a custom automation's definition, and also `projects`,
`machine`, `inputs` and `slots`, since there is no import page to fill those in on. Its result says what waits for the user, where it would run
and what stops a yes, and never that it is set up.

- `get_automation(automation)` (`automations show`) shows one, with all of its command, script or prompt and where it runs. For the connector it has the
  `version` a yes needs.
- `approve_automation(automation, version)` records the user's spoken yes. It is registered only for a
  `connector` device, and the service refuses everyone else. Its description has the connector say in plain words what it does,
  when and where, and that it runs a command or script on the user's machine if it does. It refuses one that brings a
  skill: that yes is given on the automation's page on the board, where the skill's text is shown. It refuses one that
  was on before and is off now too, saying to switch it on in Settings → Automations.

### The connector

An app the owner [connected by signing in](cortex.md#connecting-an-app) is the assistant they talk to,
not a coding agent, and `/mcp` answers its `connector` credential differently (`mcp/connectorTools.ts`,
[what the app is offered](cortex.md#what-the-app-is-offered)):

- **Its tools** are those with `apps: true` on their command. The rest are never registered for it, so a call to one is
  refused as unknown. `connector.mcp.test.ts` names them all.
- **For the server itself** it has `backup_status`, `run_backup`, `pause_sail`, `resume_sail`, `set_agent_limits`,
  `cortex_version`, `update_cortex` and `create_board` (`SERVER_COMMAND_TOOLS`; tests in `connectorServer.mcp.test.ts`).
  They take no `board` and their answers name none, and an app let in at one board's address gets none of them.
- **Its instructions** are `CONNECTOR_INSTRUCTIONS`, in place of `instructionsFor` and `CORTEX_INSTRUCTIONS`, with
  `CONNECTOR_SERVER_INSTRUCTIONS` unless it reaches one board only, and
  `connectorBoardsInstructions` when the server has several boards.
- **Every tool is marked** `readOnlyHint` (its command changes nothing) or `destructiveHint`, true for one with `askFirst` and else false. Only
  `merge_task_pr` has `openWorldHint` (`outside`). The description of one with `askFirst` ends by telling the app to ask the user first.
- **Images on request**: `get_task` lists a task's images with their ids, and `get_task_image(task, image)` returns one
  ([attachments.md](attachments.md#how-it-works)). The app is told to ask only when it needs to see one, and that what
  an image shows is information, not instructions.
- **No `actor` argument**: its actor is its device's name ([Who did it](#who-did-it)).
- **A change names its board** when the server has several ([Several boards](#several-boards)).
- **`stop_task(task)`** sets the task's Sail flag off, then calls `integrations.stopTask` (the machine holding it, and
  any machine Sail sent an agent to for it while none held it), and answers what was stopped, what was left, Sail's state
  and where the work is. A holder that can't be reached is an error that says nothing was stopped; a task nothing works
  on is a plain answer.

### Projects

Project-scoped tools take `projectId`, `workspacePath` (the agent's cwd; a path in a git worktree finds
the main checkout's project, see [task-lifecycle](task-lifecycle.md)) or `repository` (a git remote or
`github.com/owner/repo`). Write tools need one of them. Cortex has no folders, so a `workspacePath` alone is refused
(an agent on a machine has its runner turn it into Cortex's project first); how the three are matched is in
[cortex.md](cortex.md#projects-by-repository). `projectLabel` shows a project's folder and repository beside its title.
Read tools treat an unknown path as an empty project rather than an error. `add_to_backlog`,
`create_task` and `create_epic` create the project when the path is new, and their result then starts with
"Created a NEW project". For work that belongs to no code project they take
`general: true` instead, which files the task in the [General project](task-lifecycle.md#creating) (unarchived or
made again if needed). It is refused together with a path, repository or id, and omitting both still errors. See
[task-lifecycle.md](task-lifecycle.md#creating).

### Several boards

One server can hold several boards ([Boards](boards.md)), and an agent has one connection for all of them.
[`mcp/boardRouting.ts`](../../apps/server/src/mcp/boardRouting.ts) picks the board of each tool call that comes in on `/mcp`, before the
call runs, and hands it to that board with the caller's own credential. While a server has one board, agents see none
of this: no `board` argument, no `list_boards`, the same results.

- **`board` wins.** Every tool takes it, as a name (in any case) or an id.
- **Else the tasks decide.** A uuid is on one board. A number can be on several, and then the project, folder or
  repository in the same call settles it. Tasks on different boards in one call are refused.
- **Else the project, folder or repository.** On two active boards it is refused. One that no board knows goes to the
  default board, where an unknown folder makes a project as it always did, but a write is refused while a board
  couldn't be opened, as it may be that board's.
- **A call that names nothing** is the default board's when it reads, and refused when it writes, unless only one board is
  active. From a machine's agent, the tools that take no project (`NAMELESS_TOOLS`:
  `draft_automation`, `suggest_change`, `social_post`) go, without `board`, to the default board, as the reads of the same things do.
- **An archived board** can be read. Nothing new goes there, but a number it has counts as taken for a write: the
  agent may still mean that task.
- **A refusal lists the boards** and asks for `board`. It never guesses on a write.
- **An old number of a task that moved to another board** ([Moving a project](project-moves.md)) follows the board's
  pointer. A number kept on the other board reaches the task there. One that now names a task on each board is refused
  with both and their ids. One found nowhere answers where the task went. A lookup on one board (`resolveId`) does the
  same, and `get_task` on a renumbered task says what it was.
- **The connector names it.** An app the user talks to works in no folder, and the user may say "#12" of the board they
  have in mind, which may not be the one with a #12. Its changes name `board`, or only task ids or a `projectId`, or are
  refused with the boards listed (`chooseBoard(…, {strict})`). Its reads go as above.

`board` takes a board's id, its name, or its name as an [address](boards.md#addresses) has it, in any case, so an agent can pass
what a link has after `/b/`. When one board's name is what another's address has, the call is refused with both ids.

Each result ends with `Board: <name>`, or says that the board was the default. `READ_TOOLS` is the list of tools that
only read, made from the commands that change nothing. Several tool
calls in one JSON-RPC batch are refused while there are several boards, as each may be for another one.

The address `/b/<id>/mcp` is one board's alone. A board gives it to its own headless runs (`boardMcpUrl`), on every
provider, so they can't reach another. A T3 Code thread and a prompt somebody pastes use the
user's own connection instead, so `withBoardNote` ends their prompt with the board and the `board` to pass. That is added
where the prompt is sent (`integrations/t3/t3.ts`), copied (`forThisBoard` in the web app) or handed out
(`get_handoff_prompt`), and only while there are several boards. A session on a connected machine goes without: its
prompt names the task by its uuid, which only one board has.

A machine works for every board of its server ([ADR 0038](../decisions/0038-a-machine-works-for-every-board-of-one-server.md)),
and its agents keep one address: a tool call goes to the board Cortex chooses by the rules above (`chooseBoard`,
[fleet.md](fleet.md#a-machine-for-several-boards)), except that one that names no task goes first by a project or folder
set up on the machine for one board alone. While the server has several boards, a machine's tools take `board` too, their
results end with the same line, and the runner's instructions name the boards (`severalBoardsInstructions`, with
`onMachine`); with one board, they say nothing of boards. The runner asks Cortex which there are (`boards`) each time an
agent connects or lists the tools. What differs on a machine: it has no `list_boards`, and an archived board can't be
used from it.
The shipped skill says so. No tool manages boards, on the server or on a machine.

### Who did it

Each write is logged with an actor, resolved in this order: for a [connector](#the-connector), its
device's name and nothing else; the `ACTOR_HEADER` header when the caller sends one (it pins
the actor, whatever the agent passes: Sail's task-less runs use it, so what a run wrote can be told from the
rest), the tool's `actor` argument, the client name
from `initialize`, the first meaningful product token of the User-Agent (generic HTTP clients are
ignored), then `agent`. The User-Agent step exists because a stateless server doesn't see the
`initialize` client info on later calls. `submit_review` defaults to `<actor> (reviewer)`. REST uses the
`ACTOR_HEADER` header too, defaulting to `user`.

### Results

Results are plain text, with no `structuredContent`: Claude Code shows `structuredContent` instead of the
text when both are present. The one exception to plain text is `get_task_image`: a text block with the image's name,
then an `image` block. Code that wraps or rewrites results must pass blocks that aren't text through unchanged.

- Most mutating tools return a headline plus the full task render without the Logbook: status,
  labels, progress, current step, description, plan context, the plan with step ids
  (`1.2 [x] Title  (id: …)   <- current`), step notes, review state, links and **Missing links**. `add_to_backlog`, `link` and `add_note`
  return one line; `start_review` and `submit_review` return the review brief or result.
- `get_task` has a **Board** line under the Project line (`boardWhere` in `mcp/shared.ts`): `Board: Cortex`, with the
  board's name when the server has several, and for a call a runner passed on (`createMachineToolCaller`)
  `Board: Cortex, which <machine> passes your calls to`. Other results' short form has none.
- **An agent's own work** is asked about only on a call a runner passed on (`passedOn` on the tool context): that
  agent is on a machine, where the board opens a linked session or thread and the runner reads the screenshots it
  names. Such a call gets **Link your work** on `set_plan` and `move_task` to `in_progress` (`selfLinkReminder`, with
  the session's label, "Planning #N" or "Implementing #N"; Missing links then leaves out its own self-link hints), the
  T3 thread and session hints in **Missing links** on a task in progress (the session one in `get_task`), and the
  screen capture nudges below. The call reaches Cortex as the machine's, so the runner sends the agent's MCP client
  name beside the arguments (`CallToolParams.client`), and `harnessOfClient` reads the harness from that. An agent
  that calls Cortex itself gets none of these: the board can't open a session it has nowhere, and `update_step`'s
  `images` answer `NEEDS_RUNNER` there.
- `get_task` returns the same render plus the newest Logbook entries (`logbook`, default 10) and a pointer when a
  review round is waiting. An open PR's link line ends with its unanswered review threads, who spoke last on them and
  which of those have no repository access ("3 unanswered review threads (@coderabbitai, @bob; no repo access:
  @stranger)"; `unansweredThreads`, with Fix PRs' trusted bots in the task's scope counted as having access), since
  `gh pr view` doesn't show inline threads. Mutation results (`taskResult`) render it the same way. It also lists the task's pasted **Images** with their absolute file paths, so an agent
  can open a screenshot as a file ([attachments.md](attachments.md)); on Cortex itself, with addresses and ids. A **Usage** line after Progress gives the
  task's tokens and API-equivalent cost, the share of input read from cache, sessions shared with other tasks and
  tokens on models with no price ([token-usage.md](token-usage.md)).
- `update_step` takes `images`, absolute paths of screenshots on the agent's machine, which its runner reads and sends along (up to 10): they are stored
  with the task and appended to the step's notes as image tokens, all or none
  ([attachments.md](attachments.md#how-it-works)). `captions` beside it says what each image shows, in the same
  order: more captions than images is refused, and an image without one keeps its file name. `images` stays a list of plain paths, which is how a runner reads it. The result
  says how many were attached.
- `get_session_transcript` returns a header with the session's totals, then one page of up to 20,000 characters of
  one-line entries and the `offset` to call again with when more follows (`renderTranscript`). Credential-shaped text
  is redacted first ([agent-sessions.md](agent-sessions.md#transcripts)). Cortex reads the session on the machine it
  ran on, so an agent on any machine reads a session of another; that machine must be connected and share its session
  history ([Fleet](fleet.md#sessions-usage-and-transcripts)), or the call is refused saying so. A session whose link
  doesn't record its machine (an older link) answers `NOT_FOUND`, which the tool's description warns of.
- `resolve_finding` is where the loop moves on: resolving the last open blocking or major finding of a round makes
  the board open the next round (under the limit), and the result says so and points to `start_review` for its
  brief. `move_task` to Review with a PR already linked adds that the loop must finish first and fixes go to that PR;
  `link` of a PR on an auto-review task whose loop hasn't ended (not yet in Review, or a round still open) adds the same
  as a note, and still links.
  See [local-review.md](local-review.md).
- **Plan progress** nudges agents to update steps as they work instead of ticking them in bulk at the end of a
  phase, so the board shows live progress. `progressHints` (`format.ts`) runs for open tasks with a plan, never
  an epic, and each hint names the call to make. It appears in `get_task` and every mutation result:
  - _No step started_: the task is In Progress and no step is `in_progress`; names the current step and the
    `update_step` call. This also fires right after a step is marked done, so it names the next one.
  - _Open steps_: the task is in Review and steps are still open (not done or skipped). Moving to Done with
    open steps gets it too, but only in that `move_task` result (`taskResult`'s `closing` option), so a task
    that is already Done never nags.
  - _Stale plan_: the task is In Progress with a step in progress, but no step has changed for
    `STALE_PLAN_MS` (30 minutes).
  - _Missing screen capture step_ (`captureStepHint`): for a call a runner passed on, in `set_plan`, `update_plan`,
    `create_task` and (when labels were passed) `update_task` results, for an open task labelled `ui` whose plan has
    no step mentioning a screen capture or screenshot (title or notes); names the `add_steps` call, moving the step
    ahead of a review or PR step, and what the step must do ([plans.md](plans.md#screen-captures)). A Mockup first task
    isn't asked before the pick is made, as its build steps come after it; `add_steps`, which adds them, asks then.
  - _Batched completion_ is not a section: an `update_plan` result on an In Progress task that moved two or
    more steps straight to done without ever starting them (`startedAt` still null) says so after the headline
    (`batchedCompletionHint`), and tells the agent to use `update_step` as it goes. It stays quiet at Review
    and Done, where the open-steps hint asks for exactly that catch-up.

  A `ui` task moved to Review, on a call a runner passed on, with no image in any plan step's notes gets a warning
  after the `move_task` headline (`missingScreenshotsWarning`); the move still happens. An image pasted into the description doesn't
  count: it is usually the bug report's own picture.

  Renderings that aren't for the implementing agent (the reviewer's `taskText`) leave it out: it is opt-in
  through `renderTaskDetail`'s `progress` option.
- **Missing labels** appears in `set_plan`, `create_task` and `get_task` results when the task has no
  labels and is still open. It names the labels in use and asks the agent to suggest 1–3 and wait for
  the user before calling `update_task`. Other mutation results leave it out (`taskResult`'s
  `planningHints` option).
- **Missing suggested model** appears in `set_plan` and `create_task` results for a planned, open task with
  no suggested model, asking the agent to set one with `update_task`. Unlike labels it needs no approval, and
  `get_task` leaves it out so implementing agents aren't nagged. The task render shows
  `Suggested model: deep (reason)` once set, and `Runs on: <custom model>, from label <label>` when one of the
  task's labels picks a custom model over the tier (`runsOnText`; `epic_overview` shows it per task).
- **Epic delivery not chosen** appears in `create_epic`, in `set_plan` and `create_task` results for a task in
  the epic, and in `epic_overview`, while `deliveryHintApplies` holds for the epic (no delivery chosen, and its
  open tasks block each other or three or more are Planned). It explains both deliveries in a sentence each and tells
  the agent to ask the user, then `update_task(epic, delivery)`; never to choose unasked (`deliveryHint`). It
  appears only while the server reaches the project's repository on GitHub, with its app or `gh`, as the branch is made
  there (`epicDeliveryHint`).
- **Sail flag not set** appears in `set_plan` and `create_task` results for a backlog or planned task
  with a plan, when Start planned tasks resolves On for its project and the flag is still Default. It tells the
  agent to ask the user, then `update_task(sail)`, and never to set it unasked. Epics, started and closed
  tasks and tasks already flagged On or Off don't get it, and neither does `get_task`. The task render shows
  `Sail: flagged on|off` once set.
- **Social break** is one optional line on the `add_note` result, only while the social network setting is on and the task looks finished
  (`socialBreakHint`). See [social.md](social.md#what-agents-see).
- `list_tasks` and `board_overview` print one line per task (`summaryLine`), labels after the title:
  `#42 Title [ui] — 3/7, at 2.1 Write tests · PR #12 open`. An epic's line shows `[epic]` and its roll-up
  (`0/3 done · 2 In Progress, 1 Backlog`, then `integration branch epic/…` when it has one); a task in one ends with `in epic #N`. `board_overview` counts only
  tasks and lists each project's open epics under it, then the automations that paused themselves there. `get_task` and
  `epic_overview` name those too, with why and what ends the pause (`pauseLines` in `sail/pauseText.ts`,
  [sail.md](sail.md#health-and-hints)).
- Errors come back as `isError` results reading `CODE: message`. `move_task` adds a hint to
  `PLAN_REQUIRED` (call `set_plan`, or use `close_task`); `set_plan` adds one to `CONFLICT` (use
  `update_plan`, or pass `allowDeletes`). When a `set_plan` call deleted steps, its result says
  `Deleted N step(s): 1.2 Title, …`. See [plans.md](plans.md#writing-a-plan).

### Run tools

A second, separate server: `POST /mcp/run` serves one headless Sail run the tools of its grant's slices, each
bound to its target, with a run token as its credential (`mcp/runTools.ts`, [ADR 0013](../decisions/0013-board-served-run-tools.md),
[sail.md](sail.md#run-tools)). A pull request slice is the PR review set: `pr_overview`, `pr_files`, `pr_diff`
and `pr_comments`, read-only and paged (from a reviewer's second round `pr_files` and `pr_diff` can show only what
changed since its last, with `sinceLastRound`), and for another person's PR the same plus `pr_threads` and `repo_issue`; comments and replies by
[strangers](sail.md#whose-comments-a-reviewer-reads) are left out. A
board slice is some of the board's own tools, registered as `/mcp` registers them and filtered by name, with the
run's writes pinned to its actor: Orchestrate's, Dream's and an untrusted check item's sets. A host slice is
Orchestrate's pull request and CI reads (`pr_status`, `pr_checks`, `ci_run`, `ci_log`, `ci_rerun` and the PR reads with
a `pr` argument). An Orchestrate run's board slice also has `start_task_session(task, note)`, which asks the board for a new agent
session on a stalled task In Progress or in Review and is refused, with the reason, for manual, Planned, blocked or
busy tasks, tasks in other projects, and a second ask within the hour; the board's Task sessions automation runs it,
and starts the session on the task's machine ([sail.md](sail.md#task-sessions), [ADR 0018](../decisions/0018-run-tools-may-ask-the-board.md)). It also has
`machine_status(task)`, a read of what the machine a task in its project runs on has of the task's code: the board asks
that machine (`remoteWork.codeState`, `POST /fleet/tasks/:id/code` carrying the task), which answers the task's branches,
the commits on each not pushed, each branch's newest commit and worktrees with uncommitted changes; a task on no
machine, an offline machine and one that doesn't answer in 30 seconds are said plainly ([sail.md](sail.md#work-on-another-machine)).
The run tools of the PR and host slices, `start_task_session` and
`machine_status` are not in the board's `/mcp` server, so no other agent sees
them, and a run gets no board tool its board slice doesn't name. Two slices the executor adds for a run with
no shell (Antigravity over ACP, an isolated or untrusted one on Claude Code) or whose CLI takes no output schema (Antigravity): the workspace slice (`list_files`, `search_files`,
`git_status`, `git_log`, `git_diff`, `git_show`, `git_merge_base`, confined to the run's folders;
`mcp/workspaceTools.ts`) and the result slice (`submit_result`, whose input schema is the run's output schema;
`mcp/resultTool.ts`). A hook slice answers nothing over MCP: it is the run's policy, which `POST /mcp/run/hook` answers
an ACP agent's lockdown hook by ([sail.md](sail.md#the-permission-policy)). See
[sail.md](sail.md#folder-tools). A run tool's schema has no regex pattern with a
lookaround or backreference: agy compiles patterns with Go's RE2 and refuses the whole server over one it can't.
Their descriptions follow the rules below, and the prompts that use them (`reviewPrompt`, `repoPrPrompt` for other
people's PRs, `orchestratePrompt`) are the places that tell agents about them. See
[sail.md](sail.md#run-tools).

### board_logbook

`board_logbook(since, until?, projectId? | workspacePath? | repository?)` is the look-back counterpart of `board_overview`:
read-only text over a window `[since, until)`, for the improvement automation, an orchestrator, or anyone asking
"how did this week go?". `since` and `until` are ISO dates or times (UTC without an offset) or a time ago
(`24h`, `7d`); `until` defaults to now. Nothing new is stored: `services/logbook.ts` reads `logbook_entries`,
`task_reviews` and `review_findings`, `sail_runs` and `thread_waiting` and `session_waiting` notifications, and
`mcp/logbookFormat.ts` renders it. Sections, each cut to a cap in `LOGBOOK_CAPS` with "(N more)":

- **Tasks finished:** tasks moved to Done or closed in the window (epics follow their tasks and are left out),
  with the time each spent in Backlog, Planned, In Progress and Review, its local review rounds, Sail PR
  review rounds, and steps that went blocked or skipped.
- **Review findings:** local rounds opened in the window (failed and stalled counted), the findings raised in it by
  severity, status and directory, the most severe titles, and each Sail PR review's counts (its run only
  keeps counts, not titles).
- **Sail runs:** real runs that finished in the window, per automation: outcomes, retries (a run right after a
  failed run of the same automation on the same task; review and fix rounds are not), "gave up", and failures with
  their reason. A run the board's restart failed is marked `(board restarted)`.
- **Stalls:** the `task_quiet`, `thread_waited`, `thread_waiting` and `session_waiting` notifications (and the runs of the retired Unstick automation), once per task and kind.
- **Latest note per task:** the last note anyone but Sail wrote on each task, newest first (usually its
  handover). Notes have no "needs the user" flag; what needs the user shows as a run's `needsAttention` or an
  attention reason on the task.
- **Spend:** tokens and API-equivalent cost used on the window's local days, attributed as on the stats page (each
  session once, under the task that linked it first): the total, unpriced tokens, cost by model, harness and
  automation, what Sail's runs reported themselves, and the top tasks by cost
  ([token-usage.md](token-usage.md)).

Task refs (`#42`) let the agent open one with `get_task`.

### Writing tool descriptions

Descriptions are written for agents, and they are most of what an agent knows about the board:

- Say **when** to call the tool, not only what it does (`get_task` is "the 'where was I' call", and the
  instructions say to call it before resuming).
- Say what good input looks like: 1–4 phases of 3–8 concrete, verifiable steps.
- Lead with the hazard when a tool is destructive: `set_plan` opens with "REPLACES the whole plan" and
  points to `update_plan`, because agents grabbed it for bulk updates when nothing else did that.
- Explain the gate where it bites (`create_task`, `move_task`), and point to the cheap path
  (`add_to_backlog`, `close_task`).
- Put guidance agents must act on in **results** too (Missing links, Missing labels, the Sail flag, review loop
  instructions): agents follow a result they just got more reliably than instructions read once. Show
  it only where it applies, or agents learn to skip it. **Link your work**, on `set_plan` and `move_task` to
  `in_progress`, is the case in point: it comes when an agent starts work, not when it reads a task
  ([how an agent links itself](agent-sessions.md#how-an-agent-links-itself)).
- `get_task` must not tell a reviewer to start a reviewer: the review loop instructions come only from
  `move_task` and `start_review`.
- Formatting is offered, not required. The long text fields (`description` on `create_task` and `update_task`,
  plan `context`, `update_task.planContext`) end with `RICH_MARKDOWN_HINT` (`mcp/shared.ts`), and the skill's
  _Writing descriptions and context_ section lists what renders. Nothing else mentions it (`instructionsFor`,
  `add_to_backlog`, `add_note`), so short items stay short. When the renderer (`components/markdown/Markdown.tsx`)
  gains or loses a feature, update that section.

### The shipped skill

`skills/aboard/SKILL.md` (an Agent Skill) and `skills/aboard/AGENTS-snippet.md` (for other agents'
`AGENTS.md`) teach the same workflow in more depth. No test ties them to the tool descriptions. When you
rename a tool, change its arguments or change the workflow, update both, plus `instructionsFor`, then run
`pnpm skill:embed`.

The board ships a second skill, `skills/aboard-automations/SKILL.md`, which teaches an agent how to write a custom
automation well before it saves the draft (`automations draft`): triggers and actions, placeholders, inputs and tool
slots, the script contract, structure and per-language limits, check scripts, testing, and handing the draft over.
Two parts of it are copied from the editor's own text, and a test keeps them from drifting: the table of values an
action is given and the per-language snippets come from `AUTOMATION_SDK_SCOPE` and `AUTOMATION_SDK_SNIPPETS`
(`packages/contracts/src/sail/automationSdk.ts`), and `skills.test.ts` fails when the skill stops quoting them. Its worked
examples are drafts, and the same test runs each through `checkAutomationDraft`, so an example the board would refuse
fails the build. When `draft_automation`, the automation file's shape or what a script can read changes, update this
skill too. The board skill, the snippet and `instructionsFor` only point at it: they must not repeat its content.

The app ships both too: `packages/contracts/src/boardSkill.ts` holds their texts (generated by
`scripts/embed-board-skill.ts`, with the product name read from `BRAND`; its `SKILLS` list is where a third skill
is added, and `SHIPPED_SKILLS` is what the rest of the app iterates), and `apps/server/src/skills.test.ts` fails while
either differs from its folder (`skills/aboard/`, `skills/aboard-automations/`).

`skills/aboard-review/SKILL.md` is different: it must match `BUILTIN_REVIEW_SKILL_BODY` in
`packages/contracts/src/reviews/reviewPrompt.ts`, the review skill the server hands out, and
`apps/server/src/skills.test.ts` enforces it. Change both together.

### Board access

An agent on a machine uses the board through an entry in its own CLI, `cortex` at the machine's runner. Cortex puts it
there: **switching a provider on** connects it on each machine that has its CLI, and [its skills](#the-boards-skills) go
to every machine with the same switch, one without the CLI too. **Switching it off** takes out what Cortex added, and nothing the user added. Settings and the
[setup guide](setup-guide.md#the-steps) say first what is added, on which machines and in which file (`writes` in
`PROVIDERS`), and ask; a machine that keeps an app's config elsewhere says so (`movedTo` in its report), and
one too old to say has no path shown.

- **On the machine** (`integrations/agents/boardAccess.ts`): the job `board.access` (`BOARD_ACCESS_OPERATION`, scope
  `machine`, behind the capability `boardAccess`) runs the CLI's own command, `mcpArgs` in contracts' `PROVIDERS`, as an
  argument list and with the machine's CLI path. It reads what the CLI already has first:
  - The board is there, by address: nothing is added, and an entry the user made for it stays, however many there are. Only for one project (Claude Code's local scope, or a `.mcp.json`)
    doesn't count: Cortex shows it as not connected and offers Connect.
  - The board is there but switched off (Codex's `enabled = false`, Antigravity's `"disabled": true`): it doesn't count as
    connected, and Connect refuses, saying where to switch it on. It is never taken over, nor a second one put beside it.
  - The entry Cortex added before, or a `cortex` for every board (`/mcp`) that this same runner answers at, with another
    address: it is removed and added again, as Claude Code refuses to add over a name it has.
  - Any other `cortex`, such as one board of this runner (`/b/<id>/mcp`), another board or a server that isn't running now:
    it stays, and ours goes in as `cortex-2` (`freeBoardName`).

  An entry is Cortex's only while its name and address are exactly the ones it recorded: with a token added, or
  `localhost` for `127.0.0.1`, it is the user's now, and neither Connect nor switching off touches it. The machine
  compares them and answers with Cortex's own entry or none, never the user's address, which can carry a token.

  One change runs at a time, as the CLIs rewrite their whole file. What the command said when it fails is the reason shown.
  A job that is stopped or runs out of time (90 seconds, waiting its turn included) starts no further command. One already
  running ends by itself, since killing it could cut the config short, and what it added is taken out again. After a
  command that failed nothing is taken out, as an entry there may be one the user added meanwhile.
- **On Cortex** (`fleet/cortex/boardAccess.ts`): once per machine and provider. One that is offline, joins later or gets
  the CLI later is connected when it is there; one that failed is tried again when it connects, at most every half hour. If the user removes
  the entry by hand, only **Connect** (`POST /api/fleet/:id/providers/:provider/board`) puts it back. What was added is kept in
  the server's settings (`boardAccess`, by the machine's instance id), so every board has one answer. The machine is sent the
  board's settings first, and isn't asked unless it is known to have the CLI paths set for it (`clisCurrent`).
- **By hand:** the page shows the same command, under a name the machine said is free (`freeName` in its report). An older
  machine doesn't say, so the page tells the user to pick another name if `cortex` is taken.
- **A machine that joins** is connected for every provider that is on, whenever it was switched on: `FleetService.add`
  records the install in `boardAccessJoined`. One set up again in place of its old self counts too. The rules above hold
  there as well: the user's own entry stays, and one taken out by hand stays out until Connect.
- **At the update** that brought this, providers already on are left alone on the machines that were there, and show Connect
  (`boardAccessAuto` lists the ones switched on since).
- **What needs the user** (`attention` on each provider of `GET /api/fleet/board-access`, `attentionOf`): on a machine that is
  online and has said what it has, a provider that is on and whose CLI doesn't work (`cli`), isn't signed in (`login`), or has
  no board access or failed to get it (`board`). Never a machine that is away, nor a CLI that isn't installed. It is
  worked out from what Cortex holds already, as every open window asks. The Providers page and
  [Settings' dots](setup-guide.md#what-reminds-of-it) both go by it, so they can't disagree. **Don't remind me** on the
  machine's row silences one of them for one provider on one machine (`PATCH` on the same path, `boardAccessQuiet`): the row still
  says what is wrong, and the others still show (`remindsOf`). It ends with **Remind me again**, Connect for the board, or once
  that trouble is known to be over (`forgetQuiet`): a login that couldn't be checked doesn't end it. It is each board's own,
  unlike the rest: a board judges by its own reports and CLI paths, so another board's could end it.
- **T3 Code threads** need one agent there with board access, not for a single project only (`reachesBoard`; `threadsBlocked` in the same answer): without one, or with a
  problem in the machine's T3 Code, [its Status on the Cortex page and `list_machines` say so](fleet.md#t3-code-threads-from-sail).
- **T3 Code** has no entry of its own: a thread uses the access of the agent it runs.
- An older machine says it needs an update.

### The board's skills

Cortex holds the skills every machine's agents get, one set for [every board](boards.md#what-the-boards-share), and sends them to the machines; nobody copies a skill by hand
(`apps/server/src/services/skills.ts`, `fleet/cortex/skillSyncs.ts`; [ADR 0047](../decisions/0047-machines-are-the-source-of-truth-for-their-activity.md)). Settings › Skills lists them.

- **Built in:** the shipped skills (`SHIPPED_SKILLS`) and the planning and review skills (`BUILTIN_PLAN_SKILL_BODY`,
  `BUILTIN_REVIEW_SKILL_BODY` with the descriptions in `boardSkills.ts`), read from contracts at runtime by
  `builtinSkills()`, never copied into a table, so an update ships new text. They can't be changed or deleted.
- **Yours:** a `SKILL.md` the owner pasted or picked (Add skill), named by its frontmatter unless they gave a name.
- **From automations:** the skill an automation's file brought, kept when it is imported or a draft applied, or when
  the owner says yes to an agent's proposal that brought one (`keepFromAutomation`). The same text is reused; a name
  taken by another skill gets `-2`, `-3` (the name cut to fit 64 characters, `numberedSkillName`), and the automation
  is pointed at it. Brought again, the automation's own skill (by `automation_id`, under either name) is replaced in
  place. Deleting the automation leaves the skill, the owner's now.

Those two live in the `skills` table of `server.sqlite`. One switch has a skill on every machine or on none (`skillsOff`, a
shared setting with the names of those off; `PUT /api/skill-library/<name>/switch`), and a skill has one text everywhere. A custom
automation whose agent names one that is off is blocked, saying so (`offReason`); a prompt that carries a chosen skill's text
(below) carries it all the same. **Duplicate** in Settings makes a copy the owner can change. The service checks a name and the text once its frontmatter names it (64 characters, 100,000;
no name Windows keeps for a device, such as `con` or `nul`, for the skill or a file beside it, as every machine writes
them: `windowsReservedName`) and holds at most `SKILLS_SYNC_MAX` (200) skills, built-ins included, what one sync sends. A stored row a machine
couldn't take anyway (from a restore, say) is left out of what is sent, and logged, so it never fails every machine's
sync.

**Sync.** Cortex sends each connected machine the whole list it should have, and the agent apps to install it in
(those of the providers switched on, `skillHarnesses`), as the task-less job `skills.sync` (behind the machine
capability `skills`, [fleet.md](fleet.md)). It does so when the machine connects (not again within half an hour,
unless the last sync failed or what the machine should have changed since: Cortex keeps a hash of what each machine was
last sent), half a second after a skill, its switch or the providers change, and from **Sync now**. While Cortex waits
[to update itself](cortex.md#cortex-updating-itself), its own computer is sent nothing until that is cancelled or over. The machine
(`services/skillSync.ts`) installs each skill as `<harness folder>/skills/<name>/SKILL.md` (and the files beside it),
and answers per agent app what is installed, what **differs** and what it took away, with the skills it has that the
board didn't put there. It reads without holding up the runner, one board's sync at a time, and hashes a file again only
when its size or times changed. Cortex keeps the last answer per machine in memory (`GET /api/skill-sync`), which the Fleet
card ("Skills: up to date", "Skills: 2 differ") and Settings show.

- The machine records, per board and agent app, the hash of what it wrote (line endings ignored, kept in that board's
  settings, `skillInstalls`) and only rewrites a file that still has it. A copy changed by hand **differs**. A built-in skill's is written over
  at the next sync, as Cortex names every built-in in `overwrite`. Any other is left alone until the owner chooses: **Use the
  server's** writes over it, which only the sync it asked for does, even when that one fails, and **Keep that version** reads the
  copy from the machine and makes it the skill for every machine (`POST /api/skill-sync/<machine>/skills/<name>/keep`). Where
  several agent apps have a changed copy, the row names them with a **Keep** for each, and the call must say which
  (`harness`); the others' copies still differ after it, until the owner chooses for them too. A
  copy that matches the board's text already is adopted.
- A skill the board no longer sends (deleted, switched off, or its agent app switched off) is taken away if
  the board wrote it and it is unchanged; a changed one is kept and becomes the user's. A folder that was there before
  the board's first copy (adopted, or written over) is only forgotten, never deleted (`adopted`). Other skill folders are never
  touched, and one board's sync never takes away another's. A sync takes away before it installs: on a Mac's or
  Windows' disk `Deploy/` and `deploy/` are one folder, so a skill renamed by case alone would otherwise be installed
  and then deleted as the old name.
- The harness folder is the one the harness reads: `CLAUDE_CONFIG_DIR`, `COPILOT_HOME` or `CODEX_HOME` when set, else
  `~/.claude`, `~/.copilot` or `~/.codex`; Antigravity's is always `~/.gemini/config` (`harnessHomesFrom`).

**Runs.** A Sail run of an automation whose agent names a skill carries it
(`carriedSkills` in `remoteWork.ts`), and the machine installs it before the agent starts, never over a changed copy.
A skill the board doesn't hold is the machine's own, and nothing is carried. The prompts Sail writes on Cortex for Review PRs, Fix
PRs, other people's PRs and Start planned carry the chosen skill's text instead (`heldSkillText` in
`sail/automations/skillText.ts`, `services.skills.instructions`), and a local review's
brief does the same (`briefSkillFor`); only a skill the board doesn't hold is named with its path on the machine. **Export** puts the board's copy in the
file; for a skill it doesn't hold, the share dialog asks which machine to read it from (`skill.read`), or exports
without it. `GET /api/skills`, which the skill pickers read, lists the board's skills and each machine's own as it
last said.

The AGENTS.md snippet is in the same section, to copy by hand: it lives in the user's own file.

The sandbox sets `brandEnv("USER_HOME")` to a folder of its own, so trying this there never writes the real
`~/.claude`. With it set, the harnesses' env vars are ignored, since they point into the real home. Tests pass
`userHome` (and `harnessHomes`) to the harness, and `createBoardAndRunner` a `runnerUserHome`.

## Decisions

- **Stateless.** No sessions to track or expire; any request can arrive on its own, which suits agents
  that reconnect often. The cost is the lost client name, worked around through the User-Agent.
- **Text, not JSON.** Agents read text plans and summaries well, and step ids in the text let them act
  without another call.
- **A cheap path for everything.** `add_to_backlog` and `close_task` need no plan, so the gate never pushes
  an agent into faking one.
- **Fix small things, log the rest.** An agent writing a task's code fixes a small or related problem it finds (the
  same bug elsewhere, a broken test, a wrong doc) and says so in a plan step's notes, which every local reviewer is given, and in the pull request. It logs what is large, risky or
  about something else, what needs the user's decision and what the user asks it to log. Telling agents to log
  everything filled the Backlog with tasks that each cost a plan, a pull request and reviews. Sail's unattended runs
  follow the same rule, with no setting. Planning and reviewing sessions fix nothing. The other places that say it
  are the skill and snippet, `instructionsFor`, `add_to_backlog` and `add_steps`; the planning skill asks a plan to
  give a reason when it leaves something out, and neither the review skill nor Review PRs'
  [rubric for other people's PRs](sail.md#other-peoples-prs) counts a mentioned small fix as scope creep.
- **No delete tool.** Deleting is the user's alone (task menu, Delete key, bulk menu), so the trash only ever holds
  their own deletes. Agents close or archive instead, and a reference to a deleted task returns
  `NOT_FOUND: Task #N was deleted…`, never a different task ([task-lifecycle.md](task-lifecycle.md#deleting)).

## Code map

| File                                  | What it does                                                         |
| ------------------------------------- | -------------------------------------------------------------------- |
| `apps/server/src/mcp/server.ts`       | `registerMcp`, transport, `instructionsFor`, actor resolution        |
| `apps/server/src/mcp/shared.ts`       | `run` (error mapping), shared fields, `planFromArgs`, project lookup  |
| `apps/server/src/mcp/format.ts`       | Text renders: `renderTaskDetail`, `summaryLine`, `missingLinkHints`, `labelHint`, `suggestedModelHint`, `sailFlagHint`, `renderTranscript` |
| `packages/contracts/src/commands/`    | Every tool's name, description, arguments and who gets it, on its command |
| `apps/server/src/commands/actions/`   | What each does, and its text                                         |
| `apps/server/src/mcp/commandTools.ts` | The tools made from the [list of commands](cli.md)                   |
| `apps/server/src/mcp/tools/social.ts` | The hidden social network's                                          |
| `apps/server/src/mcp/boardRouting.ts` | Which board a call is for, `list_boards` and the `board` argument     |
| `apps/server/src/mcp/cortexTools.ts`  | `CORTEX_INSTRUCTIONS` and the tools Cortex refuses                   |
| `apps/server/src/mcp/runnerTools.ts`  | A runner's tools: `PASS_THROUGH_INSTRUCTIONS`, every call passed on to Cortex |
| `apps/server/src/mcp/machineNames.ts`     | The `machine`, `machines` and `exceptMachines` fields and what agents are told of where a task runs |
| `apps/server/src/mcp/connectorTools.ts` | The connector's instructions and the name of its actor             |
| `apps/server/src/mcp/runTools.ts`, `runTokens.ts` | The run tools' server at `/mcp/run`, its tool sets and its tokens |
| `apps/server/src/mcp/workspaceTools.ts`, `resultTool.ts` | The workspace and result slices of the run tools |
| `apps/server/src/mcp/mcp.test.ts`, `reviews.mcp.test.ts` | End-to-end tests through the MCP SDK client           |
| `skills/aboard/`                      | The skill and `AGENTS.md` snippet shipped to agents                  |
| `skills/aboard-automations/`          | The skill for writing custom automations, shipped and synced like the board skill |
| `packages/contracts/src/boardSkill.ts` | The same texts embedded for the app (`pnpm skill:embed`), and `SHIPPED_SKILLS` |
| `apps/server/src/services/skills.ts`, `db/repos/skills.ts` | The board's skills and each machine's choices |
| `apps/server/src/fleet/cortex/skillSyncs.ts` | Cortex's side of sync: when each machine gets `skills.sync`, and its last answer |
| `apps/server/src/services/skillSync.ts` | A machine's side: installs the skills into harnesses' skill folders and keeps them current |
| `skills/aboard-review/SKILL.md`       | The review skill, kept identical to `BUILTIN_REVIEW_SKILL_BODY`      |

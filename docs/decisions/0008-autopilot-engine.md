# 0008 Autopilot is a deterministic rule engine inside the server

Status: Accepted

## Context

Autopilot lets the board act on its own: start flagged tasks, review and fix PRs, archive old cards, nudge
stuck threads. Each of those is a separate automation, built in its own task, and they all need the same
things: on/off switches at several scopes, a record of what ran, limits on how much runs, and a way to stop
everything at once. The choices made here constrain every automation, the runners that start agents and the
UI, so they are written down once.

The options for the runtime were a long-running agent watching the board (an LLM deciding what to do), a
scheduled agent run, or rules inside the server that start an agent only when an action needs one.

## Decision

- **Deterministic rules.** The engine (`apps/server/src/autopilot/`) never calls an LLM itself. Each
  automation is code: a check that reads board state and returns candidates, each with a **dedupe key**, and an
  action. Only an action that needs an agent starts one, through the `Runner` interface.
- **Inputs.** A pass runs after board events on the bus (debounced), every 60 seconds, and when Autopilot
  settings change. PR and T3 thread snapshots arrive as task events, so they need no hook of their own.
- **Scopes and precedence.** Each automation has a mode per scope: `inherit`, `on` or `off`. The most specific
  scope that isn't `inherit` wins (project over board; epic sits between them once it is resolved). With no
  setting anywhere, an automation is **off**. Per-automation config merges the same way, key by key, over the
  automation's defaults. The rule is `resolveAutopilot` in `packages/contracts/src/autopilot.ts`, so the UI
  explains it with the server's own code.
- **Dedupe.** Every run is a row in `autopilot_runs`. A candidate whose automation and dedupe key already has a
  run is skipped, whatever that run's outcome: a failed action is never retried by itself, it is flagged for the
  user. Dry-run records are deduped apart from real runs, so turning dry-run off doesn't hide real work.
- **Loops.** Dedupe keys are the guard: an action's own change can only produce a candidate with a key that
  already has a run. Events published while the engine writes are also ignored, which only saves passes.
- **Limits.** Pause all stops new runs (running ones finish). Quiet hours, the concurrency cap and the daily
  run and spend caps hold back only runs that start an agent, which are the ones that cost money and touch code.
  Held candidates aren't recorded; a later pass picks them up.
- **Safety.** Autopilot never closes or deletes tasks, never force-pushes and never pushes to the default branch.
  Runners and automations must keep to that; it isn't a setting. It merges into the default branch only as the next
  point says (amended by #127). Its other merge is a task's PR into its epic's integration branch, when the user set
  the epic to integration delivery (Merge into epic branch, now Merge ready PRs, #123); `checkAutopilotMergeTarget` in `integrations/github.ts` refuses any
  other target, the default branch above all, on GitHub's own reading just before the merge. The epic's PR into the
  default branch is only ever opened as a draft and described; the user merges it.
- **Into the default branch: only `merge_task_pr`, only for flagged tasks.** (Amended for the orchestrator agent,
  #167.) The board merges into the default branch without the user's click in exactly one place: the
  `merge_task_pr` MCP tool, for a task the user flagged for auto-merge (`tasks.auto_merge`, Default is off). It
  passes the same gate as Merge into epic branch (`notMergeable` in `autopilot/mergeGate.ts`), then
  `checkAutopilotMergeTarget` with `into: "default"`, which allows the default branch and nothing else. Autopilot's
  own automations still can't: `mergeIntoDefaultBranch` isn't on the `GithubActions` they get, and the guard's
  default (`into: "epic"`) still refuses the default branch. Headless runs keep their `gh pr merge` deny rule, so
  the tool is the only way, and the gate can't be skipped. The agent chooses which flagged PR to merge and when,
  since it can see the board and order merges so they don't conflict; the server decides whether it may.
  Autopilot's **Orchestrate** automation (#138) was such an agent, with a **May merge** setting.
- **Autopilot merges flagged tasks into the default branch itself, through the same path.** (Amended by #127.)
  Merging moved out of Orchestrate into **Merge ready PRs** (the old Merge into epic branch, key `merge_epic_prs`),
  whose **Into main** (off by default) merges the PRs of tasks flagged for auto-merge. It needs no agent, which reads
  no untrusted text and so can't be talked into an order. It doesn't get a raw default-branch merge either: its
  `GitHostActions.mergeAutoMergeTask` is `merge_task_pr`'s own `mergeTaskPr`, so the flag, the gate
  (`autoMergeVerdict`) and `checkAutopilotMergeTarget` with `into: "default"` all hold, at the head it checked. It
  merges one PR at a time per repository and waits until the others have been read again after each merge, which is
  the ordering the agent used to provide. Orchestrate is now denied `merge_task_pr` always and only reports what
  looks ready, so exactly two things merge into the default branch without the user's click: this automation and an
  agent the user runs, both only for flagged tasks. A migration switched Into main on wherever Orchestrate had May
  merge on, so nothing that merged before stops.
- **Into a target branch somebody named, by the same path and the same flag.** (Amended by board task #20.) A task can
  have a target branch of its own, an epic can deliver through a branch that existed before it, and a project can have a
  default target (`taskTarget`: the first of the task's, its epic's, its project's and the repository's default branch
  that is set). "Reviewed" is what the gate above has always meant: every review that is switched on for the task has finished
  clean, so a task with none switched on merges on its checks alone, here as into the default branch. Into a branch somebody
  named, a local review counts for what it read: it comes before the pull request, so with Review PRs off nobody else
  reads a later push, and the pull request merges only at the commit the last round reviewed, compared with that branch.
  The default branch without a target, and the epic branches the board makes, keep the rule they had. What may be
  merged where, without the user's click:

  | The task goes into | Sail merges when | `merge_task_pr` merges when |
  | --- | --- | --- |
  | Its epic's branch, whether the board made it or not | Merge ready PRs is on | never |
  | Its own target or its project's, not the default branch | Merge ready PRs is on and the task is flagged for auto-merge | the task is flagged |
  | The repository's default branch, by name, by its project or because nothing is set | the same, and **Into main** is on | the task is flagged |

  Every one passes the gate above first, and needs the owner's approval of the task: an agent that changes the target
  before work begins takes the approval back, and nothing merges until the owner gives it again. (What an agent writes in the
  plan after that takes nothing back.) The pull request must be of the project's own repository, whose target and switches
  these are, so a task moved to another project doesn't take its pull request under that one's rules, and a
  task in a project with no repository, such as General, merges nothing. An epic's branch the board didn't make also keeps
  its own branch rules: Sail doesn't use an administrator's bypass there, and Fix PRs never pushes to it. A branch that
  already has the name of an epic's own counts as one the board didn't make, and is only used when chosen as such. The board's
  ownership holds in the repository it made the branch in: when the project gets another address, its epics' branches count as
  ones the board didn't make. The board still merges only into a branch it was told of, never into whatever a
  pull request happens to target: one opened against the wrong branch would go in unattended, and a stacked one into
  another task's branch. So a target that is another open task's own branch is refused, and just before each merge
  `checkSailMergeTarget` compares the pull request's base, as the host has it then, with the task's target as the board
  has it then. The default branch's name is read in that same call, so naming `main` as a target, or renaming the
  default branch, doesn't get round Into main. When the board can't tell (no default branch, a base that is gone), it
  doesn't merge and says why. An `epic/` name no longer opens the gate by itself: the base has to be this task's epic's
  branch. Agents may set a task's target while planning, which needs the owner's approval again, and never once work on it has
  begun, whichever way it would change (an epic's branch of the board's own included); only the owner sets a project's. The points above that say "the default branch" of `merge_task_pr` and
  `into: "default"` are now the task's target and `into: "target"`, and `mergeIntoDefaultBranch` is `mergeIntoTarget`.
- **Retrying a run is not a limit.** (#138.) `retry_autopilot_run` (and the panel's Retry) hands a failed or
  skipped run back to the engine by retiring its dedupe key. The engine still decides, under the switches, pause and
  caps, so agents may call it; it is the one Autopilot tool they get. The one limit it lifts is Review PRs' rounds
  (#134): retrying the notice that a PR changed after its last round allows that PR one more review, and the tool's
  description tells agents to do that only when the user asks, as with the auto-merge flag below.
- **Who can turn auto-merge On: any MCP caller, as with the Autopilot flag.** (#172, raised in #167's review.)
  `create_task`, `add_to_backlog` and `update_task` accept `autoMerge: "on"`, and only their descriptions say to do
  it when the user says so. Making On user-only isn't enforceable: MCP callers are anonymous (headless runs use
  the user's own MCP config, and `actor` is whatever the caller writes, so "record who turned it on" can't be
  trusted), and REST isn't a boundary either (an agent with Bash can `curl` without an Origin and be logged as
  `user`, so "On only from the UI" would be a guard rail, not enforcement). Refusing headless runs would block the
  intended caller, the Orchestrate automation. Rejected: MCP sets only Off/Default; record the actor and have
  `merge_task_pr` refuse unless a non-agent set On; refuse the flag and the tool for headless runs. The risk is
  limited by the gate above, read fresh at the checked head (so a prompt-injected agent can only merge a PR that is
  in Review, cleanly reviewed, green and mergeable), by a Fix or Review run not being able to merge its own
  task's PR while it runs, and by fork PRs being refused. Existing On flags stay valid.
- **On a connected machine, the machine's own engine.** (Amended by #184.) A task a connected machine holds is that
  machine's: in the runner role the server runs this same engine over the tasks it holds only, by the board's
  switches, automations and Pause all (sent to it), with limits of its own, so chains go on while the board is off.
  Exactly one engine owns each candidate (`autopilot/placement.ts`); the board's leaves held tasks and pinned
  scheduled automations to their machine. The machine's runs and notifications come back through its change log, and
  auto-pause stays the board's ([remote machines](../features/fleet.md#sail-on-the-machine)).
- **REST only.** Autopilot settings, pause and resume are REST routes for the UI. There is no MCP tool for
  them, so an agent can't turn Autopilot on, raise its limits or unpause it.
- **The review watchdog stays separate.** `apps/server/src/integrations/reviewFallbacks.ts` is a fallback
  for the local review loop, on whenever local review is, with its own settings and a 30-second timer. Moving
  it under Autopilot would make review rounds stall unless the user also turned an automation on, and would
  count the board's own reviewer against Autopilot's caps.
- **Actor `autopilot`.** Activity entries the engine writes, and changes its actions make, use the actor
  `autopilot`, so the activity log says who did it.

## Consequences

- An automation is one file under `apps/server/src/autopilot/automations/` and one line in its index. It must
  pick a dedupe key that changes exactly when it should act again (`review:pr:<headSha>`, `start:<taskId>:<statusChangedAt>`).
- Anything that wants Autopilot to act differently per project gets it from the scope rules for free; a new
  scope (epic) only changes `resolveAutopilot` and the settings validation.
- The run table is history and grows with use; it isn't backed up. Settings are.
- A run left `queued` or `running` by a restart is marked failed and flagged, never restarted in place. A Review
  PRs or Fix PRs run is also retired once like a hand retry, so the engine redoes it unflagged (a second
  interruption of the same work is flagged); runs that may have launched an agent are only flagged.
- Agents can see Autopilot's results (activity, attention reasons) but can't change its settings.

# Local review

Board task: #1. Verified against Claude Code 2.1.300 and T3 Code 0.0.46 (October 2026).

Local review gets a task's code reviewed, and the findings fixed, before a pull request exists. The aim is
that you come back to a card in Review whose work has already been reviewed and fixed, without having asked
for a review or relayed what it found.

## How it works

### The loop

Turn it on with the `autoReview` setting ("Review before the PR"). A task can override the setting with the
**Auto-review** switch in its panel's Reviews section, or an agent can with `update_task(autoReview)`. The switch
shows what applies to the task; a task that sets nothing follows the board, and the switch saves an explicit On or Off
only when it differs from the board's setting.

The board's settings are under Settings → Tasks → Planning and review (`ReviewSettingsSection`): **Review before the PR**
(`autoReview`), **Review skill** (`reviewSkill`), **Rounds** (`reviewMaxRounds`, 1 to 5), **Reviewer model**, and the **Backup reviewer**
(`headlessReviewEnabled`; the board reviewer in these docs) with its own model once it is on. A project overrides the skill and the reviewer model
under Projects → Planning and review.

1. The implementing agent finishes and calls `move_task` to `review`. The board opens **review round 1**.
   The `move_task` result tells the agent to run the loop and includes a **reviewer brief**.
2. The agent starts a **reviewer subagent with fresh context** (Claude Code's Agent tool, a Copilot
   subagent) and gives it the brief. A subagent call blocks, so "the review has finished" simply means
   the call returned. With a [reviewer model](#the-reviewer-model) set, the same step says which model the
   reviewer runs on; without one, it runs on the agent's own.
3. The reviewer reads the task (`get_task`) and the branch's diff, then records its findings with
   `submit_review`. It never edits files.
4. The agent fixes the findings and marks each one with `resolve_finding`: `fixed`, or `wont_fix` with a
   note saying why.
5. If the round raised blocking or major findings, **the board opens the next round itself** when the
   agent resolves the last of them, under the round limit (the round is `openedBy` "board", trigger
   `manual`; the `resolve_finding` result says so). The agent calls `start_review`, which returns that
   open round's brief, and runs it with a new reviewer. It stops when a round comes back clean, or after
   the round limit (3 by default).
6. Only then does it open the pull request, never earlier, and it always does: also at the round limit, with the findings
   still open listed in the PR description, unless you told it not to.

One round is one subagent call. Everything that has to survive between rounds lives on the board: every
finding, every resolution note, every verdict. A new reviewer reads that history through `get_task`, so it
checks the earlier fixes without inheriting the previous reviewer's blind spots. That also leaves an audit
trail on the task.

`start_review` on a task whose round is still waiting for its reviewer returns that round's brief rather than
opening another, so an agent that didn't open the round can still run it. Only when the task has got another
[target branch](github-prs.md#target-branches) since, a new round takes its place: the old one keeps its branch, is marked failed with the
reason and refuses a late review, as that is of a diff with the old branch, and it uses up none of the limit. The watchdog
does the same before it nudges anyone or runs the board's reviewer.

#### When an epic's orchestrator runs the loop

A task worked by a subagent of an [epic's orchestrator](epics.md#subagent-tasks) can't run the loop: most
harnesses don't let a subagent start subagents, so it would end up reviewing its own work. Its prompt tells it
to stop when `move_task` opens a round and report the round back. The orchestrator then runs steps 2-6 for
it: `start_review(task)` for the open round's brief, a fresh reviewer subagent, and an implementer subagent in
the task's worktree for the fixes and the PR. The board sees the same rounds, findings and resolutions either way.

A round is **clean** when it raises no blocking or major findings and none are open from earlier rounds.
Minor findings and nits may stay open.

The board opens the round because the agent that fixed the findings is mid-turn and may simply stop: with
the round left to the agent, tasks sat at "Fixed, re-review". A round the board opened looks like an agent's to
the watchdog below (its grace, the nudge of the task's [implementing T3 thread](agent-handoff.md#follow-up-threads), then the board reviewer). It only does so
when auto-review is on for the task and the task is in Review (not Done or archived, where nothing would run the
round). A PR opened before the loop ends would be reviewed on GitHub too, so
Sail's [Review PRs](sail.md) waits for the loop (`reviewIsInProgress`), and
`move_task` to Review with a PR already linked says to finish the loop first and push fixes to that PR. A loop that
ended with minors open still has the agent fixing them, so Review PRs also waits while the task's agent is at work,
up to 45 minutes after the round's submission or the last push, and for two minutes after each push
([Review PRs](sail.md), `prAgentWait`).

### Findings

| Severity | Meaning | Sends the change back |
|---|---|---|
| blocking | Wrong behaviour, data loss, a security hole, or the task isn't done | Yes |
| major | A likely bug, an edge case people will run into, or a changed path with no test | Yes |
| minor | Maintainability: duplication, unclear code, a weak test | No |
| nit | Small polish | No |

A blocking or major defect needs a realistic way to happen: rare timing or a settings file edited by hand is minor,
unless it could lose data or open a security hole. Unmet criteria, missing tests, "Needs a person" findings and the rules
for documents keep their severity.

Round 1 is the only full review: the skill asks for everything at once, with every place a problem occurs in one finding.
A later round checks the fixes and judges what changed since. `get_task` names the commit
the last submitted round reviewed and when (`reviewLines` in `mcp/format.ts`), so its reviewer can diff from there; the
board's own reviewer's commit is read by the machine it runs on, which gives none when the worktree held anything
uncommitted or moved on while it was read; then only the time is given. A round also notes the branch it was handed out to be compared with (`targetBranch`). A
merge into a [named target branch](github-prs.md#target-branches) goes by both when Review PRs is off: after a push or a new target, the
task needs another round. Only a review that names its round counts for that (`TaskReview.roundNamed`): one that doesn't may be a late one of a
round for the old branch, so the board keeps its findings and nothing else. With local review on, the task needs a first one also while it is on no machine to have it. A new problem in code an earlier round covered is minor
there, unless it is serious and could happen in normal use. When fixes to the same code keep bringing rare cases, the
reviewer suggests a simpler approach or raises a "Needs a person" finding. Sail's PR review uses the same skill, with FYI
in place of minor ([Sail](sail.md)).

Findings are labelled `R<round>.<n>` (`R2.3` is round 2, finding 3), which is how agents refer to them in
`resolve_finding`. What you can do with one yourself is [below](#in-the-panel).

Rounds belong to a **cycle**. Each move to Review starts a new cycle, and the round limit applies per
cycle, so a task that goes back to In Progress after a clean review can be reviewed again. Round numbers
keep counting across cycles.

### The reviewer model

The reviewer subagent and the board reviewer are two operations (`reviewer`, `boardReviewer` in
[Sail's Models](sail.md#models)), each with a `ModelChoice` (a tier, a custom model, a model typed for one
provider, or inherit). The nearest level wins: the task (**Reviewer** in the task panel's Reviews section, or
`update_task(reviewModel)`: a tier, a custom model's id, `provider:model`, or `null` to inherit), then the project
(Settings → Projects → Planning and review, `project.overrides.reviewer`), then the board (`operationModels.reviewer` and `.boardReviewer`, **Reviewer model** and **Backup reviewer model** under
Settings → Tasks), then the operation's default. The task and
project overrides apply to both reviewers.

- **Subagent:** `services.reviews.modelLineFor(taskId)` gives `reviewLoopInstructions` the `reviewerModelLine` as
  `modelLine`, added to step 1: "Run the reviewer on the deep tier (Opus 5.5): in Claude Code pass `model: "opus"` to
  the Agent tool; elsewhere pick that model if your harness lets you, else use your own." The Agent tool takes an
  alias, which `claudeAgentAlias` reads from the tier's Claude Code model id (opus, sonnet, haiku or fable); an id that
  matches none goes through as it is. A tier with no Claude Code model leaves out the Claude Code part; a model typed
  for another provider is named with its provider. Every place that builds the loop text passes it: `move_task` and
  `start_review`, the Copy prompt route and the T3 nudge. Its default is inherit: with nothing set above the task's own
  model the line is left out, and the subagent follows the implementer's model.
- **Board reviewer:** `services.reviews.boardReviewerModel(taskId)` resolves it to a provider, model and effort (see
  [Fallbacks](#fallbacks-when-no-agent-runs-the-round)); its default is the Standard tier.

### Review skills

The reviewer follows a skill:

- **aboard-review** (built in, the default). Its text ships in `packages/contracts/src/reviews/reviewPrompt.ts` and
  is included in the brief, so it works from the packaged app with nothing installed.
  `skills/aboard-review/SKILL.md` is the same text as an installable skill; `pnpm check` keeps the two identical.
  Besides code, it covers acceptance criteria (each judged on the evidence, a tick being a claim to check; one
  that asks for a person's decision in review is a blocking "Needs a person" finding, never waived: the implementer
  marks it `wont_fix` as waiting for the user and lists it in the PR, and the next reviewer accepts that) and changes that are mainly prose: a design doc, plan
  or runbook is checked for agreeing with itself, being possible to follow as written and keeping to the project's
  rules, with a contradiction or an unfollowable step rated major and opinions on strategy left to the summary.
- **Another skill, by its name.** The picker lists what `GET /api/skills` gives: the board's own skills
  ([The board's skills](mcp.md#the-boards-skills)) and those its machines said they have besides. It chooses by name
  (`skillKey`): a board skill has no file on Cortex, and the path saved with it is only where a machine keeps it. A
  project can pick its own under Projects › Planning and review. The prompts get it through
  `services.reviews.briefSkillFor`, which looks the name up in `services.skills`: a board skill's text goes into the
  brief whole, so the reviewer needn't have it installed. A skill only a machine has is named, for the agent there to find in its skills folder.

### The card

The review state shows as a badge on the card, not as a column: *Reviewing*, *N open*, *Fixed, re-review*,
*Fixed at round limit*, *Reviewed*, *Needs review*, *Stuck* or *Review failed*. While the loop runs it's the agent's business. The
card only asks for your attention when the loop ended without a clean result:

- **Stuck:** blocking or major findings are still open after the last round.
- **Needs review:** nobody ran the round and no fallback could.
- **Review failed:** the board's reviewer couldn't finish (the reason is on the round).
- **Board review: N to fix:** the board's own reviewer found problems that no agent is looping on.

*Fixed, re-review* means the latest round's blocking or major findings are all resolved and the next round is
due. When they are resolved in the last allowed round there is no next round, so the badge reads *Fixed at round
limit* (a muted tone, with nothing to wait for or do) and the task counts as done with the loop: Review PRs and
`merge_task_pr` don't wait on it. If Sail's [PR review](sail.md) then comes back clean (a real,
succeeded Review PRs run with the hand-off `clean` and no blocking or major issues) that started after the last of
those fixes was resolved, that review
stands in for the re-review: the state becomes *Reviewed* (`verifiedOnPr` on the summary), and `get_task` says
the fixes were re-reviewed on the pull request. The match is on time, not on commits, so it needs no git
calls; a PR review that asked for fixes, or one that started before the fixes were resolved, doesn't count.
The fixes still have to be pushed before they're resolved on the board.

### In the panel

The **Reviews** section (`ReviewSection`) holds every review of the task: the local rounds, and
[Sail's of its pull requests](sail.md). It answers how the review stands now, so it is in this order:

1. **What waits for your sign-off**, with [the button](sail.md#sign-off) the pull request's row in Now has too.
2. **The newest round**, whichever kind it is. Its heading says **Local** or **Pull request** in words, the round, and the
   commit or the reviewer; how it went and when are on the right.
3. **Still open from earlier rounds**: local findings only, as the board has no others.
4. **Earlier rounds**, folded, one line each that opens to its reviewers or findings. A round still going, the one behind the
   task's Sail flag and a local round behind a flag show even while they are folded (`roundNeedsYou`).
5. **Local review settings**.

A **local round** has its summary and findings. An open finding shows its text, and **Mark fixed** and **Won't fix…** (which
asks why) even with its text folded; a settled one is folded to its title and can be reopened. How bad it is and where are the
line under its title.

A **pull request round** is every Review PRs run on one pull request at one commit (`reviewRounds` in
`rounds.logic.ts`), with a row for each reviewer: its model, how many issues of each severity and FYI points, and a link
to the review on GitHub, where the findings are. The board keeps only the counts. A row opens for its run's cost,
session and output, and any other tries at that commit; a failed one has **Retry**. The hand-off of several reviewers
has a row of its own. What a reviewer without a verdict yet is on is counted from its own round before. Rules that
aren't obvious:

- A round with a newer one on the same pull request, or on a finished task, is history: its counts are grey.
- A verdict kept after a merge of the base branch says so, as it used no round: in the heading when all of them were kept
  from the same commit, else on the reviewer's row (`reviewerNote`).
- Each reviewer has its own rounds and limit. The heading has them when all are on the same, else each row has its own.
- Sail keeps no run for a reviewer that waits for room, so a round isn't Clean until the reviewers its verdicts count
  have started: "1 of 2 reviewed" (`awaited`). A finished hand-off of exactly those verdicts means none is still to come.
- A verdict on the newest commit counts only for the branch the pull request goes into now (`reviewHoldsFor`, as the server
  has it). After a move to another branch the row says "read against main, to review again", its points aren't counted and
  the old hand-off settles nothing. A later try that was skipped leaves a verdict that counts standing.
- The pull request's number is in the heading only when the task has more than one.
- Each of the task's runs is in exactly one place: here, or under [Runs](board-layout.md#the-sail-section) in the Sail section
  (`splitRuns`). With Reviews hidden in Customize sections, all of them are under Runs. A Preview
  run reviewed nothing, so it is always under Runs, and so is a failed read of other people's pull requests.
- Folded, the section is about the newest round, or the one behind the flag its line shows (`summaryRound`).
  A clean one gives way to a local finding of any round that has to be fixed, and so does any with the board reviewer's
  flag, which is about all of them (`reviewsSummary`).
- It reads the task's latest 200 runs (`TASK_RUNS_LIMIT`) and says so when there may be more. Until they have loaded it
  doesn't say "Not reviewed yet", and when they can't be loaded it says that.

The two settings are last, since they are touched once: **Auto-review** (`autoReview`), which follows the board's setting
until it differs and only then saves an explicit On or Off, and **Reviewer**, the task's
[model](#the-reviewer-model), with a warning line when the [board reviewer](#the-board-reviewer) can't run on it. Neither
affects Sail's reviews.

The header has (`reviewControls`) **Run local review**, which opens a round past the limit and shows only while a machine holds
the task, since the server opens none otherwise; and **Copy prompt** (`GET /api/tasks/:id/review-prompt`), the loop to paste into
a session on the machine with the task's checkout. A closed task or one for a person keeps the section only for its past
rounds, and an epic has it only for the reviews of its own pull request. While the review needs you, [Now](board-layout.md#now)
has a row for it, with **Show findings** or **Show review**.

### Fallbacks: when no agent runs the round

Sometimes nobody runs the round: you dragged the card to Review yourself, pressed **Run local review**, or the
agent stopped without reviewing. A watchdog checks pending rounds every 30 seconds and works through the
fallbacks in order:

1. **Wait.** An agent's round gets 30 minutes, counted from the task's last activity: its reviewer only
   reports when it submits, so the implementer updating steps or notes counts as a sign the loop is still
   going. After a nudge the wait is 10 minutes. A round you opened yourself skips the first wait. The
   watchdog also waits while the task's T3 thread is busy (working, or waiting on you).
2. **Nudge the T3 thread.** If the task has a linked T3 thread, the board posts the loop instructions into
   it, and the agent there runs the loop. This uses the same token and WebSocket RPC as starting a T3 Code thread
   (`orchestration.dispatchCommand` with a `message.dispatch` command and `deliveryIntent: "auto"`, so T3
   starts a turn or queues it behind the running one). The command id is stable per round, so a retry
   doesn't post twice. It needs the `orchestration:operate` scope.
3. **The board reviewer.** If it's on (`headlessReviewEnabled`), the board reviews the
   round itself with a headless CLI on the board reviewer's provider. If an agent's reviewer submits while it runs, the agent's review
   stands and the board's is dropped. Moving the task to Review meanwhile isn't blocked; the running review
   covers it. When blocking or major findings are open and a T3 thread is linked,
   it posts a "fix these findings" prompt into the thread. When the loop is over with nothing to fix and no PR
   is linked, it posts a message telling the agent to open the pull request. Otherwise the card asks for attention.
4. **Otherwise** the round is marked stalled and the card shows *Needs review*. The panel's **Copy prompt**
   copies the loop (or, after a board review, the fix instructions) for any harness.

#### The board reviewer

The board reviewer is a headless CLI run in the task's checkout, on the machine the task runs on
([below](#a-task-a-machine-holds)): the linked T3 thread's worktree there, else the worktree of the task's run. One
review runs at a time. It runs on the board reviewer's provider
(`createHeadlessReviewer`): `claude -p` as below, `codex exec` read-only and isolated, or Antigravity over ACP
([Headless drivers](sail.md#headless-drivers)). A board skill chosen as the review skill (`reviewSkill`) goes into the
prompt as text on every provider, never as a path to read: its copy lives outside the checkout, where a
locked-down reviewer can't reach. One only the machine has can't be sent, so the built-in skill stands in, and the prompt
says why. The task diff is the user's own, so it needs structured output
and an isolated read-only run, not the untrusted lockdown.

- **Read-only:** `--permission-mode dontAsk` with `--tools Read,Grep,Glob`: no shell and no edit tools, so an allow rule
  in the user's own settings (a global `Bash`, say) has no tool to allow. Git's history (`git_diff`, `git_log`,
  `git_show`, `git_status`, `git_merge_base`) comes from the board's [folder tools](sail.md#folder-tools).
- **None of the checkout's settings** (`--setting-sources user`): a branch's `.claude/settings.json` can't allow anything or
  run hooks. The user's own stay, because some carry the login.
- **No MCP servers but the run's own** (`--strict-mcp-config`). Your global config may register this board, and the reviewer
  must not record the round itself as well. The task's text is included in the prompt instead.
- **Screenshots:** when the task has images attached (the screen capture of a UI change, see
  [plans.md](plans.md#screen-captures)), the task text lists them under **Images**, they go to the machine with the
  review ([below](#a-task-a-machine-holds)), `--add-dir` gives the reviewer read access to the folder they are written
  to there, and its prompt tells it to open each one with Read and record a
  finding for a visual bug or for states the change introduced that are not covered. The review skill tells an
  agent's reviewer the same, including a major finding when a UI task has no screenshots at all.
- **Structured output:** `--json-schema` makes Claude Code return the summary and findings as JSON, which
  the board records under the actor "board reviewer". The round's summary shows what the review cost.
- **On Codex:** `codex exec --sandbox read-only --ignore-user-config --ignore-rules -c web_search="disabled"
  --disable apps --ephemeral --output-schema <file>`. The sandbox blocks writes and the shell's network; it reads any
  file, so the screenshots need no extra folder. The findings schema goes in strict form (`strictSchema`). Codex
  reports no cost.
- **On Antigravity:** `agy acp` with its own config folder and an empty workspace, every call asking the board first
  ([The ACP driver](sail.md#the-acp-driver)). It reads the checkout through the board's folder tools
  (`git_merge_base`, `git_diff`, `git_status`, `list_files`, `search_files`) and `read_file` by absolute path, the
  screenshots' folder included (the job's `readDirs`), and hands in its findings with `submit_result`. It reports no
  cost.
- **Windows shims:** a `claude.cmd` (npm install) runs through cmd.exe, which reads the arguments twice: on its own
  command line and where the shim expands `%*`. `cmdShimArgs` (adapted from cross-spawn 7.1.2) relies on double quotes,
  which hold in both, doubles the quotes inside and breaks up every `%VAR%`, so the schema and paths with spaces survive
  intact. A line break has no escape in cmd.exe, so an argument with one is refused.
- **Model:** the board reviewer's [model](#the-reviewer-model), resolved like any operation's: the Standard tier by
  default, on a provider that can return structured output and run isolated read-only (Claude Code or Codex). A tier
  with no model for that provider leaves `--model` off, so the CLI's default runs. With no such provider added the
  round fails with the reason. The setting was `headlessReviewModel`, then `reviewModel` (039); 041_operation_models moved
  it into `operationModels`.
- **Capped:** a 20-minute timeout, on every provider. `--no-session-persistence`
  keeps these runs out of your session history.

Git commands in the instructions are plain commands, one per step: an agent with no shell calls the matching tool for
each, so a `$(...)` substitution has nowhere to run. An early version that used `git diff $(git merge-base …)` reviewed the files without
the diff.

### A task a machine holds

A task that runs on a connected machine is reviewed there, where its change is
([Fleet](fleet.md#tasks-on-a-machine-of-cortex)). The machine keeps no copy of the task, so the rounds are Cortex's ([ADR 0042](../decisions/0042-runners-pass-every-call-through-to-cortex.md)).
`reviews` treats a task with a hold as local there (`local` is per task), so moving it to Review opens round 1 by the
board's settings, and the agent's `start_review`, `submit_review` and `resolve_finding`, passed on from the machine,
reach it like any call. A task on no machine answers `NEEDS_RUNNER`. Cortex's watchdog runs the fallbacks: it nudges
the task's T3 thread on the machine (the message goes as a job), then sends the board reviewer there as the task-less
operation `review.task` (`REVIEW_TASK_OPERATION`, `reviewOnMachine` in `fleet/runner/reviewOperation.ts`), with
Cortex's prompt and model. The machine runs its own headless reviewer, with its own CLI, in the worktree of the
task's T3 thread there or its run's worktree, and answers `MachineReview`. A machine that can't be reached, or has no
worktree for the task, fails the round with the reason. Cortex has no folder of its own to review in, so this is the
only place a board review runs.

- **A task that moved or stopped mid-review.** The board review records the task's hold generation and machine before
  it sends the operation. If the task went to another machine, or was taken back, before the answer came (or the
  previous machine gave the review up when told to stop it), the answer is dropped and the round goes back to pending
  with "The task moved to another machine mid-review", so the watchdog reviews it where the task is now. A catch-up of
  the task's fence count while the review is sent is no move. A stop of the task fails the round instead: the review
  ends there, and an answer that came back after the stop is refused by `reviewOnMachine` (the fence's `stopped()`,
  by the count the send set out with or was caught up to), so nothing of it is filed and it isn't sent again. Both are
  read once more after the review's usage is recorded, the last wait before the round is filed: a move then puts the
  round back as above, and a stop since the answer (the task's stop count moved) fails it.
- **Images.** The task's images go with the operation, up to 32 MB together (`REVIEW_IMAGES_MAX_BYTES`), in the order
  they were added: pasted into its text, or attached to a step's notes with `update_step(images)`, which a machine's
  agent sends with the call. The prompt names each as `cortex-image:<id>`, and the machine writes them to a folder of the review's
  own in its temp folder, puts each file's path in their place, lets the reviewer read that folder (`--add-dir`) and
  removes it once the reviewer is done. The ones past the cap are left out, and the task text names them.
- **One review per round.** The operation's job id is the round's (`reviewJobId`). A restart of Cortex mid-review puts
  the round back to pending and sends it again at once, without the watchdog's grace or nudge (`resumed` in
  `reviewFallbacks.ts`). Cortex starts the watchdog (`reviews.start()` in `integrations/index.ts`), or a round a
  restart cut short would stay running for ever; a runner, which keeps no rounds, doesn't. While the machine is still running that job it answers with it, so
  Cortex reads the review going there to its end rather than paying for a second. A finished one isn't reused
  (`joinsRunningOnly` on the operation): a round that failed and was reopened is reviewed afresh, on the code as it is
  now. The cost: a review that finished on the machine while Cortex was down, before Cortex read it, runs a second
  time, as the machine can't tell that resend from a reopened round. A round with a submission is never sent again: only a pending round is claimed.

## Decisions

### The agent runs the loop, not the board

The first idea was the reverse: the board runs `claude -p` as the reviewer whenever a task reaches Review,
and posts the findings into the task's T3 thread. It was set aside as the main path because of the
direction findings have to travel:

- The board can always *produce* findings. The hard part is getting the implementing agent to act on them.
  The board can only push into **T3** threads. A plain Claude Code session or a Copilot session has no
  inbound channel: MCP lets the agent call the board, but nothing lets the board start a turn. Claude
  Code's SendMessage only reaches local Claude sessions.
- So with a board-run reviewer, anyone not using T3 would have to come back and tell their agent to look
  at the review: the manual step this feature exists to remove.
- When the agent moves the task to Review it is **still mid-turn**, so handing it the loop in the
  `move_task` result needs no channel at all. Claude Code, Copilot and Codex all support subagents and the
  SKILL.md format, so the same loop works in each.
- The reviewer stays independent: it's a fresh subagent with its own context, guided by a review skill.
  And it runs on the user's own harness and subscription.

The board-run reviewer survives as fallback 3, where it fits: rounds nobody else will run.

### Other decisions

- **One override for both reviewers.** The subagent, which does nearly all the reviewing, used to inherit the
  implementer's tier, so "Opus reviews everything" wasn't possible; one reviewer model was added for both. Since
  041 they are two operations on the board, so the board reviewer can differ, but a task's or project's override
  still sets both: nobody asked for two there.

- **No column.** A Local Review column between In Progress and Review was the original idea. The board is
  already short of width, and cards narrower than now get too busy, so review state is a badge.
- **No gate.** Moving to Review is never blocked by open findings; the card signals instead.
- **Review before the PR.** With auto-review on, "Review" means "done, being reviewed locally", and the PR
  is opened once the loop ends. Sail's PR review holds off until then, for a task not yet in Review as well
  as one whose loop is running; `link` of an early PR still works but says to finish the loop first. Without it, agents open and link the PR before moving to Review, as
  before.
- **Say it where the loop ends.** The brief at the start of the loop was the only place that said to open
  the PR, and agents sometimes stopped after the last round without doing it. So every end point repeats
  it: the reply to a clean `submit_review`, the `resolve_finding` result when no further round is due, the
  round-limit error from `start_review`, the last step of the fix prompt, and, when the board's own reviewer
  finds nothing to fix, the message it posts into the task's T3 thread (an idle agent never reads the
  board). Each says to push to the PR instead when one is already linked, as after a re-review. As a safety net, `get_task`
  lists a PR under **Missing links** when the task is in Review, `reviewIsDone` says the loop ended (clean,
  or no further round allowed) and no PR is linked. While the loop is still going (`reviewIsInProgress`: a round
  pending, running or stalled, or findings open with rounds left under auto-review) and no PR is linked, it says
  instead that none is expected yet and the PR comes once the loop ends, so nobody (the Orchestrate agent included)
  asks for one early; the line leaves out `start_review`, since the reviewer reads `get_task` too. Each state gets
  exactly one PR line, and a linked PR gets none. Without auto-review the not-yet line shows only while a round opened
  by hand is open; the loop-ended line still follows such a round once it is done.
- **`get_task` shows a pointer, not the loop.** The reviewer reads the task with `get_task` too. If that
  result told it to start a reviewer subagent, it might start one of its own. So `get_task` only says that a
  round is waiting and who does what; the loop instructions come from `move_task` and `start_review`.
- **Forgiving submissions.** `submit_review` without an open round opens one, so a review run outside the
  loop still gets recorded.

## Code map

| File | What it does |
|---|---|
| `packages/contracts/src/reviews/reviews.ts` | Schemas, `deriveReviewSummary` (the badge), severities, inputs |
| `packages/contracts/src/reviews/reviewPrompt.ts` | The built-in skill, reviewer brief, loop and fix instructions |
| `packages/contracts/src/operations.ts` | `reviewerModelLine`, `claudeAgentAlias` (the model line of the loop) |
| `apps/server/src/db/migrations/039_review_model.sql` | `review_model_json` on projects and tasks; renames the settings key |
| `apps/server/src/db/migrations/004_local_review.sql` | `task_reviews`, `review_findings`, overrides |
| `apps/server/src/services/reviews.ts` | Rounds, submissions, resolutions, effective settings (`skillFor`, `briefSkillFor`, `modelFor`) |
| `apps/server/src/commands/actions/reviews.ts` | `start_review`, `submit_review`, `resolve_finding` |
| `apps/server/src/skills.ts` | Skill discovery |
| `apps/server/src/integrations/reviewFallbacks.ts` | The watchdog and fallback chain |
| `apps/server/src/integrations/agents/headlessReview.ts` | The board reviewer (`claude -p`, or another driver) |
| `apps/web/src/components/review/` | Card badge and the panel's Reviews section: `rounds.logic.ts` makes the rounds of both kinds, `PrReviews.tsx` draws Sail's |
| `apps/web/src/components/settings/ReviewSettingsSection.tsx` | The Review settings, the project's review skill, and `ReviewSkillSelect`, the skill picker Sail and the planning skill use too |
| `apps/web/src/components/settings/HeadlessReviewerRows.tsx` | The backup reviewer (the board's own) |
| `apps/server/src/fleet/runner/reviewOperation.ts` | The board reviewer on a machine (`review.task`) |

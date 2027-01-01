# Sail

Sail lets the board act on its own. It is a list of **automations**, each of which watches the board and
does something when it's needed. Everything is off until you switch it on, and Sail never closes or deletes a
task, force-pushes, or pushes to the default branch. It merges in three cases only, all through
[Merge ready PRs](#merge-ready-prs): a task's pull request into its epic's integration branch, for an epic you set to
deliver that way; into its [target branch](using-the-board.md#target-branch), when you allowed that task to be merged; and, if you
also switch on **Into main**, into the default branch, again only for a task you allowed.

## Switching automations on

Click an automation's switch in **Settings → Automations** and it is on, in every project on every
[board](boards.md), except one that switched it off for itself.

To switch several on at once, use **Turn on all…** above the list. It ticks everything that isn't on yet; untick what you don't
want, or pick a set:

- **Assist**: agents review and fix the PRs your tasks open, and old Done tasks are archived. They never start
  work or merge.
- **Hands-off**: agents also start the tasks you flag, keep epics moving and merge ready PRs into epic branches.
  Merging into the default branch is its own setting, which this leaves as it is.

One that starts agents or merges PRs is marked, and one that can't start yet says what it needs. **Turn on** starts them right away.
**Start in Preview instead** lets you [watch them first](#trying-one-out-with-preview). With nothing on yet, the page opens
on the two sets under **Turn on Sail**. They are ordinary switches afterwards, so change any of them as usual.

Each project's lane has a **Sail** pill. It's dim when nothing is on for the project, a calm ring when
something is on, and animated while a run is going. It then says what Sail is doing, such as "Starting #341" or
"Reviewing 2 PRs", with a small number for anything else going on at the same time. Click it to see each piece of work
under **Working on now** (click one to open its task), and below that every automation with an on/off switch for the
project and a line saying where it runs overall ("On everywhere except storefront"). Flipping a switch makes this
project an exception to the rest, or takes the exception away again when it matches the rest. The cog at the top opens
**Settings → Automations**, where the same thing is edited for every project at once (see below).

An **epic** has the same switch, in a small round **Sail** button on its band and in its panel's top bar. It
covers only the tasks in that epic, and its switches follow the project until you set one. So you can
switch an automation on for one epic in a project that has it off, or off for one epic in a project that has it
on. The button looks like the pill: dim, a ring, or animated while one of the epic's tasks is being worked on (hover
over it to see what is going on).
An epic only lists the automations that work on tasks in an epic (not Recurring tasks, for instance). An archived epic has no button and no say.

Auto-archive Done on an epic works on the epic as a whole: once the epic is finished (every task Done) and has been in
Done for the set days, it is archived together with its tasks. A task in an epic is never archived on its own, and
the epic's own switch and days decide.

[Manual tasks](using-the-board.md#manual-tasks) are yours: no automation starts, reviews, fixes or reminds you
about one. Notifications still tell you when finishing one unblocks a task.

**Settings → Automations** opens on a strip saying whether Sail is running or paused, how many agent runs it started today
and what they cost, and your limit, with **Runs** (the [run history](#run-history)) and **Pause Sail** beside it. How many
agents run at once is in **Settings → Agent controls**.

Under it, **Needs you** is one line saying how many things only you can sort out, and is hidden when there's nothing. Click it
to open it; it stays the way you left it. It lists a run that failed on a task (**Retry** or **Dismiss**; a
run with no task, such as a scheduled custom agent's, shows as a red dot on its automation instead), someone else's pull request
Review PRs found clean but left for you to approve (**Open PR**), an automation an agent wrote or changed for you, waiting for
your yes (**Review**), and an automation that can't run until you fill in a tool or a setting (**Fix**).

Then every automation, in a list down the left grouped as **Ship work**, **Pull requests**, **Upkeep** and
**Yours** (the ones you made or imported). Each row has the automation's switch for all projects, which
[every board shares](boards.md), and says where it's on and how its last run went, led by anything the switch can't show: **Preview**, **Paused** in a project, or
**Last run failed**. One that is off everywhere is greyed out but stays in the list, so you can switch it on. A
project's own setting beats that switch, so when it is off but some projects switched the automation on themselves, the
switch sits half way and the row says "On in 5 projects". Switching off an automation that some projects have on
themselves asks first: **Off everywhere** clears their own On too, **Keep theirs on** switches off only the rest. When
projects of another board switched it on themselves, the row says "On in projects of Personal", also while it is in
**Preview** here: switching it off here leaves those on, so switch it off on that board. The switch of one in Preview is
amber, and a click switches it off. Click a row to see it on the right:

- one sentence saying what it does with your settings ("Every weekday at 09:00, write a plain list of what changed
  on the board"), and **All runs**;
- **Mode**: **Off**, **Preview** or **On** for all projects, those of your other [boards](boards.md) too (see
  [Trying one out with Preview](#trying-one-out-with-preview)).
  When projects set their own On it says so, with **Turn off everywhere**;
- **Where it runs**: a table with a row for each project under **All projects**. A row's switch turns the automation
  on or off there; the switch on **All projects** shows what the rows add up to, sitting half way when they differ. A
  click on it switches every project off, or on when all are off, and asks first if that would lose switches you set
  on a project. A blue dot marks a project set differently from the rest. Review PRs has more columns: see
  [Other people's PRs](#other-peoples-prs). Click a project to find its **Preview**
  switch; a project in Preview shows amber with a badge. Past eight projects a search box shows above the rows. The
  line under the table says what new projects get. Automations that need a repository leave out the General project.
  Epics aren't listed here: an epic's own setting is on its button on the board, and it still beats its project's.
  The lane pill and the epic button edit the same thing, so they always agree;
- **Settings**: the few options most people change, the **Model** of a built-in automation among them;
- **Advanced**, closed: everything else. For an automation that starts an agent it opens with **Runner and timeout**, which come from
  [Agent controls](#limits), after the **Model** for one of your own, which says what it runs on now. Each has **Override**, to
  set it for this automation alone. A value you change gets a ↶ reset beside its name (its tooltip says what it goes back to), and
  **↶ Reset** on the group puts all of them back. Advanced's heading counts what you've changed ("Agent · 2 changed").
  The longer explanation of a setting is behind the ⓘ by its name.

The switch on each row turns the automation on or off for all projects, on every board; an automation you haven't
switched on is off. Where it runs in each project is set in the automation's detail, under
**Where it runs**, or in the lane's pill. When a project sets some of an automation's settings for itself, the detail
lists it under **Projects' own settings** with **Clear own settings**. On a phone the list and an automation take turns: tap a row, and **All
automations** takes you back.

**Recurring tasks** has no switch, in the list or in a lane's pill: each of its rules has its own, and its detail lists every
project's rules ([Recurring tasks](recurring-tasks.md)).

### Trying one out with Preview

**Preview** lets you watch one automation before you trust it, while the others keep working. In Preview it does none
of its work: each time it would act, it records a run marked **Preview** saying what it would have done ("Would start
#12 …"), and no agent starts, no command runs and nothing on the board or GitHub changes. The one exception is a custom
automation's **check script**: it still runs for real, so it can tell what it would act on, and the automation says so.

An automation in Preview has an amber **Preview** badge in the list. Its page says how many times it would have run this
week, with **See them** (its runs) and **Turn on**. Turning it on doesn't go back over what Preview saw: it acts on what
happens from then. A project or an epic can be in Preview on its own too, from its Sail pill or settings.

Preview is a choice, never a step on the way: a switch goes from off straight to on. To put an automation in Preview, pick it
under **Mode** on its page, or **Start in Preview instead** in the **Turn on all…** window. One you make asks you:
**Save in Preview** or **Save and turn on**.

## Reminders

Two automations used to remind you: **Remind me about stuck tasks** and **Unblock dependents**. They need no agent, so
they moved to **Settings → General → Notifications**, where they work in every project with no Sail switch: **An agent
needs you** covers a thread that has waited on you for 30 minutes, **Work has gone quiet** an In Progress task with
nothing happening for a day, and **Other news** a task whose last blocker finished. See [notifications](notifications.md). Getting stalled work moving again is [Orchestrate](#orchestrate)'s
job. Their old runs stay in the run history under their old names.

## Review PRs

When a task has a pull request linked, **Review PRs** has an agent review it and post the review on GitHub as
comments, from the board's [GitHub login](hosting.md#github): your own `gh` account, or its app. The review starts with a line naming this app's Sail, and each inline
comment carries a short mark. It only ever comments: it never approves or requests changes, and it never merges. The
agent itself only reads the pull request and reports its findings; Sail posts them.

- It waits until the task has started (In Progress or Review). A pull request you link to a task still in Backlog or
  Planned, say one the task is about fixing before it merges, is left alone until then. Fix PRs waits the same way.
- It reviews the PR again each time its head commit changes, up to **Rounds per PR** (3 by default) per PR. Drafts are skipped unless you turn on **Review drafts**; merged and closed PRs
  are never reviewed.
- When the only change since the last review is merging the base branch in, the review is kept, using no round, only
  if the merge needed no conflicts resolved and everything the project has to prove the merged branch passes on
  it: its CI, when the pull request has CI (Sail waits while it runs), and its verify step, when the repository
  commits one ([what each project needs](fleet.md#what-each-project-needs-there)). A machine with the project's checkout
  checks this, at the merged commit. The task's note names what passed. A project with neither CI nor a verify step,
  conflicts resolved by hand, a failing check, or no machine to check on gets a full new review, told why. So does a
  pull request that changes the verify file itself (adds, removes or edits it, in any spelling of its name), or a file
  its command names (the script it runs): the verify step counts only as the base branch has it, so a pull request
  can't vouch for itself with a step of its own. Files the step reaches only through another (a script that script
  calls, a `package.json` script, a Makefile recipe) aren't checked this way; the review being kept already read the
  pull request's changes to them. So point the verify file straight at the script that does the checking, such as
  `["sh", "scripts/verify.sh"]` rather than `["pnpm", "verify"]`.
- With local review on for the task, the PR waits: it is reviewed once the task is in Review and its local review has
  finished. A PR on a task still in Backlog, Planned or In Progress isn't reviewed until then.
- The first round is the full review. Later rounds check the earlier points and what changed since. New small points, and
  new points in code it had already reviewed, go in an "FYI (no action needed)" section, unless they are serious and
  could happen in normal use. On the last round only major and blocking points count.
- The findings stay on GitHub, not on the board, so they don't mix with local review findings. The task gets a
  note "Sail reviewed PR #N at …" linking the review. **All runs** on an automation (and in a scheduled custom automation's editor) opens the same list for that
  automation alone.
- Points at or above the **fix threshold** (Fix PRs' **Fix findings at or above**, major by default) are the ones a
  fix would address. When the last
  round still has some, the card says "Sail gave up" under Needs attention and you get a notification.
- When something is yours to decide, such as wording to sign off or an open question, the reviewer asks for you
  ("Needs a person: …") and you get a notification. Nothing merges the pull request without you until you
  [sign it off](#signing-off-what-a-reviewer-asks).
- Its settings: **Rounds per PR**, the **review skill** it follows (the built-in one by default), **Review drafts**,
  and the model and timeout, plus the reviewers ([several reviewers](#several-reviewers)). It always runs headless, since it must be held to read-only. The
  reviewer can read any file on the machine and the project's whole git history (on Antigravity, its checkout only), but can't edit, commit or push. It
  needs `gh` signed in to the PR's host on the machine and the PR's branch on `origin`, so a PR from a fork isn't
  reviewed.
- **Whose comments it reads.** Yours and Sail's, the PR author's, those of the people under **People**, of anyone with access to the
  repository, and bots'. Comments by anyone else are left out, so a stranger on a public repository can't talk to the
  reviewer in one. An issue linked to someone else's pull request is still read, whoever wrote it. To have someone's
  comments read, give them access to the repository, or add them to **People** under
  [Others'](#other-peoples-prs). Where Others' is on, Sail then reviews their pull requests too. The **All projects** list, and names
  left from when Others' was on, also count where it is off: there only their comments are read.
- Switching it on reviews every open PR already linked in the project, once per head commit. **Preview** shows
  which first.

### Several reviewers

Review PRs can have more than one agent review each pull request, each on its own model, since different models catch
different things. Each reviewer reviews on its own and posts its own review, named after its provider and model
("… Sail review · Claude Code · claude-opus-5-5"), and keeps its own rounds.

- **Reviewers** is a table of them, in order: each row's model, its rounds (Review PRs' own, or 1 to review each PR
  once and then leave the loop), and whether it reviews **Every PR** or only **On request**. Drag a row's grip to
  reorder, **Add reviewer** for another (5 at most). Until you change it, the table shows the one reviewer on the
  **Model** setting, as before. A model whose
  provider can't run a PR review can't review: that reviewer's run fails and says why, and the others go on.
- **Reviewers per PR** (1 by default, at most 5) is how many of the list review each task's PR, from the top.
- A task can ask for its own, under **PR reviewers** in its panel's Sail section (open **Reviewers and models** there): **Follow Review PRs**, **A
  number of them** (more or fewer of the list, top first), or **Pick models** (exactly the models it names, on Review
  PRs' rounds). An agent can set the same with `update_task`. Each pick opens the model picker beside the menu.
- Once every reviewer has finished, the task gets one note listing their reviews, and you hear once if they gave up
  or need your decision. Fix PRs then fixes everything they found in one go, and the PR can't merge until every
  reviewer still in the loop is happy. A reviewer whose run failed keeps it from merging until you retry that run, which
  you can still do after the other reviews were handed over.
- **Tell the task's thread** (on by default) sends the reviews to the task's T3 thread too: it is told to leave the
  points to Fix PRs when Fix PRs is taking them, and otherwise to fix or decline them.
- Other people's PRs are reviewed by the first reviewer only.
- Every review of a task's pull request is in the task panel's **Reviews** section, by round, beside its local reviews: each
  reviewer's issue counts with a link to the review on GitHub, and **Retry** on one that failed.
- Review PRs' run rows (in its This week list, the Runs page and the task's Reviews section) show which provider and
  model each review ran on, and the hand-off run how many reviewers it gathered: "1 of 2 reviewers" when one
  failed or stopped, with who and why in its summary.

### Other people's PRs

Review PRs can also review your colleagues' pull requests, ones no task links to, and act on them as you: approve,
ask for changes, or hand them to you. In Review PRs' **Where it runs** table each project has **Your PRs** and
**Others'**, and a project runs while either is on. Turn on **Others'** and pick the **People** whose PRs it reviews:
click the initials to open their name pills, and **Add** a GitHub login that isn't listed yet. **All projects** holds
the default list; a project with its own list uses that instead, and the ↶ beside People goes back to the default. A
row with Others' on and nobody listed shows **Add** and reviews nothing. **Approve** sets, per project, whether it may
approve as you; without it a clean PR waits for your approval. If you ran a custom automation that reviews PRs, switch it off in that project first; Review PRs
reads what it posted (its hidden `autopilot-review` markers), so rounds, approvals and hand-offs carry over.

- **When.** Every five minutes it reads the repository (the project folder's `origin`). It waits for the checks to
  finish and then for a **Quiet period** (10 minutes), gives the author an hour (**Other reviewers' wait**) to answer
  a new thread from another reviewer, and leaves drafts alone, PRs someone already approved or asked changes on (you by
  hand included), and PRs a task works on.
- **What it reads.** The PR, its diff, every review thread, the issues it closes, and open issues that mention it
  (often a bug report against it), and the project's docs, decision records and git history, in a read-only checkout. In
  threads and comments it sees the same people's posts as [above](#review-prs).
- **What it decides.** The agent only reads and answers. The board then:
  - **approves** as you only when the review is clean, **Approve** is on and the **gate** passes: the PR closes an
    issue (**Require a linked issue**), every required check (as the branch's rules require) is green, and it
    changes no **Sensitive paths** (CI, tooling, `CODEOWNERS` and lockfiles by default);
  - **asks for changes**, with blocking and major points on the lines they are about; minor points and nits are FYI;
  - if the review is clean but the gate or the Approve switch stops it, comments **Ready for your approval** with why,
    and lists the PR under **Needs you** with a notification. No task, no ping;
  - **hands it to you** for a significant departure from the plan or an earlier decision, a new dependency, security
    code it can't vouch for, a disagreement with the author it can't settle, a spec too vague to judge, or after
    **Rounds** (3) reviews: one comment on the PR, and a manual task "Review PR #n: …" with a checklist and an
    attention request. The same reason again edits that comment and adds a note, without asking again.
- **Afterwards.** It reviews again when the author pushes: only what changed after an approval, whether the reason
  is gone after a hand-off. Merges of the base branch alone (or a rebase of the same change) don't count. It resolves
  its own threads once fixed, answers authors who reply on them, and closes its hand-off task when it approves later.
- **Stopping it.** Comment `/sail stop` on a PR (from your account) to keep it off that PR, and
  `/sail resume` to start afresh.

## Fix PRs

**Fix PRs** sends an agent to a pull request linked to a task when something needs fixing, once the task has started
(In Progress or Review): a pull request linked to a task in Backlog or Planned is left alone until the task starts.
**Fix in →** on the PR works whatever the task's status. Each reason has its own switch, all on by default:

- **Failing checks**: the agent reads the failed run's log and fixes the cause.
- **Merge conflicts**: it merges the base branch in. It never rebases, since it can't force-push.
- **Changes requested**: a review asking for changes.
- **Review comments**: new comments on review threads that aren't resolved. They have to be from someone with access
  to the repository (an owner, member or collaborator), not just anyone who can comment on it.
- **Trusted bot reviewers**, in the Review comments row: logins of review bots, comma separated, whose comments and
  requests for changes count as from someone with access. GitHub often marks a bot installed as an app as having no
  access, so without this its points are never fixed. Write `review-bot`, `@review-bot` or `review-bot[bot]`: they're
  the same. Their fixes count against **Attempts on comments**. Empty by default.
- **Review summaries and PR comments**: what someone asks for outside a review thread: a reviewer's summary on the
  latest commit (some review bots only comment there), comments on the PR's conversation since the last push, and
  the points of a request for changes that aren't in any of its threads. **Your own comments count too**, in threads
  as well. Sail often posts as your own GitHub account, so it starts everything it writes with its mark ("📋 … Sail
  …"), and a session you start with **Fix in** marks its replies "📋 … · fix session"; anything of yours without a
  mark is read as yours.
- **Sail's review**: when **Review PRs** found points at or above the **fix threshold**. The agent fixes only
  those and leaves the rest, and the FYI section, alone.

The agent doesn't assume a comment is right. For each one it fixes it, declines it with its reason, asks you a
question when it can't tell what is wanted (your answer sends it back), or leaves plain discussion alone.

If the task's T3 Code thread is still there, it gets the fix as a message. Otherwise a new session starts on the
PR's branch, using the runner you chose. Reasons that come up together go into one attempt. The agent pushes to
the PR's branch and replies on each thread, starting with Sail's mark and "fixed in <commit>", "declined:
<reason>" or "question". Summaries and PR comments have no thread, so it answers them in one PR comment.

- **Resolve threads it fixed** (on by default): Sail resolves each thread it replied it fixed once that commit is
  on the PR, so a repository that requires every conversation resolved can merge. Threads it declined stay open for
  the reviewer, except a trusted bot reviewer's: bots rarely come back to resolve, so Sail resolves those once it
  has replied why it declined, and the reason stays on the thread. If a person joined the thread, it stays open for
  them. It also catches up on threads it fixed before. From its second round, **Review PRs** resolves its own
  earlier threads once it confirms the point is fixed.

- Each reason is acted on once. A new failure on a new commit, or a newer comment, is a new reason.
- It makes at most 2 attempts on one head commit. Per PR, fixes for Sail's review and failing checks get **Attempts
  on checks and reviews** (3 by default), and fixes for people's comments, summaries and requests for changes get
  **Attempts on comments** (10 by default, up to 20), so a colleague's review bot can't use up the attempts Sail's own review needs. A
  thread Sail answered last doesn't send it back. A run that changed nothing and posted nothing (it judged the
  comments discussion) uses no attempt; after 20 of those on one PR it gives up all the same. When
  one runs out the card says "Sail gave up" under Needs attention and you get a notification; the other still
  goes on. **Retry** on that run gives it a fresh set of attempts, up to twice per PR for each; after that, the PR is
  yours to finish.
- It never force-pushes, pushes to the default branch or merges. PRs from forks are skipped, since their branch
  isn't on `origin`.
- To fix a PR yourself, use **Fix in** on its row ([Fixing a PR](using-the-board.md#fixing-a-pr)). While Fix PRs is on for
  the task, the row says **Sail is fixing** or **Sail gave up** instead, with **Fix in** in its menu.
- Its settings: the six switches (**Sail's review** with its **Fix findings at or above** severity beside it), the
  two attempt limits, then under Advanced
  **Resolve threads it fixed**, a **Fix skill** to follow on top of the fix prompt, the model, the runner,
  the timeout and **T3 Code access**.

You can add your own automations too: a trigger you pick and an agent prompt or a command to run. See
[custom automations](custom-automations.md).

## How agents run

Where an agent runs, its time limit and its T3 Code access are set once for every automation, in
Settings → Agent controls; an automation can override any of them under its Advanced settings. The **runner**, for any run
whose model isn't a provider's own (that one always runs headless, below):

- **Auto** (the default): a new T3 Code thread when T3 Code is connected, otherwise a headless Claude Code run.
- **T3 Code only**: the thread gets the task's model (below), and never more access than T3 Code's
  own default. You can lower it further.
- **Headless only**: a CLI in a git worktree of its own on the machine, never your checkout, on a new `sail/…`
  branch: `claude -p` unless the run's model says otherwise (below). Its timeout is the only thing that stops a long one.
  Its session is linked on the card, so you can resume it where it stopped.

Sail doesn't open runs in a terminal. An automation or a task still set to run **In a terminal** from an older
version runs headless instead. To watch an agent and step in, start the session yourself from the card's hand-off
menu.

A task can pick its own model and place for each run Sail starts on it, in its panel's Sail section, under **Reviewers and models**:
**Start task**, **Fix PR** and **Automations** (your custom automations). Each is the same model picker. **Inherit**
uses the automation's model and runner, and says what that comes down to. A provider's model runs headless; a tier or custom model keeps the automation's runner. The **T3 Code** tab opens T3
Code's own model picker in its place, with a back button: a pick there starts a T3 Code thread on that model. The
task's pick wins over the automation's settings for that task only. A nudge into the task's live T3 Code thread keeps
that thread's model.

Each agent automation also has a **Model**: **Inherit** (the default), a tier, one of your **Custom models** from
Settings → Models, or a provider's model with its effort, picked in the same model picker as everywhere else (a
provider that can't do what the automation needs is greyed out, with the reason). A provider's model always runs
headless on that provider's CLI, even with the runner on **T3 Code only**, and the run's details say so. To run on a
model in T3 Code, pick a tier or custom model with a T3 Code model set. For a run on a task, Inherit takes the
task's own: a custom model one of its labels picks (say a `codex61` label on a model set to T3 Code's Codex), else its
suggested tier, else the Light tier. Orchestrate and PR reviews default to a tier of their own (Standard). Settings → Models shows under **Used by** what runs on each tier.

A headless run runs on a provider you switched on in Settings → Providers: the model's preferred one (the
**Preferred** radio under a provider's column for each tier and custom model in Settings → Models) when it can
do the job, else the first in the Providers list that can and has a model for it. So a `codex61` label can mean Codex in
T3 Code and headless alike. The CLI has to be installed and signed in on the machine: its status under Settings → Cortex says which are ready. The run is given the board's MCP server by itself. A run that uses an MCP
server of your own (a custom automation whose tools or slots name one) goes to the provider that has the server, on a machine
that has it, unless the automation chose one for itself; with two that have it, the first in the Providers list. With none, it
fails and names the server. The board never installs the server: set it up in that
provider's CLI on the machine yourself. Codex runs every kind of run: a scheduled
custom agent with no task (the board guards its pushes as it does a task's), the board reviewer, and the runs that read text anyone can write: Orchestrate, Dream, a custom automation's
untrusted check items (the board serves those their tools). For those the model
picker shows a warning on Codex: it can't keep its file reads inside its folder, so text in a pull request's comments, a CI log,
an issue or a task's notes could make it leak local files into what it writes. Codex counts like any other provider
for them (a tier that prefers it, or its place on the Providers page, picks it), and each run on it repeats the warning. Antigravity
runs all of them with no warning, each in a conversation where it asks the board before each tool call. A run that
only reads is allowed reads inside the run's folder and the run's own tools, and its conversation can't be reopened
afterwards (the run says so). An edit works in its worktree with your own Antigravity skills and servers, and the board
refuses merging, pushing past its push guard and MCP tools the run wasn't given; its conversation is linked on the task,
and can be resumed from there. So that it asks before every call, an edit reads its settings from a `-headless`
folder the board keeps in `~/.gemini/antigravity-cli/` on the machine, not from your own. Codex and Antigravity report no
cost. A model with none set for its provider runs
on the CLI's default, and the run says so. Each run records the provider and model it ran on.

Headless agents can't force-push, delete a branch or push to the default branch: their worktree's `pre-push` hook
refuses it, whatever the CLI (your repository's own hooks still run). Claude Code and Antigravity are also refused
`gh pr merge`; Codex is only told not to merge. A worktree is removed
once the task's PR merges, or after 7 days. One with uncommitted changes is
kept.

## Start planned tasks

The one that does the work: it starts an agent on a task you've planned. Switch it on per project or for the
board, then flag the tasks you want it to take: turn on **Sail may start it** in the task panel's Sail section. A task flagged
Default or Off is never started.

A task is picked up when it's in **Planned**, flagged On, has a plan and nothing unfinished blocks it, and the
limits below leave room. A task that came from another machine's agent, an import or an automation may also need
[your approval](hosting.md#approving-tasks); when an agent flagged several for you, you
[say yes to all of them at once](hosting.md#saying-yes-to-several-at-once). [Priority](using-the-board.md#priority) tasks go first, then the rest in the order they sit
in the Planned column, so drag the one you want first to the top.

The agent gets the same prompt as the **Copy prompt** hand-off in work mode, plus a note that nobody is watching:
if it needs an answer it marks the step blocked and stops. It runs on the task's model: a custom model one of its labels
picks, else the one you mapped to its suggested tier. Its settings:

- **Implement skill**: what the agent follows; the default is the board's own workflow.
- **Runner**, **timeout** and **T3 Code access**, as in [How agents run](#how-agents-run).
- **Start from**: the branch its worktree starts from; blank is the project's default branch. A task with a
  [target branch](using-the-board.md#target-branch), its own, its epic's or its project's, always starts from that branch, and opens its pull request against it.
- **Start grace period** (15 minutes): the agent moves the task to In Progress itself.

**Agent runs at once** limits how many agent runs Sail has open, not what your machine runs: threads you start
yourself never count. A T3 Code thread Sail started counts only against Start planned: it keeps its place until it goes
idle or finishes, is archived or settled, or its task is Done or moves back to Backlog. One that has finished and only
watches its open pull request, with the task in Review, gives its place up too. A thread waiting
for your answer still holds its place, so answer it, or the next task won't start. A thread the board can no longer
see (T3 Code closed, the thread deleted) stops holding it after ten minutes.

**One agent per task.** Separately from that limit, Start planned never starts an agent on a task that may still have
one at work, and this wait has no time limit. It counts any Sail run of the task that is still going and may have an
agent (Fix PRs, Unstick, a custom agent), and any T3 Code thread or agent session linked to the task unless the board
knows it is done: a thread settled, archived or idle since its last run, a session read as ended or idle. So the chat
you planned a task in doesn't hold it back once it has answered, whichever agent it was and even if you leave it open. One
that still works, that waits for you, a T3 Code thread that waits for its own subagents, or whose files the board can't read counts. Such a task stays in
Planned without a run, or is skipped with the thread or session named.

**Why a task isn't starting** is in its panel, under **Sail may start it**: "Not starting yet: …", with what to do about it.
It says when Sail is paused or Start planned is off, when an agent may still be at work, when the one try is used, and when
no machine can take the task or has room. A task that needs your approval says so above that instead. To let a task
start once you've checked the old work is done:

- **A session the board can't read**, or one you no longer need: choose **Unlink it** beside the reason. Or, in the task's **Sessions** section, open
  the session's menu and choose **Remove link**. A Claude Code session grouped under a thread is in that thread's
  menu: open it, choose the session under **Claude Code sessions**, then **Remove link**.
- **A thread that is done**: settle or archive it in T3 Code.
- **A run that stays going on a machine** (one from an older version that never reports its end; Pull back waits for
  it): check what that machine did, then, while it is disconnected, [reassign the task](fleet.md#reassigning-a-task)
  or [take it back without the machine](fleet.md#pulling-a-task-back). The task leaving that machine ends the run.

It tries a task once each time it enters Planned. If the run fails, or the task is still in Planned when the
grace period ends, the card goes under **Needs attention** with "Sail couldn't start this task" and you get
a notification; nothing retries. Move the task out of Planned and back in to try again. A start skipped because the task
needed approval, was blocked or had its Sail flag turned off doesn't use up the try: Sail starts the task once that is
put right. Try it first in **Preview** to see which tasks it would start.

## Merge ready PRs

**Merge ready PRs** merges a task's pull request once it is ready: into its epic's branch if the epic has one, or, if you
set the task's [**Check with me**](using-the-board.md#check-with-me) to **Never**, into its [target branch](using-the-board.md#target-branch), or into main with **Into main** on. It needs no agent, so it costs nothing.
Ready means all of these hold:

- you have approved the task. An agent's change to it before work begins, its target branch included, waits for you again;
  after that an agent can still adjust the plan, but not the target;
- its pull request is in the project's own repository, so nothing merges for a task in a project without one, such as
  General. If you rename the repository on GitHub, change the project's address in Settings too, and link
  open pull requests again by their new address;
- it is in Review;
- its local review has finished with no blocking or major finding open, and Review PRs (when it's on) found nothing at
  or above the fix threshold at the current commit;
- into a [target branch](using-the-board.md#target-branch) you picked, or an existing branch you gave the epic, with local review on and Review PRs off: the
  local review read the pull request's current commit, compared with that branch. After a later push, start another
  round with **Run local review**, or merge it yourself. A task that runs on no machine can't have a local review: turn it
  off for the task, or merge it yourself;
- no reviewer asked for changes (with every review switched off, nothing waits for one);
- its checks pass (when none have reported, it waits ten minutes after each push in case they just haven't started, or about one minute
  in a GitHub repository that has no CI; the pull request's row on the task says when the wait ends);
- it merges cleanly.

Anything else waits, including a pull request that still needs an approving review: that's how a pull request
normally ends, so it doesn't ask for you. Where only you can settle it (the signed-in account can't merge, say, or
the task has two open pull requests), the task shows why under **Needs attention** and you get a notification.

It has three targets:

- **Into epic branches** is on whenever the automation is on. A task in an epic with its own branch merges into that
  branch, never into main. Example: #12 Card vault is in epic #5, which delivers through `epic/5-one-page-checkout`;
  when #12's pull request is ready it merges there, and the epic's own pull request into main stays yours.
- **Into target branches** is on whenever the automation is on, but only for tasks with **Check with me** set to **Never**: a task whose
  own target, or its project's, is another branch than the default one merges there. Example: #9 Backport the
  fix has the target `release/2` and is set to Never; once its pull request is ready it merges into `release/2`.
- **Into main** is off unless you switch it on. Only tasks you set to **Never** (**Check with me** in the task panel's
  Sail section) merge into main, also when `main` was picked as their target branch, through the same check the `merge_task_pr` tool uses. It merges one pull
  request at a time per repository and reads the others again after each merge, so a pull request that conflicts
  with the one that just landed waits for a fix instead of merging. Example: #4 Fix currency rounding is set
  to Never; once its pull request is ready it merges into main and #4 goes to Done.

Switch it on for all projects, one project or an epic in **Settings → Automations → Merge ready PRs**, and **Into main** there
too.

### Integration branches

For an epic whose tasks build on each other, waiting for you to merge each pull request before the next task can
start means the epic stops every time a task is done. An epic can instead deliver through an **integration branch**:

- Set it with the branch button next to the epic's Sail button in its panel, or at the bottom of the epic's
  Sail popover: **Delivery: Pull requests to main** (the default) or **Integration branch**. The board makes
  the branch `epic/<number>-<title>` on origin from your default branch, on GitHub, so the choice waits until the board is
  [signed in there](hosting.md#github): with your `gh` on your own computer, or with its app, installed on the repository.
  To use a branch that exists, such as a long-running feature
  branch, pick it below the two choices: the board links its open pull request into the default branch if there is one, never
  deletes the branch or has Fix PRs push to it, and **Merge ready PRs merges the epic's ready tasks into it** as into one the board made. Agents ask you about this when they plan
  an epic whose tasks depend on each other; they never choose for you.
- The epic isn't Done until that branch has merged into main. If you picked a branch that existed already, that means a merge
  after the last task's pull request went into it: a release made halfway doesn't finish the epic, and Merge ready PRs opens the next pull request. With every task done it waits in **Review**, with a
  **waiting for merge into main** badge, and finishes by itself once you merge its pull request (the draft one Sail
  keeps, or one you link on the epic). If the branch merged some other way, or there's no pull request to watch, open the
  badge and press **Mark merged into main**.
- The epic's tasks start from that branch and open their pull requests against it: Start planned tasks, the
  hand-off prompts and **New T3 Code thread…** all default to it.
- **Merge ready PRs** merges a task's pull request into the epic's branch once it is ready (above). The task then
  goes to Done, so the tasks it blocks can start from the updated branch.
- It merges with a merge commit if the repository allows one, otherwise a squash, otherwise a rebase, going by the
  repository's settings when it merges (and moving to the next method if GitHub refuses one, for example because of a
  branch rule). A squash-only repository therefore gets squashed task commits on the epic's branch. That can
  conflict for a task whose branch was built on another task's branch that hasn't merged yet; tasks normally start
  from the epic's branch once the tasks blocking them are Done, so it rarely comes up.
- If the merge fails for a reason that may pass (another task's pull request merged into the branch first), it
  tries again a couple of times, a minute apart. A pull request waiting for an approving review just waits, and merges once it's
  approved. If GitHub won't let it merge for another reason (a branch rule the board can't see), the task shows
  **Ready to merge into the epic branch** under Needs attention and you get a notification. Merge it yourself.
- After the first merge it opens a **draft pull request** from the epic's branch into the default branch, links it
  on the epic and keeps its description listing every task with its pull request and reviews. If it conflicts with
  the default branch, Fix PRs merges the default branch in, on a branch the board made. **Only you merge that pull request.** When the task
  pull requests were squashed into the branch, a rebase merge lands one commit per task on the default branch; a
  squash makes the whole epic one commit.
- You can go back to pull requests to main until one of the epic's tasks has started. A task with a
  [target branch](using-the-board.md#target-branch) of its own goes there either way, so it doesn't count.

Switch **Merge ready PRs** on for the epic (or its project).

## Merging without you

A task's pull request reaches the default branch, or a [target branch](using-the-board.md#target-branch) of its own, without you only when you've allowed it on that task: set
[**Check with me**](using-the-board.md#check-with-me) to **Never** in the task panel's Sail section, or tell an agent to (`update_task` with
`checkWithUser: "never"`). The board takes an agent's word for that, so any agent with the board's tools could set it; agents
are told to only when you ask. What a reviewer asked you to settle still [waits for you](#signing-off-what-a-reviewer-asks) then. Then two things may merge it, both through the same check (ready, above), and only at
the commit it checked:

- **Merge ready PRs**, by itself, one at a time per repository; into the default branch only with **Into main** on;
- an agent you run (one orchestrating an epic, say), with the `merge_task_pr` tool. The agent picks the order, so the
  tasks' pull requests don't conflict.

With any other choice both refuse and the merge stays yours.

While such a task's pull request is open and Sail isn't merging it, the reason shows under **Check with me** and on the pull request: its checks are
still running, it goes into another branch than the task's target, that branch is gone, **Into main** is off, and so on. When a setting stops it, a
link beside the reason opens that setting. Agents see the same reason.

### Signing off what a reviewer asks

A reviewer can ask for you to settle something. Setting **Check with me** to **Never** signs off everything reviewers
have asked you on that task so far, so once you've looked, or asked for a last change, set it and leave the rest to Sail:

- Points for the agent don't need you, however serious: it fixes them, they're reviewed again, and then Sail merges.
- Sail stops again only when a later review asks you for something new. The task then says **Waiting for your
  sign-off** and what for, under **Check with me** and on the pull request. Press **Sign off** there. A task with several pull requests has a button for each. The button is on every task a
  reviewer asked you on, also when you merge it yourself: the next review then doesn't ask again.
- Setting **Check with me** back from Never takes your sign-offs back, as you look at the pull request yourself again. If a review has run since, look for
  yourself: it left out what you had signed off, and only the next one asks again.
- Failing checks and conflicts still hold the merge until they're fixed.

If you don't agree with what is asked, say so on the task or tell its agent instead; the next review reads the task.
Only you can sign off, on the board or through the assistant you connected to it. When a coding agent sets Never, it signs nothing off.

## Orchestrate

**Orchestrate** is an agent that looks over a project every 30 minutes (**Every**, from 5 minutes to a day) and keeps
its work moving, like a T3 Code thread you'd leave watching the board:

- it nudges a task's thread that has gone quiet, or starts one when the task has none working;
- it retries a Sail run that failed or was cut short (a review lost to a board restart, say);
- it tells a thread to fix failing checks or conflicts, and re-runs a flaky CI job once;
- it picks up a pull request that is green but not approved and has review threads nobody answered, whether or
  not Sail may merge it: it reads the threads, then retries Fix PRs (with a fresh set of attempts when the points look
  fair), asks the task's thread to fix or decline each one, or, for reviewers without access to the repository, asks
  you;
- it lists the pull requests that look ready to merge. It never merges: [Merge ready PRs](#merge-ready-prs) does that;
- it flags a task under **Needs attention** when only you can decide something.

It works through tools the board serves to that run alone: a few of the board's own, and its project's pull requests
and CI, which the board reads for it. It has no `gh` and no network, so it runs the same on Claude Code and Codex.
It never edits code, and runs only while the project has work going on, so an idle project costs nothing. Add your own rules in **Extra instructions** (for example, "hold anything that changes
the board's layout for me to check"): they're added to its prompt and win where they differ. Each run leaves a
handover for the next, so it remembers what it's waiting on. Switch it on per project or for all of them; it counts
against the agent limits below.

It also skips a check when nothing has changed since its last look, so flags you haven't got to yet don't cost a run
every half hour while you're away. A task that just sits there is looked at again after 30 minutes, 2 hours and
8 hours of quiet; after a day, Orchestrate asks you to look at it under **Needs attention** and leaves it alone until
you answer.

Orchestrate is in **Settings → Automations** like the others, under Ship work: its switch, **Every** and **Extra
instructions**, and **All runs**, which opens its [run history](#run-history). What is per project is set in the
lane's popover, or under **Where it runs** in its detail; its next check and **Run now** are in the lane's
popover (below).

Orchestrate sits at the top of the lane's Sail popover, in a card of its own. It shows when the next check
is ("Next check in 12:34"). A check is a look, not a promise of a run: when the next one won't
run, the section says why instead (idle with nothing to check, nothing changed since the last check, paused). **▶ Run
now** runs it for the project straight away, even when it's idle, unless it is already running or Sail is paused; then a message says so. While it's on, the lane's pill shows the time to
the next check too (`Sail · 12m`).  **History** in the popover's card opens the run history filtered to that project.

A failed run on a task can also be retried by hand: **Retry** on the run in the task panel's Sail section, or in Reviews when it was a review.

When Sail has flagged a task under Needs attention and you have dealt with it yourself, press **×** on the
flag under **Now**, at the top of the task panel. It clears the flag and nothing else: the run stays as it was and Sail doesn't try it again, so
unlike Retry it can't repeat something that already took effect (such as posting a second review). A new problem on
the task flags it again.

## Dream

**Dream** looks back over how agents did and suggests changes to the text they run with. While it runs, Sail says
**Dreaming**. (It was called Improve automations; its settings and history are the same.) It is off until you
switch it on, and it looks only at the automations you choose: on an automation's page, switch on **Let machines
suggest improvements** (off by default, on any automation that starts an agent, yours included).

It runs once a week (**Day** and **Time**, Monday 07:00 by default) in each project it is on in, and sends one run to
each machine that ran one of those automations there over the last **Look back** days (7). Each machine reviews its
own runs: its run sees only the Sail runs and session transcripts of that machine, never another's. It reads review
rounds and findings, failed or retried runs, blocked steps, stalls and agents' notes, looks closer at the few tasks that
went worst, and at their session transcripts only when the notes don't say why. It also reads the prompts and skills
themselves, side by side. It looks for:

- the same mistake made in several runs;
- instructions that say the same thing twice, or contradict each other;
- instructions that are out of date, where a run or a later instruction shows it.

Then it suggests at most **Most suggestions per run** (3) changes to those automations' prompts and the skills agents
run with (**May suggest changes to** narrows that to skills or prompts). You decide each one under **Settings → Skills →
Suggested changes** ([Suggested changes](settings.md#suggested-changes)). It never edits anything itself: its only tools
besides reading are `suggest_change` and an attention request. A suggestion with no evidence is refused, and one over
the limit, for another automation's prompt, or for a kind of target you didn't allow, is dropped. A machine that ran
none of the automations you chose gets no run, so an idle week costs nothing.

Its skill is built in, so it can't run without it and quietly propose nothing. The skill keeps suggestions few and lean:

- each one cites what shows the problem: at least two tasks or runs (a run with no task counts too), one that failed
  or left a task blocked, or the lines themselves, quoted, where they repeat, contradict each other or were replaced
  by a later one;
- it rewrites or deletes the sentence that caused the problem rather than adding one, and a suggestion that makes
  the text longer says why in its first line;
- one behaviour per suggestion, no generic advice ("be careful"), the target's own wording and layout kept;
- with weak evidence it suggests nothing, which is a good week.

To use your own rules instead, pick a skill under **Dream skill**. If the board no longer has that skill the run
fails and says which skill it couldn't read, instead of running without one; pick another, or **Built-in**.

Its handover remembers what it suggested, so the next run sees whether you accepted it and whether the problem went
away, and `get_editable_prompt` shows what you decided, so it doesn't suggest again what you rejected. Text the
board itself ships (its tool descriptions) can't be suggested to; the agent says so in its summary. It runs on the Deep
model tier (change it on its page) and counts against the agent limits. Switching it on
doesn't catch up on weeks before: the first run is the first slot after you switch it on. Several runs at the same
moment can both suggest for one skill; the later one replaces the earlier, which stays in the history.

Recurring tasks has a guide of its own: [Recurring tasks](recurring-tasks.md).

## Run history

**Runs** on Settings → Automations opens every run in a window (and **All runs** on an automation, its own), newest first, with more loading as you scroll. Each run shows its
status, automation, project and task, when it ran, what it said it did or why it failed, and what it cost. Click a run
to open the rest: its full output (the error output for a failure), the handover a scheduled agent left, the model,
and links to open its thread and its session. A failed run has its actions on its row, open or closed: **Retry** when
it can be tried again, and **Ask an agent**, which hands the error and output to an agent session.

A run that stopped because the pull request moved on while it worked shows as **Deferred: head moved**: nothing went
wrong, and Sail acts on the new commit next.

Narrow the list by automation, outcome (failed, succeeded, deferred, skipped, preview or running), project and time
(the last 24 hours, 7 or 30 days, or a range of days), and search by run id, project name, a task as `#12`, or any word
of the summary or handover. Automations that no longer exist are listed by their old names.

You can clear out old runs from **Clean up…** under the list. **Select runs to delete** lets you tick runs and choose
**Delete selected**; **Delete all matching…** deletes everything the filters match: set a custom range ending on a
date, say, then delete. The box tells you how many will go before you confirm, and that runs aren't in backups, so a
delete can't be undone. Sail never deletes runs by itself.

Some runs stay even when you ask, because Sail still reads them. The box says how many it kept and why:

- runs that are queued or running, or whose worktree is still on disk, or on a machine that still has its task or hasn't yet been told to let it go;
- runs on a task that isn't Done yet (they decide how many review rounds and fix attempts are left);
- Auto-archive and custom automation runs on a task;
- the latest answer of each scheduled agent in each project (its next run is handed that handover);
- runs less than a day old.

## How each automation is doing

Pick an automation that is on in Settings → Automations to see its **This week**: how many runs it made, how many failed,
what it spent, a bar for each day and its last few runs.

Sail also reads those numbers for **hints**, simple rules with a one-click fix. They show on the automation and
under **Needs you**:

- Fix PRs gave up on several PRs at its attempt limit: **Raise** the limit by one.
- An automation failed 3 of its last 5 runs: **Ask an agent to fix** copies a prompt with the errors.
- Start planned tasks is on, but none of your Planned tasks is flagged for Sail: **Flag** them.
- Orchestrate runs very often: run it less often.

**Dismiss** a hint you don't want; it comes back only if the situation changes.

**Auto-pause.** When an automation fails 3 times in a row in a project, it pauses itself there and you get a
notification. It keeps running in your other projects. The automation's row says where it is paused, and its detail
and Needs you show why, and when it resumes by itself if it does, with **Resume**. Resuming starts the count again. Several failures on the same version of a pull
request, such as those of its reviewers, count as one. A [check script](custom-automations.md#check-scripts) that works again starts
the count of its failed checks again, so only failures in a row pause it.

When only passing problems caused it, such as the network being down or two git commands getting in each other's way, it
goes on by itself after 30 minutes, and the notification says so. Anything else waits for you. Agents see that an
automation is paused, and why, but can't resume it. A review that failed all its tries needs **Retry**, also after the pause.

## Limits

In **Settings → Agent controls**:

- **Agents at once on each machine**: how many Sail may have going together, 5 unless you change it. Agents you start yourself don't count, and nor do
  automations that only change the board. A machine can have its own number, on
  [its card under Cortex](fleet.md).
- **Where agents run**: Auto, T3 Code or headless ([how agents run](#how-agents-run)).
- **Advanced**: the **time limit** of a headless run (60 minutes by default) and **T3 Code access**.
- Every automation that starts an agent uses these unless it sets its own. Its model is on its page, as are Review PRs'
  rounds and Fix PRs' threshold and attempts.

There is no spending limit, daily cap or quiet hours any more, and no Preview everything: put an automation in
[Preview](#trying-one-out-with-preview) by itself. If you had Preview everything on when you upgraded, each automation
that was on is now in Preview, and recurring rules, which have none, are switched off.

## Pausing

**Pause Sail** stops every new run at once, whatever the switches say. It's on the Automations page and in the board header,
where it turns into a **Resume** button while it's set. Runs already going finish.

## Seeing what it did

A card shows a **Sail** badge while a run is working on it. The task panel's **Sail** section lists
the task's runs: what each did, and the error if it failed. Click one for how it ran, a link to the T3 Code thread or
the session, and what it cost. A failed run puts the card under Needs attention.

How it works: [docs/features/sail.md](../features/sail.md).

# Using the board

The board has one swimlane per project and five columns: **Backlog → Planned → In Progress → Review →
Done**. Agents move tasks along over MCP; you can do everything they can from the UI.

![A task in Review beside the board: what it needs from you now, its pull request and last handover, then its description](../../.github/assets/task-panel.webp)

**New task** in the top bar (or `N`) adds a task to Backlog, on the board and in the list. When the board is filtered to
one project the task goes there; otherwise you pick the project first. On a phone, New task is in the sidebar. Press
**Enter** to create it, **Ctrl** (⌘) **+ Enter** while you are in the description, or add **Shift** to either to create it and add
another.

## The board as a list

**List / Board** in the top bar shows the same tasks as a list. The filters, the search and the open task stay when you
switch, and each device remembers its choice. A phone starts with the list, a computer with the board.

On a computer the list is a table with a section per status; click a section's bar to fold it. The tabs above it show one
status at a time, and a dot on a tab says that something in it needs you. To move a task, right-click it and choose **Move to**. Click a column's heading to sort by it, again to turn the order round, and a third time to go
back to the board's order. Each status is sorted on its own, and the board itself doesn't change. **Compact rows** in the top bar fits more on the screen. Everything else works as on
the board's cards: right-click for the menu, double-click for the window, and [select several](#selecting-several-tasks) to change them together.

## On a phone

The list has a page for each status: swipe, or tap a name at the top. **⋯** on a card moves it to another status and has the rest of its menu. Press and hold a card to
[select several](#selecting-several-tasks). When a task
needs you, its card says why, and has a button if there is something to do right there: **Approve**, **Answer** or
**See the pull request**. Tap a card to open the task on the whole screen; Back brings you back to where you were.

Tap the project's name in the top bar to see another project, or all of them. The funnel [searches and filters](#filters-and-saved-views): what
is on stays in a row under the top bar, where a tap changes it and × takes it off. **Compact rows**, among the filters, swaps the cards for
shorter rows. New task, Pause Sail and the command palette are in the sidebar.

A board hosted in the cloud can be [installed on the phone](hosting.md#on-your-phone), to open like any other app.

## The General project

Not everything you track belongs to a code project: a presentation to update, something a colleague sent you to
review. Every board starts with a **General** lane, a project with no folder, for these. To add a task to it, click
**New task** and pick General, or choose _New general task_ in the command palette, which also brings General back if you
have archived or deleted it. Agents file a task there when they pass `general: true`. General is an ordinary project: rename it, archive it or delete it in its settings,
and when a task turns into real work, move it into the right project with _Move to project_ in the task panel. _Move to board…_ takes it to
[another board](boards.md#move-tasks-to-another-board).
Projects you add later appear before General, so it stays the last lane until you reorder it. Since it has no
folder, you can't start a terminal session or a T3 Code thread from a General task.

## Plans

A backlog task can be rough (an idea, a to-do, a Jira ticket), but it can't leave Backlog until it has a plan. A plan is a list of phases, each
with a few concrete steps. The task panel shows exactly which step a task is on, and the card shows its
progress.

## Writing descriptions and notes

The boxes for a task's description, plan context and step notes, and the description box when you create a task,
show Markdown as it will read. Type `- ` for a bullet, `1. ` for a numbered list, `[ ] ` for a checkbox, `# ` for a
heading, `> ` for a quote and three backticks for a code block; `**bold**`, `*italic*` and backticks around code
work as in Markdown. Pasted Markdown turns into the same, and copying gives Markdown back. Text with something the
editor can't show (a table, HTML) opens as plain Markdown instead, and says so under the box.

Misspelled words are underlined where you write: descriptions, notes, titles, plan steps and prompts, but not code. In the
desktop app, right-click one for suggestions or **Add to dictionary**; in a browser, its own menu does the same. The
desktop app checks in your system's languages, and downloads each dictionary from Google the first time, so without a
connection nothing is underlined until it has it.

A quote whose first line is `[!NOTE]`, `[!TIP]`, `[!IMPORTANT]`, `[!WARNING]` or `[!CAUTION]` shows as a coloured
callout, as on GitHub; in the editor it stays a quote with the marker visible. Table cells wrap, and a table too wide
for the panel scrolls sideways inside its own box, with a fade on the side that has more. A code block shows a copy
button in its top right corner when you point at it.

## Pasting images

Paste (or drag) a screenshot into a task's description, plan context or a step's notes, or into the description box
when you create a task. It shows in the text as a small pill, with thumbnails under the text once it is saved; click
either to see the image large. Big images are shrunk in your browser first, and anything still over 5 MB is refused. Agents that read the task
(`get_task`) get the image's file path, so they can open a screenshot of the bug. An app you connected, such as Claude, can ask for an image when it needs to see it. The images are part of
the board's backups, and are deleted with the task.

The dialogs that start a T3 Code thread or a Claude Code, Codex or Antigravity session take images too: paste or drop them
into the first message, or use the image button. They go with the first message (T3 Code passes them to the agent;
a CLI session gets each image's file path) and are kept with the task.

## Looking at screenshots of a change

When an agent changes how something looks, it attaches screenshots to the task. They are together in the task's
**Screenshots** section, near the top, each with a caption, so you can check a simple change without running the app.
Click one to see it large, then use the arrow buttons or the arrow keys to go through the rest. In Review, the card shows
a small image mark with how many there are. A task labelled `ui` that reached Review without any says **No screenshots
attached**.

## Closing, archiving and deleting

- **Closing without doing it:** a task that another task already delivered, a duplicate, or one you no
  longer want can be closed as **Done by #N**, **Duplicate of #N** or **Won't do** (task menu, or
  `close_task` over MCP). It moves to Done without needing a plan, and the other task lists it under
  "Also resolved". Moving it out of Done reopens it, and brings it back when it was archived. A pull request merged before then
  doesn't finish it again. An epic can be closed too: its open tasks close with it as
  won't do (it asks first), and it reopens by itself when one of its tasks is reopened or a new one is added.
- **Archiving** clears a card off the board. It's for tidying up, not for resolving work. Archiving an epic
  (once none of its tasks is open) archives its Done tasks with it, and unarchiving the epic brings them back.
- **Deleting** moves any task to the trash: **Delete…** in its menu, the Delete key on a focused card or open
  task, or **Delete N tasks…** for picked cards. It asks first, then offers **Undo**. An epic can take its tasks
  with it. Deleted tasks wait in Settings → Tasks → **Recently deleted** for 30 days (you can change that), where
  **Restore** brings one back to its column and **Delete now** removes it for good. Agents can't delete tasks.

## Links

A task can link to:

- **GitHub PRs**, on github.com or GitHub Enterprise, with their live state (checks, review, conflicts)
  and a **Merge** button in the task panel once the task is in Review, through the board's [GitHub login](hosting.md#github). To
  have it on the cards too, turn on **Merge button on cards** in Settings → General. When
  checks fail, the PR conflicts or changes are requested, **Fix in** takes the button's place (see
  [Fixing a PR](#fixing-a-pr)). Checks follow GitHub's merge box: when the base branch requires some, only those
  count, and optional ones that are still running or failing show beside the icon instead. A PR is read every
  20 seconds while its checks run, it was just linked or updated, or its task panel is open; every 2 minutes
  otherwise; and every 30 minutes once it is merged or closed. **Refresh** in its row's **…** menu reads it now, and
  says when it was last checked.
- **GitHub issues**, with their state when imported (see [Importing issues](importing-issues.md)).
- **Tickets** from the trackers you set up in **Settings → Source control & issues**: Jira, Linear or your own.
  Each system has a key pattern (`[A-Z]+-\d+`), a URL pattern and a link template, and **Add** fills them in from
  a preset. Pasting a key or URL makes a link to it, and with **Link keys in titles** on, a key in a task's title is
  linked by itself. A key no system matches stays plain text.
- **T3 Code threads**, one click back to the conversation (see [T3 Code](t3-code.md)).
- **Claude Code, Codex and Antigravity sessions**, which agents link themselves through their machine's runner. A
  session the board started runs in tmux on the task's machine, and its menu copies the command that attaches to it
  there ([Terminal sessions](hosting.md#terminal-sessions)); **Copy resume command** gives the line that resumes one
  that ended.
- **Any URL.**

In the task panel, PRs are under **Now**, at the top. Sessions (T3 threads, CLI sessions, Sail's runs) have a
**Sessions** section, and **Links** holds the rest: issues, tickets and other URLs. Past
three sessions, **Show N more** reveals the rest. When the task has one T3 thread, its Claude Code sessions are in
the thread's **…** menu instead of rows of their own.

A card shows every PR but only one thread or session: one that is waiting for you, else the most recently active. You can
[choose what else it shows, and where](settings.md#what-a-task-card-shows). An
epic's header shows as many as fit, with a **+N** that lists the rest.

Failing checks, requested changes, blocked steps, requests from agents ("please review the plans") and tasks on a
machine that [disconnected](fleet.md#when-a-machine-disconnects) show up under
**Needs attention** in the sidebar. An agent's request stays until you press **×** on it in the task panel (or the
agent clears it).

A flag you have dealt with, or that no longer matters (a thread that failed in an outage, on a task that got done
anyway), can be dismissed without unlinking anything. The task panel lists the task's flags under **Now**, each with a
**×**, and **Dismiss all** above them when there are several (a PR's is on the PR's row, and dismissed from its **…** menu); **Dismiss all warnings** is also in the card's right-click menu and the
panel's **⋯** menu. The links stay, so their usage still counts. A dismissed flag comes back by itself when
the thing behind it changes: the thread fails again, a new commit's checks fail, another step gets blocked. A failed
thread also stops flagging once its task is Done. To bring one back yourself, open **N dismissed** in the task panel
and press **Restore**.
Agents are told which ticket, T3 thread and session a task is still missing, so links tend to fill in on
their own.

## Seeing where an agent is working

While an agent works on a task, in a T3 Code thread or a Claude Code, Codex or Antigravity session, a ring turns round the session's
icon on its card. While Sail works on it, a blue ring turns round the Sail icon. A run of Sail's that hasn't started yet says **Queued**,
with a still, dashed outline. If the card doesn't show the session that is working, its icon and ring are beside the task's number.

An epic's own session has the ring in the epic's header. While the epic is folded and an agent works on one of its tasks, the header
ends in a robot with the ring. A session that waits for you has a warning icon instead. On a machine that is offline nothing turns.

## Fixing a PR

When a PR on a task has failing checks, a merge conflict or a review requesting changes, its row (in the task panel, and
on the card as a wrench) offers **Fix in** instead of **Merge**: pick **T3 Code thread…**, **Claude Code session…**,
**Codex session…** or **Antigravity session…**, or **Copy fix prompt** for any other agent. The usual launch dialog opens with the prompt
filled in with what is wrong and how to read it (the failed run's log, the review), ready to edit. The session works on
the PR's own branch: a CLI session in a new worktree on it (never your checkout), a T3 thread in a
new worktree that starts from it. It is told to push its commits to the PR's branch, to fix conflicts with a merge rather
than a rebase, and never to force-push, push to the default branch or merge. The session is linked to the task like any
other. While something needs fixing, **Merge** moves into the row's **…** menu.

With [Fix PRs](sail.md#fix-prs) on for the task, the row shows **Sail is fixing** while it works on the PR, and
**Sail gave up** once it has used its attempts; **Fix in** is in the **…** menu then, so you can still step in. PRs from
forks, merged and closed PRs and tasks in Done have no **Fix in**, as Sail skips them too.

## Labels

Tag tasks with the kind of work (`ui`, `backend`, `bug`) under the title in the task panel, or let agents do it; they
are asked to suggest labels for tasks that have none. Filter the board by one or more labels. Each label
gets a colour you can change.

## Blocking

A task can wait on others, in any project: open its panel, find **Relations** and **Add** a task under
**Blocked by** (or under **Blocks**, to make another task wait on this one). A blocked card shows a lock, and
hovering it names what it is waiting on. It is ready once every blocker is Done. Loops are refused.

Hover a card, or open one, to draw lines to the tasks it blocks (green) and is blocked by (red). Hold Shift to
draw the whole chain, with each step further away a little darker. Agents set blockers too and are told not to
start a blocked task.

## Suggested model

The agent that plans a task suggests a model tier (light, standard or deep) for implementing it. Say what
each tier means in **Settings → Models**; copied prompts name it, and new T3 Code threads start on it. For
Claude Code, Codex and Antigravity you type the model and choose how hard it thinks (its effort); new sessions and
Sail's headless runs on that tier use both.

The task panel's **Properties** section shows the tier and the model you mapped to it. Change
or clear the tier from the menu there.

## Sail flag

Each task has a **Sail may start it** switch in the panel's Sail section. Under it you choose when the task
[checks with you](#check-with-me). Whether a
local review opens when it moves to Review is the **Auto-review** switch in its Reviews section.
Sail only starts tasks you turn **Sail may start it** on for, so a task without it is never started. When Start planned tasks is switched on for a
project, agents that plan a task ask you whether to flag it, and only set it after you answer. They can
flag tasks, but a change to Sail's own settings waits for [your yes](command-line.md#agents).

## Check with me

**Check with me** says when a task's agent stops for you:

- **Never**: Sail merges its pull request once it's reviewed and the checks pass, where you switched on
  [Merge ready PRs](sail.md#merge-ready-prs). It also [signs off](sail.md#signing-off-what-a-reviewer-asks) what reviewers have asked you to settle so far.
- **Before it merges**, unless you choose something else: you look at the pull request and merge it.
- **Mockup first**: you pick a version of a mockup before it's built, and look again before it merges.

Set it in the task panel's Sail section, under the description when you create a task from the command palette, or for one or several
cards from [the card menu](#the-card-menu), or with [the Sail icon on a card](#the-sail-icon-on-a-card). You can change it at any time. Agents that plan a task ask you when it isn't set. An epic
and a manual task don't have it.

A task in an epic with [its own branch](sail.md#integration-branches) merges into that branch without asking, and you check the epic's pull
request. It offers **With the epic** and **Mockup first** instead.

### The Sail icon on a card

The spaceship beside a card's hand-off button shows both settings:

- **Nothing**, until you point at the card: neither. It is then faint grey.
- **In your theme's accent colour** (blue in the default theme): Sail starts the task, and you merge it.
- **With its booster lit** too, in orange (or gold or red, where your theme's accent is too close to orange): Sail starts it, and it merges without you.
- **Faint grey**, without pointing at the card: it merges without you, but Sail doesn't start it.

On a touch screen the faint grey spaceship always shows, both for neither and for a task that only merges without you;
tap it to see which.

Point at it to read the same in words. Click it to change **Sail may start it** and **Check with me** there. Turning Sail on
approves the task as it is; until you approve a task, it doesn't merge by itself either. You can move the icon or take it off under
[What a task card shows](settings.md#what-a-task-card-shows). Done, archived and manual tasks don't have it.

### How a Mockup first task runs

1. The agent makes the mockup and sends you a notification with the link, which is also in the task's **Links**, named Mockup. The task stays in **In Progress** and waits for you, and Sail goes on with
   other tasks.
2. Open the task's thread or session and answer there. Ask for as many changes as you like.
3. Once you pick a version, the agent writes your choice in the plan, adds the steps to build it and goes on in the same
   thread. You don't have to approve the task again.
4. The task goes to **Review** once, with the code. You look at it and merge it. If one look was enough, set Check with me to
   **Never** after you pick, and it can merge by itself.

## Priority

Star a task on its card (the star shows when you hover it), choose **Mark as priority** in the panel's More menu, or turn on **Priority** in the panel's Properties section, and
it moves to a **Priority** lane at the top of the board, above every project, whatever you are filtering. The lane
shows priority tasks from all projects in their usual columns, each with its project's name; drag a card between
columns there to change its status (finished tasks go back to their own project), or onto its own project's lane to take it off the lane. Sail starts priority
tasks first. The [list](#the-board-as-a-list) has no such lane: priority tasks come first in their status there.

The pin button in the lane's header keeps it under the column headers while you scroll. Once you have scrolled
past the top, a pinned lane shows each card on one line (number, project, title and whether it has a PR, is blocked or
needs you), takes at most a share of the window and scrolls inside itself past that, so it doesn't push the rest of
the board out of view; scroll back to the top and it returns to normal. Choose how much of the window it may take
(Small 20%, Medium 30%, Large 45%) under **Pinned priority lane height** in Settings → General.

To see only what is in progress, tick **In progress, all projects** under **Show** in the [filters](#filters-and-saved-views).

## Manual tasks

Some work isn't code: asking for access, getting a sign-off, a call to make. Turn on **For a person** in the task
panel's Properties section, or **Manual task** above the description when you create a task from the command
palette, and the card gets a **Manual** badge. A manual task needs no plan, so you can drag it to any column, and
agents and Sail leave it alone: no hand-off menu, no review round, no Sail switch and no Check with me. It can
still sit in an epic and block a code task, and Sail still tells you when finishing it unblocks one. Agents
can add one too, say for something only you can do that their work waits on.

## Due dates

A task can have an optional due date: pick one in the panel's Properties section (the **Due date** row; the **×** clears it).
It is only a date, with no time, reminders or notifications. A card shows it only when one is set, in muted text, amber on
the day and red once it has passed, using your computer's date. Done cards hide it. Epics don't have one. Agents can set
it with `update_task`, but only when you give them a date.

## Target branch

A task's work normally starts from your repository's default branch and its pull request goes back there. If your team
merges into `develop`, a release branch or another shared branch, name it, and the board uses it everywhere: the
worktree starts from it, the prompt tells the agent to open its pull request against it, reviewers compare with it, and
Sail merges there.

The first of these that is set counts:

1. the task's own: **Target branch** in the task panel's Properties section;
2. its epic's branch, for an epic [delivered through one](sail.md#integration-branches);
3. its project's: **Settings → Projects → Target branch**;
4. the repository's default branch.

The menu searches your branches on GitHub, so the board has to be [signed in there](hosting.md#github), and the
branch has to exist: the board never makes one for a task. It refuses the branch another open task is working on; let
the task [wait for that one](#blocking) instead.

- **Agents** can set a task's target while planning, and you approve it with the plan. They can't change it once work on
  the task has begun, also after it went back to Planned, and never set a project's.
- **Changing it later** doesn't move a pull request that is open already. The panel says which branch it goes into, and Sail
  doesn't merge it until you change its base on GitHub.
- **Done** means merged into the target. The card then shows **on `develop`**, say, until that branch is merged into the default
  one by a pull request.
- **Sail merges into a target branch** only the tasks with **Check with me** set to **Never**, and into the default branch only with
  **Into main** on as well, even if you pick that branch by name ([Merge ready PRs](sail.md#merge-ready-prs)).
- **Changing the project's repository address** keeps the targets, as a renamed repository still has the branches. The board
  tells you which of them the new address doesn't have; removing the address removes the project's target. It can't tell a
  renamed repository from another one, so it treats the epic branches it made as yours from then on: it doesn't
  make them again if they are gone, and Sail's Fix PRs doesn't push to them.
- **If the branch is deleted** before the task starts, the task doesn't start and says why. Deleted
  later, under its pull request, the panel says so: pick another branch, or push it again.
- A machine that runs an older version of the board gets no task with a target until you update it.

## Finding a task on the board

Open a task from search, the Needs attention list, a notification, a relation, an epic's tasks or a `#42` in a task's
text, and the board slides to its card and flashes it. A folded project or epic opens first. A card the filters hide is
not shown: the panel opens and your filters stay as they are. Clicking a card on the board never moves it. Turn the
sliding off in Settings → General (**Scroll to a task when opening it**); with reduced motion on in your
system, the board jumps instead.

To get back to the card of the task that is open, use **Jump to card** beside its title in the panel (also first in the **⋯**
menu, where the pin icon moves it in or out of there) or press `J`. It always moves the board, whatever the
setting above says. If the card isn't on the board, a message says why: a filter may hide it (your filters stay as they
are), or it is archived and **Show archived** is off.

In the [list](#the-board-as-a-list) the same unfolds the task's section, or turns to its page on a phone, and the action
is called **Show in list**. Epics have no row there.

## The sidebar

The button at the top left shrinks the sidebar to a narrow rail of icons, and widens it again. Right-click it to choose
between **Full**, **Icons only** and **Hidden**, or drag the sidebar's edge. The size is remembered on each device; on a phone
the sidebar opens over the board instead.

On the rail, point at a project for its name, how many tasks are open, the + or − that shows it beside others, and its settings. On a touch screen,
tap a project to add it or take it away. A red or amber dot means one of its
tasks needs attention. An icon is faded when the project has nothing open, or when you are showing other projects only; the
projects you picked are never faded. Needs attention and Views open beside the rail.

## Filters and saved views

The funnel in the board's top bar, or `/`, opens a field that searches and filters the board and the list. Pick from the
panel under it, or type: `label:bug,ui` for either label, `-status:done` to leave something out, `is:blocked is:priority`
for tasks that are both.

To show only one project, click it in the sidebar. To add another, point at it and press the **+** its icon turns into; **−**
takes a shown one away, and **Ctrl/Cmd+click** does both. **All projects** at the top shows every project again, as does
clicking the only one shown. This works the same on the board and in the list, and the stats page starts from the projects
you show. On a touch screen, tap a project's icon to add it or take it away, and its name to show only that one.

To go to a project's lane on the board instead, use the target button that shows when you point at the project, or
**Alt+click** it. Drag a project up or down to change the order of the lanes.

With many projects, list only the ones you use: the sliders button beside **Projects** has a switch for each. It changes the
sidebar on every device and never the board. The ones you switch off are under **more** at the end of the list, and a new
project is always listed.

Every filter is part of the page's address, so you can bookmark or share a filtered board, and the browser's Back
button undoes a filter.

To keep a search or a set of filters, choose **Save view…** in the panel (or the command palette) and name it. Saved views
list under **Views** in the sidebar: click one to apply it, hover to edit or delete it. A view keeps the projects
you are looking at, so the same one works in any of them. To make one that also goes to certain projects, select them and
tick **Only for …** as you save it, or later when you edit it. The command palette and the
filter panel switch views too. Views are saved on the server, so they follow you to another browser, and they are
included in backups.

## Handing a task to an agent

Every task has a hand-off menu, except archived ones and [manual ones](#manual-tasks). On a finished task it offers **Copy
follow-up prompt**, to ask about the work. On an open one, **Copy prompt** copies a ready-to-paste prompt for any agent
(Claude Code, Codex, …), with planning variants for tasks that have no plan yet. With [T3 Code](t3-code.md) connected on the task's
machine, **New T3 Code thread…** starts a thread for the task there directly.

### Planning a task

The light bulb in both windows says whether the agent plans before it writes any code:

- **Off**: the agent starts work.
- **Quick plan**: the agent reads the task and the code, decides what it can by itself, saves the plan and stops,
  without showing you a draft. What it chose is in the plan's context under **Decided without asking**. It asks far less
  than Plan with me: only when something is really yours to decide does it stop, flag the task under **Needs attention**
  and wait for your answer before it saves the plan. Good for simple changes.
- **Plan with me**: the agent asks its questions and agrees the plan with you.

A task without a plan starts at the kind you used last on this device. Neither starts the work: the task goes
to Planned. If it already has the Sail flag and needs no approval, Sail can start it from there, so take the flag off
first if you want to read a quick plan before that.

To paste a prompt instead, choose **Copy Quick plan prompt** or **Copy Plan with me prompt** in the menu.

### Prompts and branches

For a prompt you send often, save it as a [custom hand-off](#custom-hand-offs): it then sits in the same menu.

A task with a [target branch](#target-branch), or in an epic delivered through an integration branch (the branch button in the epic's panel; see
[Merge ready PRs](sail.md#merge-ready-prs)), is handed off to start from that branch: the prompt
says to open its pull request against it, and the T3 dialog opens on a new worktree from it.

When Claude Code, Codex or Antigravity is switched on in **Settings → Providers** and installed on the task's
machine, **New Claude Code session…**, **New Codex session…** and **New Antigravity session…** start the CLI there,
in tmux, with the task's prompt already typed in ([Terminal sessions](hosting.md#terminal-sessions)). The dialog lets you edit the prompt, choose [how to plan](#planning-a-task), pick a model (filled in from the task's
suggested tier, set in **Settings → Models**), choose whether the CLI asks before it acts (**Your CLI's
settings**, the default) or runs everything without asking (**Bypass**, remembered for each CLI) and choose where it runs: a new git worktree
from a branch you pick (the default), the task's own worktree, or the project's own folder. The board links the session to the task straight
away; a Codex or Antigravity session links itself once it starts, since those CLIs pick their own session id. Click
**Copy command** in the message that says it started, and run it on that machine, or over SSH, to open the session.
Windows machines have no tmux, so sessions can't start there.

In both dialogs the branch list starts with the task's own branches, under **This task**: its pull requests' branches,
its T3 threads' and the ones its sessions run on, each marked with where it came from. Pick one that already has a
worktree to carry on in that worktree (a quick fix on the task's branch, say) instead of making a new one.

### Custom hand-offs

If you keep opening the hand-off dialog and replacing its prompt with your own ("run this task's worktree in a sandbox
so I can test it"), save that prompt once under **Settings → Custom hand-offs**. It then shows in every
task's hand-off menu, under **Custom hand-offs**.

Each one has:

- **Name in the menu**, and **Starts**: a T3 Code thread or a Claude Code, Codex or Antigravity session.
- **Prompt**: what the agent is told, behind **Edit**. `{{task}}` becomes the task's number, title, board link and how to read it;
  `{{task.number}}`, `{{task.title}}`, `{{task.branch}}` and `{{boardUrl}}` fill in the same way. The chips above the
  editor insert them. Leave `{{task}}` out and the task's reference goes at the top anyway.
- **Runs in**: a new worktree, the task's own worktree (a new one when the task has none yet) or the project's
  checkout.
- **Start without the dialog**: off, a click opens the usual dialog with the prompt, model and workspace filled in, to
  change before sending. On, a click starts it straight away, and a toast says what started and where (or why it
  didn't, with **Open dialog** to try by hand). In the menu these are marked **starts now**; the others end in "…".
- **Model**: **Task's model** uses what the task would run on anyway; or pick a tier, a custom model or one of the
  CLI's own models. A warning says when the model has nothing set for what the hand-off starts.
- **Show on**: every project, or only the ones you tick.

Drag a hand-off by its grip to change the menu's order. **Delete** asks before removing one. Until you have any, the
menu's **Custom hand-offs** entry links to their settings instead. A hand-off is only offered where what it starts is: with the
provider switched on, and able to start on the task's machine. Epics don't offer them.

## The card menu

Right-click a card or an epic's header (or press the Menu key or Shift+F10 on it) for its menu: **Move to** a column,
**Turn Sail on** and **Turn auto-review on** (or off, whichever would change something), [**Check with me**](#check-with-me) (none of these
for epics or manual tasks), **Hand off** (the [hand-off menu](#handing-a-task-to-an-agent), where the task has one; for an
epic it's the button on its header), and everything in the task panel's **More actions** menu, so you don't have to open the
panel first. **Copy link** copies a short link to the task, such as `http://127.0.0.1:4319/?task=42`, that you can open in the
browser or paste to an agent.

## Selecting several tasks

To change several tasks at once, select them first. It works the same on the board and in the list:

| To                               | Do                                                                           |
| -------------------------------- | ---------------------------------------------------------------------------- |
| Select everything between two    | Click one with Ctrl (⌘ on a Mac), then the other with Shift                  |
| Add or remove one                | Click it with Ctrl (⌘ on a Mac)                                              |
| Add another range                | Click its end with Ctrl (⌘) and Shift                                        |
| Select in the list without a key | Point at a row and click the box at its start. While you select, each section has a box for all of it |
| Select with the keyboard         | In the list, go to a task's title and press Shift+↓ or Shift+↑, or Space for that one |
| Select on a phone                | In the list, press and hold a task, then tap others. On the board, hold a card and choose **Select** |
| Stop                             | Press Esc, click a task, or choose **Clear**                                 |

When a task is open and nothing is selected, Shift-click counts from the open task. On the board a range stays in one column of one project.

A bar at the bottom then says how many are selected, with **Move to**, **Labels**, **Priority** and **Archive**. **More**, or a right-click on
one of the selected tasks, has everything: **Move to**, **Move to board…** ([when you have several boards](boards.md#move-tasks-to-another-board)), **Mark as priority**, the Sail and auto-review switches, **Check with me**, **Close as** (Won't do, or done
by one other task), **Archive**, **Labels**, **Copy references** and **Plan with an agent**. Each applies to the picked
cards it fits and only shows when it fits one of them (pick a priority and a non-priority task and you get both Mark
and Remove priority), and tells you in one message what it did and what it skipped (a task without a plan can't leave Backlog, and one in an epic with its own branch can't be set to Never).
A task you selected stays selected when a filter hides it, so go by the number in the bar.

## Planning several tasks at once

To plan a batch of tasks in one go, [select](#selecting-several-tasks) their cards, then use **Plan tasks…**
in the project's lane header (the button shows how many of the picked tasks can be planned; Esc or a plain click drops the pick). Choose
**New T3 Code thread…** or one of the CLI sessions and tick the tasks you want in the list (picked cards are already ticked).
**Continue** opens the launch window, where you pick the machine, the model and the permissions, and can edit the prompt.

With **Plan with me** picked at the top of the list, the agent walks you through a plan for each task: it looks into
the code, shows you its draft and asks its questions, lets you approve simple tasks together and goes through bigger
ones one at a time, and saves each plan with its suggested model and labels. The session shows on every
task, and works in the project's own folder since planning writes no code. With **Quick plan** it [asks only what is really yours
to decide](#planning-a-task) and ends with a table of the plans.

The machine you pick is for this session only: it doesn't change where any of the tasks run. It needs the project's folder,
which you set under **Settings → Projects**. To use another agent, choose **Copy planning prompt…** and paste the prompt into it
on a computer with the project.

The agent follows the built-in planning skill. To use one of your own, pick it under **Settings → Tasks → Planning skill**,
or for one project under **Settings → Projects → Planning and review**.

## The task window

A task with a long description or a big plan reads better larger. Open it in a window over the board: double-click
its card, Alt+click it, choose **Open in window** from its right-click menu or the panel's **⋯** menu, use the expand
button at the end of the panel's top bar, or press `F` with the task open. The window shows everything the panel does,
with what needs you, the description and the plan in a wide column and the other sections folded
beside them (one column when the window is narrow, full screen on a phone). The description and plan context read at
document size: real headings, pasted images in place, and highlighted code.

To choose what goes in the wide column and what goes beside it, open **Customize sections** in the window's top bar
and drag a card or a group from one list to the other, or use the arrow button on its row. What is beside the main column
reads at panel size. Move everything to the main column and the window shows a single one. **Reset** puts them back.

The dock button or `F` docks the task in the side panel. `Esc` or a click outside the window puts things back as they were when you opened it: if the side panel was open, the task docks there (`Esc` again closes it); if no panel was open, the window closes back onto its card.
The window's **×** closes the task. Some Linux desktops take Alt+click for moving windows; double-click and `F` work
there.

The window grows out of the side panel when that is open and out of the task's card otherwise, and shrinks back the
same way. To have it fade in place instead, turn off **Zoom the task window from its card** in Settings → Appearance.

## The task's page

Open a task and its page starts with **Now**: a question from an agent, anything that went wrong, the step it is on, its
pull requests and the last handover. The description and the plan follow. Everything else is one line per section, in
three groups, and says how it stands; click one to open it:

- **Work**: Reviews, Screenshots, Sessions, Links, Relations.
- **Settings**: Properties (suggested model, due date, priority, target branch) and Sail.
- **History**: Usage and the Logbook.

What you open or fold stays that way for every task. Point at a setting's name for an info button that says what it does.

**Customize sections**, in the panel's top bar, changes the order: drag a whole group, or a section within its group or
into another one. Switch off what you never use. **Reset** puts everything back.

## Jumping between sections

Turn on **Show side nav** in **Customize sections** for a strip of icons down the right edge of the task panel and the task
window, one for each section, with **Top** first. Point at it to open the list with names, then click a section to jump to it. The one you're reading is marked, a dot
means something there needs a look, and empty sections are dimmed. A folded section you jump to opens until you open
another task; what you folded yourself stays as it was.

## Your layout

Collapse a column (Done starts collapsed) or just one project's cell, and fold, reorder or hide the
sections of [the task's page](#the-tasks-page). Your layout is saved per browser.

Each column header has a sort button. Pick **Newest created** for Backlog and a new task shows at the top, even
while the column is collapsed. The other orders are Oldest created, Recently updated, Needs a plan first, Number
(either way) and Due date. **Manual** (Recently finished in Done) is the order you drag cards into. A column in any
other order shows its sort button highlighted. Dragging a card within a sorted column puts that column back on
Manual, with the card where you dropped it.

## Keyboard

| Key          | Action               |
| ------------ | -------------------- |
| `Ctrl/Cmd K` | Command palette      |
| `Ctrl/Cmd ,` | [Settings](settings.md) |
| `/`          | Search and filter the tasks |
| `N`          | New task             |
| `J`          | Jump to the open task on the board or in the list |
| `Esc`        | Clear what is selected, leave the task window (back to the panel or the board), close the task panel, or close Settings or Stats |
| `F`          | Open the task in a window, or dock it again |
| `Ctrl/Cmd B` | Shrink the sidebar to icons, or show it in full |
| `Ctrl/Cmd Shift B` | Hide the sidebar, or bring it back |
| `Ctrl/Cmd Alt B` | Close the task panel, or reopen the last task |
| `Shift ↑/↓`  | Select tasks in the list, from the focused title |
| `Space`      | Select the focused title's task in the list, or pick up the focused card on the board |
| `Delete`     | Delete the focused card or the open task (asks first) |

These are the defaults. Change any of them but `Shift ↑/↓` and `Space`, or say when one applies, under **Settings → Keybindings**
(it has a search box):
click a key and press the new combination, and use **Reset** (shown once a shortcut differs from its default) to go
back. Click the **When** line under a shortcut to edit its condition; it combines
`editableFocus` (typing in a text field), `popupFocus` (inside a menu or dialog), `overlayOpen`, `paletteOpen`,
`dialogOpen`, `settingsOpen`, `panelOpen` and `canGoBack` with `!`, `&&` and `||`. For example, `!editableFocus` on
the palette stops **Ctrl/Cmd K** from firing while you type in a description. Two commands on one key, where both can
apply at once, are flagged; the one listed later wins. Your changes are saved with the board's settings, so they
follow you to another browser and are in backups.

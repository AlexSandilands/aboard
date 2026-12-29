# Stats

The stats page shows how work on the board has gone, week by week: how much was created and finished, how long
it took, how often reviews looped, how many pull requests merged, what Sail and agent sessions did, and where agents got stuck.
Nothing is set up for it; the board works it out from the history it already keeps, so it covers your whole
past, not just the time since you opened the page.

## Opening it

Click the **Stats** icon at the bottom of the sidebar, or run **Open stats** from the command palette. Stats opens
in a window over the board and starts on the project the board is showing, if any.

Close it with the **×** at its top right, **Esc**, or a click outside the window. The board behind is as you left it.

At the top, pick a **project** (or **All projects**) and a **period**: the last **1w**, **4w**, **12w** or **52w**.
The 1w view shows one bar or point per day instead of per week: the last 7 days, ending today, against the 7 before.
Both are in the address, so a link or a browser bookmark opens the same view. The charts refresh when you come
back to the window and when you change either choice.

Stats opens with the numbers the board already has. When it hasn't heard from your machines for a while, it asks them for
their newest commits and token use: "Asking your machines for the latest…" shows beside the title until they have
answered, and then the charts update by themselves.

## Reading it

Each section has a few headline numbers and charts. A headline shows the total over the period and how it
compares with the period of the same length just before it ("+20% vs previous 12 weeks"). Green and red mean
better and worse only where that is clear: more tasks finished is better, a longer cycle time is worse. Counts
such as PRs merged or runs are shown neutrally, since more or fewer isn't good or bad by itself.

- **Plan limits**: how much of each enabled provider's subscription quota is used right now, read from its CLI on
  each of your machines (Claude Code, Codex and Antigravity), one block per machine with this computer first. Each
  provider's row shows the window closest to its limit; click it for the 5-hour, weekly and any other windows, with
  when each resets. Bars turn amber from 75% and red from 90%. It isn't tied to the period or projects you picked.
  It's read when you open Stats and kept for five minutes; **Refresh** has every connected machine read again (once a
  minute at most). A machine that's offline shows the limits it last reported and how old they are; one that
  couldn't read them says why, and a provider that's signed out or too old to report its quota says so.
- **Throughput**: tasks created and finished each week. Epics aren't counted, and neither are tasks closed as a
  duplicate or won't do.
- **Cycle time**: the median time from starting a task (its first move to In Progress) to finishing it, and
  from creating it to finishing it. A gap in the line is a week where nothing finished.
- **Flow**: where work waits. The median and average time tasks spent in Backlog, Planned, In progress and
  Review before moving on, counted in the week the stay ended (so a long wait shows up when the task finally
  moves), and how many tasks were open in each status at the end of each week.
- **PRs and reviews**: pull requests the board saw merge, review rounds per finished task, and review findings
  by severity.
- **PR flow**: for the PRs that merged, how long they were open (from when the PR was linked to a task to when the
  board saw it merge), how many rounds of Sail review and how many Sail fix attempts they took, and how
  often Sail gave up on a PR.
- **Sail**: runs by outcome, by automation, and what they cost.
- **Sessions**: agent sessions, by the week they were first linked to a task.
- **Friction**: where agents got stuck or needed you: steps marked blocked or skipped, requests for your attention
  and Sail flags, tasks that stalled (quiet for too long, or waiting on input), and runs cut short because
  the board restarted. A blocked step is often an agent doing the right thing, so a rise isn't marked as bad.
- **Tokens & cost**: what agents used on the board's tasks and runs: an estimated cost at API list prices (a
  subscription may cost less), tokens, cost per finished task, Sail's own runs, and how much input was read
  from cache. Charts split cost by harness and tokens by kind, then cost by model, harness, automation and task. A
  session two tasks share counts once, and one that ran in a T3 Code thread counts as T3 Code even when its agent
  also linked its own session. Tokens on a model with no known price aren't in the cost. Prices come from
  LiteLLM's list, fetched daily, or the board's built-in ones; the section says which, and past usage is priced at
  today's prices.
  A task's own usage is in its panel's **Usage** section.
- **Models**: the period's finished tasks compared by the model that built them, within each suggested tier, so a
  cheaper model is weighed with the review and fixes its work needed. Each row has the tasks, the median cost per
  task (the whole task: planning, building, review and fixes, with a bar splitting it by phase) and one measure
  you pick in the last column's header: time from In progress to done, review rounds, blocking and major findings,
  how often tasks were sent back from review, or fix attempts. **Group by** switches between the build model and
  the plan → build pair. Click a row for every measure and what each phase cost, by model. Groups of fewer than 5
  tasks are greyed out, since they're too few to compare; a longer period gives more.
- **Breakdowns**: the whole period split by category, largest first, each with the previous period beside it:
  finished tasks by label (a task with several labels counts under each) and by suggested model tier, and
  sessions by what ran them (Claude Code, Copilot CLI or a T3 Code thread). Labels and tiers are as they are now.

Weeks start on Monday, and the last bar or point is the current week so far, so it is usually the smallest.

Point at a bar or point to see the exact values for that week. With the keyboard, tab to a chart and use the
**left and right arrow keys**, **Home** and **End** to move between weeks. Screen readers get each chart's
values as a table.

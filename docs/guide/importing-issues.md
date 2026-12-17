# Importing tickets and GitHub issues

Paste a GitHub issue or a GitHub milestone as a new task's title and the board creates the task, then fills it in from
the issue: its title, its text and its labels.

Importing a ticket from one of your [ticket systems](using-the-board.md#links) (Jira, Linear or your own), and having an
agent write a concise title and summary, needs an agent with your own MCP servers on a computer of yours. Cortex runs
no agent itself, so neither is available on Cortex yet: a ticket's key or URL still links to it, but doesn't import.

1. Open the command palette (**Ctrl/Cmd K**, or press **N**) and choose **New task…** and a project.
2. Paste a GitHub issue URL (`https://github.com/owner/repo/issues/45`) or a GitHub milestone URL
   (`https://github.com/owner/repo/milestone/7`). The description box turns into an **Import** row that says where it
   reads from.
3. Press **Enter**. The task lands in Backlog and its panel opens, showing "Fetching details…" for a few
   seconds.

The issue stays linked to the task. If the import fails, the card shows a warning, and the panel says why
and has a **Retry** button. The task is usable meanwhile; the failed import only means its title is still the URL.

## Epics

If a GitHub issue has sub-issues, the task becomes an
epic (a band grouping tasks on the board) and each child becomes a task in it, which imports on its own. The epic's panel
shows how many of them have finished. A child that is already a task in the same project (linked to the same issue)
moves into the epic instead of being created twice; one that is already in another epic stays there, and the epic's notes
say so. An epic brings in at most 50 tasks; its notes say when the issue has more.

The task stays a task, with a note saying why, if it can't be an epic by the time the import finishes: you gave
it a plan, put it in an epic, flagged it for Sail or marked it a priority.

## Milestones

A GitHub milestone always imports as an epic: the milestone's title and description become the epic's, and each of its
**open** issues becomes a task in it, imported like any pasted issue. Its pull requests and closed issues are left out.
The same rules as for an epic apply: at most 50 issues (the notes give the total), issues already on the board join the
epic, and a milestone with no open issues stays a task with a note. The epic isn't kept in step with the milestone
afterwards; paste an issue added later on its own. The milestone's due date isn't imported.

## What you need

Cortex reads GitHub through its own [GitHub App](hosting.md#github), so the app has to be installed on the issue's
repository. **Settings → Tasks → New tasks → Issue import** has no settings on Cortex yet: what the board server
from before Cortex had there (the switch, the model and the most one import may spend) isn't available. A ticket system's
**Import tools** and **Import instructions**, under **Settings → Integrations → Ticket systems**, are kept but not used.

How it works: [docs/features/issue-import.md](../features/issue-import.md).

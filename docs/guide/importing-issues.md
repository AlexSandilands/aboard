# Importing tickets and GitHub issues

Paste a ticket from one of your [ticket systems](using-the-board.md#links) (Jira, Linear or your own), a GitHub issue
or a GitHub milestone as a new task's title and the board creates the task, then fills it in: an agent on one of your
machines writes a concise title, a summary and labels.

A ticket is read through your own MCP server for its system, on one of your machines, so it needs a machine that is
connected. Until one is, the task waits and says why, and the import starts by itself once a machine can read it.

1. Open the command palette (**Ctrl/Cmd K**, or press **N**) and choose **New task…** and a project.
2. Paste a ticket key or URL (`PROJ-123`), a GitHub issue URL (`https://github.com/owner/repo/issues/45`) or a GitHub
   milestone URL (`https://github.com/owner/repo/milestone/7`). The description box turns into an **Import** row that
   says where it reads from.
3. Press **Enter**. The task lands in Backlog and its panel opens, showing "Importing on <machine>" for a few
   seconds, or "Waiting for a machine" with the reason when none can read a ticket now.

The issue stays linked to the task. If the import fails, the card shows a warning, and the panel says why
and has a **Retry** button. The task is usable meanwhile; the failed import only means its title is still the URL.

## Epics

If a ticket is an epic (as its system's import instructions say), or a GitHub issue has sub-issues, the task becomes an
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
repository. On your own computer, with no app connected, it uses the `gh` you're signed in with, and any issue that account
can open works. A connected machine summarises it; with none, the issue is imported as it is written.

For a ticket, set up its system under **Settings → Source control & issues → Ticket systems**: the **Import tools** the agent may
call to read a ticket (your MCP server's read and search tools), the **Import instructions** it is told, and the
**Import machine** whose MCP servers have the tracker's server. **Any connected machine** takes one that has the server
first. The server has to be set up in that machine's CLI for the provider that reads tickets: the board never installs
one.

**Settings → Source control & issues → Issue import** switches the agent off (a GitHub issue is then imported as written,
and a ticket can't be) and sets the most one import may spend. Its model is **Issue import** under **Settings → Models → Operations**.

How it works: [docs/features/issue-import.md](../features/issue-import.md).

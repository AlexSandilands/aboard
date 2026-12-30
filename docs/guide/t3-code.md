# T3 Code

The board works with [T3 Code](https://github.com/pingdotgg/t3code) on each machine that runs its tasks. Everything here
is optional.

## Thread links

Agents inside T3 Code attach their thread to the task they're working on. The card (while the thread is
active) and the task panel then get an **Open in T3 Code** button.

## Live thread status and new threads

Connect a machine's T3 Code to see whether each linked thread there is working, waiting for input or done, and to start
new threads from a task:

1. In the T3 Code desktop app, open **Settings → Sharing & access**, pick that machine there (one connected over SSH
   counts), click **Create link** and allow "Operate tasks". A link made for another machine is refused. Or, on the machine, run
   `t3 auth pairing create --ttl 10m`.
2. In **Settings → Cortex**, pick the machine and click **T3 Code**, paste the link or token, and click **Connect**. The link works once.

A T3 Code server the desktop app started over SSH stops when the app disconnects. To keep one running, run
`t3 service install` (or `t3 up`) on the machine.

With the link allowing "Operate tasks", the hand-off menu gets **New T3 Code thread…**, which opens a new thread for
the task on its machine; you pick the model, access, worktree and branch in a dialog. A link that only reads shows the
threads' status.

The board server from before Cortex could import projects from T3 Code and choose whether its links open the
desktop app or the browser; neither is available on Cortex yet. Add a project from **Add project…** in the command palette instead: by its repository address, or as a local folder
when the board runs on your computer. A folder that is a checkout of a repository is added as that repository's project.

More detail: [docs/features/agent-handoff.md](../features/agent-handoff.md).

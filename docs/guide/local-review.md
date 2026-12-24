# Local review

Local review gets an agent's work reviewed before it opens a pull request. It runs where the task runs: on the machine
of yours that has it.

When an agent moves a task to Review, the board tells it to run a review loop:

1. A fresh reviewer subagent reads the change and records findings on the task.
2. The agent fixes them, or says why it won't.
3. The loop repeats until nothing blocking is left.

The card shows the review state, and the task panel's **Local review** section lists every finding and how it was
resolved.

Turn it on for a task with **Turn auto-review on** in the card's right-click menu, which also works on several picked
cards. Cortex can't read the changes in a project's folder, so **Settings → Tasks → Review** only says so, and what the
board server from before Cortex had there and in the task panel isn't available on Cortex yet: the switch for every task, the
review skill and round limit, a project's or a task's own reviewer, **Run review** and **Copy prompt**. A task that
runs on no machine can't be reviewed; link its pull request first.

The reviewer follows the built-in review skill. By default it runs on the same model as the agent that did the work.
To have a specific model review everything (say, Opus), pick it as **Reviewer model** under **Settings → Tasks**: a tier, a custom model, or any provider's model with its effort. **Backup reviewer** below it is the
board's own reviewer, with a model of its own, which runs on the Standard tier unless you pick another; it needs a provider that can return a
structured verdict, so the picker greys out the ones that can't. If no agent runs the review, the board nudges the
task's T3 Code thread, then has the task's machine run the backup reviewer, headless.

How it works: [docs/features/local-review.md](../features/local-review.md).
